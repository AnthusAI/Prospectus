import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { IntakeService, type IntakeOptions } from "./intake";
import { createScopedS3ControlStore } from "./s3-control-store";
import { createEvaluationHandler } from "./evaluation-handler";
import { canonicalRequest } from "./canonical-invoke";
import { intakeContactPolicyForMode } from "./intake-contact-policy";
import {
  NEWSLETTER_CONFIGURATION_SET,
  NEWSLETTER_TOKEN_PARAMETER,
  enabledIntakeForms,
  parseIntakeFormRegistry,
  formContactPolicy,
} from "./intake-forms";
import { NEWSLETTER_CONTACT_POLICY, NewsletterService } from "./newsletter";
import { sesListMailer } from "./newsletter-mailer";
import { parameterStoreTokenSecret } from "./newsletter-token";
import { spamLabellingForMode } from "./intake-spam";
import { lambdaLeadNotifier } from "./lead-alert";

const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing evaluation configuration ${name}`);
  return value;
};
const allowedOrigins = required("PROSPECTUS_INTAKE_ALLOWED_ORIGINS")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
const contactPolicy = intakeContactPolicyForMode(process.env.PROSPECTUS_INTAKE_CONTACT_MODE);
// Absent means "shadow": score and store only.
const spamLabelling = spamLabellingForMode(process.env.PROSPECTUS_INTAKE_SPAM_LABELLING);
const workspace = required("PROSPECTUS_EVALUATION_WORKSPACE");
const bucket = required("PROSPECTUS_EVALUATION_BUCKET");
const region = required("AWS_REGION");
const functionName = required("PROSPECTUS_CANONICAL_FUNCTION");
const client = new LambdaClient({ region, maxAttempts: 1 });
const request = canonicalRequest(async (event) => {
  const result = await client.send(
    new InvokeCommand({
      FunctionName: functionName,
      InvocationType: "RequestResponse",
      Payload: Buffer.from(JSON.stringify(event)),
    }),
  );
  if (result.FunctionError || !result.Payload) throw new Error("Private CRM invocation was not confirmed.");
  return JSON.parse(Buffer.from(result.Payload).toString("utf8"));
});
const leadAlertFunctionName = process.env.PROSPECTUS_LEAD_ALERT_FUNCTION;
const leadNotifier = leadAlertFunctionName
  ? lambdaLeadNotifier(
      client as unknown as Parameters<typeof lambdaLeadNotifier>[0],
      leadAlertFunctionName,
      (input) => new InvokeCommand(input as unknown as ConstructorParameters<typeof InvokeCommand>[0]),
    )
  : undefined;
const identityStore = createScopedS3ControlStore({
  enabled: true,
  executable: "/var/task/prospectus-s3-controls",
  workspace,
  bucket,
  region,
  timeoutMs: 8000,
});

const forms = enabledIntakeForms(
  parseIntakeFormRegistry({ forms: JSON.parse(process.env.PROSPECTUS_INTAKE_FORMS ?? "[]") }),
);

const openLocalService = async (
  source: Pick<IntakeOptions, "owner" | "siteId" | "formId" | "contactPolicy" | "form">,
) => {
  const directory = await mkdtemp(join(tmpdir(), "prospectus-intake-"));
  try {
    const service = await IntakeService.open({
      directory,
      workspace,
      identityStore,
      request,
      spamLabelling,
      ...(leadNotifier ? { leadNotifier } : {}),
      ...source,
    });
    return {
      submit: service.submit.bind(service),
      close: async () => {
        await service.close();
        await rm(directory, { recursive: true, force: true });
      },
    };
  } catch (cause) {
    await rm(directory, { recursive: true, force: true });
    throw cause;
  }
};

const newsletterForms = forms.filter((form) => form.kind === "newsletter");
let newsletter: NewsletterService | undefined;
const openNewsletter = async () =>
  (newsletter ??= new NewsletterService({
    workspace,
    store: identityStore,
    forms: newsletterForms,
    contactPolicy: NEWSLETTER_CONTACT_POLICY,
    tokenSecret: parameterStoreTokenSecret(NEWSLETTER_TOKEN_PARAMETER),
    mailer: sesListMailer(NEWSLETTER_CONFIGURATION_SET),
    request,
  }));

export const handler = createEvaluationHandler({
  allowedOrigins,
  forms,
  ...(newsletterForms.length ? { newsletter: openNewsletter } : {}),
  openForm: (form) =>
    openLocalService({
      owner: form.owner,
      siteId: form.siteId,
      formId: form.formId,
      contactPolicy: formContactPolicy(form),
      form,
    }),
  open: async () => {
    // Per-invocation files are a disposable cache. Shared S3 claims and canonical
    // inquiry fingerprints remain authoritative across invocations and retries.
    const directory = await mkdtemp(join(tmpdir(), "prospectus-intake-"));
    try {
      const service = await IntakeService.open({
        directory,
        workspace,
        owner: "intake-queue",
        siteId: contactPolicy.siteId,
        formId: contactPolicy.formId,
        contactPolicy,
        identityStore,
        request,
        spamLabelling,
        ...(leadNotifier ? { leadNotifier } : {}),
      });
      return {
        submit: service.submit.bind(service),
        close: async () => {
          await service.close();
          await rm(directory, { recursive: true, force: true });
        },
      };
    } catch (cause) {
      await rm(directory, { recursive: true, force: true });
      throw cause;
    }
  },
});
