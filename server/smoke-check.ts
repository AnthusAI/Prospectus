import { DEMO_ROUTE_PATH } from "./intake-forms";
import { NOTICE_VERSION } from "./intake";

export type SmokeCheckExpectations = {
  contactMode: string;
  spamLabelling: string;
  leadAlertsEnabled: boolean;
};

export type SmokeCheckSubmission = { email: string };

export type SmokeCheckOutcome = { name: string; passed: boolean; reasonCode: string; detail?: string };

export type SmokeCheckOptions = {
  request: (path: string, init?: RequestInit) => Promise<unknown>;
  readIntakeFunctionEnvironment: () => Promise<Record<string, string | undefined>>;
  readDeployedCommit: () => Promise<string>;
  readMainBranchCommit: () => Promise<string>;
  fetchImpl: typeof fetch;
  intakeUrl: string;
  expectations: SmokeCheckExpectations;
  submit?: SmokeCheckSubmission;
  allowedOrigin?: string;
  pollTimeoutMilliseconds?: number;
  pollIntervalMilliseconds?: number;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
};

export const SMOKE_TEST_NAME = "TEST smoke check";
export const SMOKE_ALLOWED_ORIGIN = "https://anth.us";

const failureReasonFor = (error: unknown) => (error instanceof Error ? "request_failed" : "unknown_failure");

async function guarded(
  name: string,
  work: () => Promise<{ reasonCode: string; detail?: string; passed?: boolean }>,
): Promise<SmokeCheckOutcome> {
  try {
    const result = await work();
    return { name, passed: result.passed ?? true, reasonCode: result.reasonCode, detail: result.detail };
  } catch (error) {
    return { name, passed: false, reasonCode: failureReasonFor(error) };
  }
}

type ListedIssue = { issue?: { id?: string; revision?: unknown } };

async function checkProspectList(options: SmokeCheckOptions): Promise<SmokeCheckOutcome[]> {
  let firstIdentifier: string | undefined;
  const listOutcome = await guarded("prospect_list", async () => {
    const body = (await options.request("/issues?type=prospect&limit=1")) as { issues?: ListedIssue[] };
    if (!Array.isArray(body?.issues)) return { passed: false, reasonCode: "list_not_returned" };
    firstIdentifier = body.issues[0]?.issue?.id;
    return { reasonCode: "list_returned" };
  });
  const readOutcome = await guarded("prospect_read", async () => {
    if (!listOutcome.passed) return { passed: false, reasonCode: "list_unavailable" };
    if (!firstIdentifier) return { reasonCode: "no_prospects_to_read" };
    const body = (await options.request(`/issues/${encodeURIComponent(firstIdentifier)}`)) as ListedIssue;
    if (body?.issue?.id !== firstIdentifier) return { passed: false, reasonCode: "id_mismatch" };
    if (body.issue.revision === undefined || body.issue.revision === null)
      return { passed: false, reasonCode: "revision_missing" };
    return { reasonCode: "read_with_revision" };
  });
  return [listOutcome, readOutcome];
}

async function checkFunctionSettings(options: SmokeCheckOptions): Promise<SmokeCheckOutcome> {
  return guarded("function_settings", async () => {
    const variables = await options.readIntakeFunctionEnvironment();
    const { contactMode, spamLabelling, leadAlertsEnabled } = options.expectations;
    if (variables.PROSPECTUS_INTAKE_CONTACT_MODE !== contactMode)
      return { passed: false, reasonCode: "contact_mode_mismatch" };
    if (variables.PROSPECTUS_INTAKE_SPAM_LABELLING !== spamLabelling)
      return { passed: false, reasonCode: "spam_labelling_mismatch" };
    const leadAlertsPresent = Boolean(variables.PROSPECTUS_LEAD_ALERT_FUNCTION);
    if (leadAlertsPresent !== leadAlertsEnabled) return { passed: false, reasonCode: "lead_alerts_mismatch" };
    return { reasonCode: "settings_match" };
  });
}

async function checkDeployedCommit(options: SmokeCheckOptions): Promise<SmokeCheckOutcome> {
  return guarded("deployed_commit", async () => {
    const deployed = (await options.readDeployedCommit()).trim();
    const main = (await options.readMainBranchCommit()).trim();
    const detail = `deployed=${deployed} main=${main}`;
    if (!deployed || !main) return { passed: false, reasonCode: "commit_unavailable", detail };
    return deployed === main
      ? { reasonCode: "commit_matches_main", detail }
      : { passed: false, reasonCode: "commit_differs_from_main", detail };
  });
}

async function submitSyntheticInquiry(
  options: SmokeCheckOptions,
  submission: SmokeCheckSubmission,
): Promise<SmokeCheckOutcome> {
  return guarded("synthetic_submission", async () => {
    const sleep =
      options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    const now = options.now ?? Date.now;
    const response = await options.fetchImpl(`${options.intakeUrl.replace(/\/+$/, "")}${DEMO_ROUTE_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: options.allowedOrigin ?? SMOKE_ALLOWED_ORIGIN },
      body: JSON.stringify({
        submission_id: crypto.randomUUID(),
        name: SMOKE_TEST_NAME,
        email: submission.email,
        company: "Smoke check",
        message: "Automated post-deploy smoke check. Please reject this lead in the Leads screen.",
        website: "",
        notice_version: NOTICE_VERSION,
        marketing_opt_in: false,
        elapsed_ms: 30000,
      }),
    });
    if (response.status !== 202) return { passed: false, reasonCode: `intake_status_${response.status}` };
    const filter = JSON.stringify([
      { field: "custom.contact_email", operator: "eq", value: submission.email.toLowerCase() },
    ]);
    const deadline = now() + (options.pollTimeoutMilliseconds ?? 60000);
    do {
      const found = (await options.request(
        `/issues?type=prospect&limit=2&fields=${encodeURIComponent(filter)}`,
      )) as { issues?: ListedIssue[] };
      const identifier = found?.issues?.[0]?.issue?.id;
      if (identifier) return { reasonCode: "prospect_filed", detail: `prospect=${identifier}` };
      await sleep(options.pollIntervalMilliseconds ?? 5000);
    } while (now() < deadline);
    return { passed: false, reasonCode: "prospect_not_found" };
  });
}

export async function runSmokeCheck(options: SmokeCheckOptions): Promise<SmokeCheckOutcome[]> {
  const outcomes: SmokeCheckOutcome[] = [];
  outcomes.push(...(await checkProspectList(options)));
  outcomes.push(await checkFunctionSettings(options));
  outcomes.push(await checkDeployedCommit(options));
  if (options.submit) outcomes.push(await submitSyntheticInquiry(options, options.submit));
  return outcomes;
}

export function formatSmokeCheckReport(outcomes: SmokeCheckOutcome[], submitted: boolean): string[] {
  const lines = outcomes.map(
    (outcome) =>
      `${outcome.passed ? "PASS" : "FAIL"} ${outcome.name} ${outcome.reasonCode}${outcome.detail ? ` ${outcome.detail}` : ""}`,
  );
  if (submitted)
    lines.push(
      `Reject the "${SMOKE_TEST_NAME}" prospect in the Leads screen so it does not stay in the queue.`,
    );
  return lines;
}

export const smokeCheckFailed = (outcomes: SmokeCheckOutcome[]) =>
  outcomes.some((outcome) => !outcome.passed);
