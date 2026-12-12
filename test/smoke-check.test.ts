import assert from "node:assert/strict";
import test from "node:test";
import {
  formatSmokeCheckReport,
  runSmokeCheck,
  smokeCheckFailed,
  type SmokeCheckOptions,
} from "../server/smoke-check";

const OPERATOR_ADDRESS = "operator@smoke.example.com";

const healthyOptions = (overrides: Partial<SmokeCheckOptions> = {}): SmokeCheckOptions => ({
  request: async (path: string) =>
    path.startsWith("/issues/")
      ? { issue: { id: "prospect-1", revision: "r1" } }
      : { issues: [{ issue: { id: "prospect-1", revision: "r1" } }] },
  readIntakeFunctionEnvironment: async () => ({
    PROSPECTUS_INTAKE_CONTACT_MODE: "real-contacts",
    PROSPECTUS_INTAKE_SPAM_LABELLING: "label",
    PROSPECTUS_LEAD_ALERT_FUNCTION: "alert-function",
  }),
  readDeployedCommit: async () => "abc123",
  readMainBranchCommit: async () => "abc123",
  fetchImpl: async () => {
    throw new Error("fetch must not be called without submit");
  },
  intakeUrl: "https://intake.invalid/",
  expectations: { contactMode: "real-contacts", spamLabelling: "label", leadAlertsEnabled: true },
  sleep: async () => undefined,
  ...overrides,
});

const outcomeNamed = (outcomes: Awaited<ReturnType<typeof runSmokeCheck>>, name: string) =>
  outcomes.find((outcome) => outcome.name === name)!;

test("every read-only check passes against a healthy backend", async () => {
  const outcomes = await runSmokeCheck(healthyOptions());
  assert.equal(smokeCheckFailed(outcomes), false);
  assert.deepEqual(
    outcomes.map((outcome) => outcome.name),
    ["prospect_list", "prospect_read", "function_settings", "deployed_commit"],
  );
});

test("the prospect list check fails when no list is returned", async () => {
  const outcomes = await runSmokeCheck(healthyOptions({ request: async () => ({}) }));
  assert.equal(outcomeNamed(outcomes, "prospect_list").reasonCode, "list_not_returned");
  assert.equal(outcomeNamed(outcomes, "prospect_read").passed, false);
});

test("the prospect list check fails when the request throws", async () => {
  const outcomes = await runSmokeCheck(
    healthyOptions({
      request: async () => {
        throw new Error("boom");
      },
    }),
  );
  assert.equal(outcomeNamed(outcomes, "prospect_list").reasonCode, "request_failed");
});

test("the prospect read check fails on a different id or a missing revision", async () => {
  const differentId = await runSmokeCheck(
    healthyOptions({
      request: async (path) =>
        path.startsWith("/issues/")
          ? { issue: { id: "other", revision: "r1" } }
          : { issues: [{ issue: { id: "prospect-1" } }] },
    }),
  );
  assert.equal(outcomeNamed(differentId, "prospect_read").reasonCode, "id_mismatch");
  const noRevision = await runSmokeCheck(
    healthyOptions({
      request: async (path) =>
        path.startsWith("/issues/")
          ? { issue: { id: "prospect-1" } }
          : { issues: [{ issue: { id: "prospect-1" } }] },
    }),
  );
  assert.equal(outcomeNamed(noRevision, "prospect_read").reasonCode, "revision_missing");
});

test("the function settings check names each mismatch", async () => {
  const run = async (variables: Record<string, string>) =>
    outcomeNamed(
      await runSmokeCheck(healthyOptions({ readIntakeFunctionEnvironment: async () => variables })),
      "function_settings",
    );
  const good = {
    PROSPECTUS_INTAKE_CONTACT_MODE: "real-contacts",
    PROSPECTUS_INTAKE_SPAM_LABELLING: "label",
    PROSPECTUS_LEAD_ALERT_FUNCTION: "alert-function",
  };
  assert.equal((await run(good)).passed, true);
  assert.equal(
    (await run({ ...good, PROSPECTUS_INTAKE_CONTACT_MODE: "synthetic" })).reasonCode,
    "contact_mode_mismatch",
  );
  assert.equal(
    (await run({ ...good, PROSPECTUS_INTAKE_SPAM_LABELLING: "shadow" })).reasonCode,
    "spam_labelling_mismatch",
  );
  assert.equal(
    (await run({ ...good, PROSPECTUS_LEAD_ALERT_FUNCTION: "" })).reasonCode,
    "lead_alerts_mismatch",
  );
});

test("lead alert function must be absent when lead alerts are disabled", async () => {
  const outcomes = await runSmokeCheck(
    healthyOptions({
      expectations: { contactMode: "real-contacts", spamLabelling: "label", leadAlertsEnabled: false },
    }),
  );
  assert.equal(outcomeNamed(outcomes, "function_settings").reasonCode, "lead_alerts_mismatch");
});

test("the commit check shows both ids and fails when they differ", async () => {
  const passing = outcomeNamed(await runSmokeCheck(healthyOptions()), "deployed_commit");
  assert.equal(passing.detail, "deployed=abc123 main=abc123");
  const failing = outcomeNamed(
    await runSmokeCheck(healthyOptions({ readMainBranchCommit: async () => "def456" })),
    "deployed_commit",
  );
  assert.equal(failing.passed, false);
  assert.equal(failing.detail, "deployed=abc123 main=def456");
});

test("submit posts one labelled inquiry with the allowed origin and prints only the prospect id", async () => {
  const posted: { url: string; init: RequestInit }[] = [];
  const outcomes = await runSmokeCheck(
    healthyOptions({
      submit: { email: OPERATOR_ADDRESS },
      fetchImpl: async (url, init) => {
        posted.push({ url: String(url), init: init! });
        return new Response("{}", { status: 202 });
      },
      request: async (path) =>
        path.startsWith("/issues/")
          ? { issue: { id: "prospect-1", revision: "r1" } }
          : { issues: [{ issue: { id: "prospect-1", revision: "r1" } }] },
    }),
  );
  assert.equal(posted.length, 1);
  assert.equal(posted[0].url, "https://intake.invalid/intake/demo");
  assert.equal((posted[0].init.headers as Record<string, string>).origin, "https://anth.us");
  assert.equal(JSON.parse(String(posted[0].init.body)).name, "TEST smoke check");
  const submission = outcomeNamed(outcomes, "synthetic_submission");
  assert.equal(submission.detail, "prospect=prospect-1");
  const lines = formatSmokeCheckReport(outcomes, true);
  assert.match(lines.at(-1)!, /Leads screen/);
});

test("submit fails on a non-202 reply and when the prospect never appears", async () => {
  const rejected = await runSmokeCheck(
    healthyOptions({
      submit: { email: OPERATOR_ADDRESS },
      fetchImpl: async () => new Response("{}", { status: 403 }),
    }),
  );
  assert.equal(outcomeNamed(rejected, "synthetic_submission").reasonCode, "intake_status_403");
  let clock = 0;
  const missing = await runSmokeCheck(
    healthyOptions({
      submit: { email: OPERATOR_ADDRESS },
      fetchImpl: async () => new Response("{}", { status: 202 }),
      request: async (path) =>
        path.startsWith("/issues/") ? { issue: { id: "prospect-1", revision: "r1" } } : { issues: [] },
      now: () => clock,
      sleep: async (milliseconds) => {
        clock += milliseconds;
      },
      pollTimeoutMilliseconds: 10000,
      pollIntervalMilliseconds: 5000,
    }),
  );
  assert.equal(outcomeNamed(missing, "synthetic_submission").reasonCode, "prospect_not_found");
});

test("the printed output contains no email address", async () => {
  const outcomes = await runSmokeCheck(
    healthyOptions({
      submit: { email: OPERATOR_ADDRESS },
      fetchImpl: async () => new Response("{}", { status: 202 }),
    }),
  );
  const printed = formatSmokeCheckReport(outcomes, true).join("\n");
  assert.equal(printed.includes("@"), false);
  assert.equal(printed.includes(OPERATOR_ADDRESS), false);
});
