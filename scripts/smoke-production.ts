/**
 * Post-deploy smoke check. Run it yourself with your own AWS credentials after a promotion.
 *
 *   AWS_PROFILE=papyrus-production node --import tsx scripts/smoke-production.ts
 *   AWS_PROFILE=papyrus-production PROSPECTUS_SMOKE_EMAIL=<your address> node --import tsx scripts/smoke-production.ts --submit
 *
 * Read-only unless --submit is given. Prints one PASS or FAIL line per check and never prints
 * contact data. Exits 1 on any FAIL. See docs/OPERATIONS.md "After every promotion".
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { canonicalRequest } from "../server/canonical-invoke";
import { formatSmokeCheckReport, runSmokeCheck, smokeCheckFailed } from "../server/smoke-check";

const exec = promisify(execFile);
const submitRequested = process.argv.includes("--submit");
if (process.argv.slice(2).some((argument) => argument !== "--submit")) {
  console.error("Only --submit is accepted.");
  process.exit(1);
}

const region = process.env.AWS_REGION ?? "us-east-1";
const canonicalFunctionName = process.env.PROSPECTUS_CANONICAL_FUNCTION ?? "prospectus-api";
const intakeFunctionName = process.env.PROSPECTUS_INTAKE_FUNCTION ?? "prospectus-intake-evaluation";
const amplifyAppIdentifier = "d15sc1sptohtqb";
const amplifyBranchName = "main";
const intakeStackName = process.env.PROSPECTUS_BACKEND_STACK;

const runAws = async (argumentsList: string[]): Promise<string> =>
  (await exec("aws", [...argumentsList, "--region", region], { maxBuffer: 64 * 1024 * 1024 })).stdout;

const stopWithoutCredentials = async () => {
  try {
    await runAws(["sts", "get-caller-identity"]);
  } catch {
    console.error(
      "No usable AWS credentials. Log in first, for example: AWS_PROFILE=papyrus-production aws sso login. Nothing was checked or written.",
    );
    process.exit(1);
  }
};

const invoke = async (event: unknown) => {
  const directory = await mkdtemp(join(tmpdir(), "prospectus-smoke-"));
  try {
    await writeFile(join(directory, "event.json"), JSON.stringify(event), { mode: 0o600 });
    await runAws([
      "lambda",
      "invoke",
      "--function-name",
      canonicalFunctionName,
      "--payload",
      `fileb://${join(directory, "event.json")}`,
      join(directory, "out.json"),
    ]);
    return JSON.parse(await readFile(join(directory, "out.json"), "utf8"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const readIntakeFunctionEnvironment = async () => {
  const configuration = JSON.parse(
    await runAws(["lambda", "get-function-configuration", "--function-name", intakeFunctionName]),
  );
  return (configuration.Environment?.Variables ?? {}) as Record<string, string>;
};

const readDeployedCommit = async () => {
  const listing = JSON.parse(
    await runAws([
      "amplify",
      "list-jobs",
      "--app-id",
      amplifyAppIdentifier,
      "--branch-name",
      amplifyBranchName,
      "--max-items",
      "1",
    ]),
  );
  return String(listing.jobSummaries?.[0]?.commitId ?? "");
};

const readMainBranchCommit = async () => {
  await exec("git", ["fetch", "origin", "main", "--quiet"]);
  return (await exec("git", ["rev-parse", "origin/main"])).stdout.trim();
};

const readIntakeUrl = async () => {
  if (!submitRequested) return "";
  if (process.env.PROSPECTUS_INTAKE_URL) return process.env.PROSPECTUS_INTAKE_URL;
  if (!intakeStackName) throw new Error("Set PROSPECTUS_INTAKE_URL to the EvaluationIntakeUrl stack output.");
  return (
    await runAws([
      "cloudformation",
      "describe-stacks",
      "--stack-name",
      intakeStackName,
      "--query",
      "Stacks[0].Outputs[?OutputKey=='EvaluationIntakeUrl'].OutputValue",
      "--output",
      "text",
    ])
  ).trim();
};

const readJson = async (path: string) => JSON.parse(await readFile(path, "utf8"));

await stopWithoutCredentials();

const submitAddress = process.env.PROSPECTUS_SMOKE_EMAIL;
if (submitRequested && !submitAddress) {
  console.error("--submit needs PROSPECTUS_SMOKE_EMAIL set to an address you control. Nothing was written.");
  process.exit(1);
}

const evaluationDeployment = await readJson("evaluation-deployment.json");
const leadAlertsDeployment = await readJson("lead-alerts-deployment.json");

const outcomes = await runSmokeCheck({
  request: canonicalRequest(invoke),
  readIntakeFunctionEnvironment,
  readDeployedCommit,
  readMainBranchCommit,
  fetchImpl: fetch,
  intakeUrl: await readIntakeUrl(),
  expectations: {
    contactMode: evaluationDeployment.mode,
    spamLabelling: evaluationDeployment.spamLabelling,
    leadAlertsEnabled: leadAlertsDeployment.enabled === true,
  },
  submit: submitRequested ? { email: submitAddress! } : undefined,
});

for (const line of formatSmokeCheckReport(outcomes, submitRequested)) console.log(line);
process.exit(smokeCheckFailed(outcomes) ? 1 : 0);
