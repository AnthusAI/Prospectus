import assert from "node:assert/strict";
import test from "node:test";
import { KanbusClient, type Configuration, type Issue, type IssueRecord } from "../src/client";
import {
  deletableRecords,
  deleteConfirmationText,
  deleteLeads,
  deleteNeedsTypedCount,
  filterCounts,
  leadReview,
  leadReviewChanges,
  likelySpamSelectionIds,
  matchesFilter,
  reviewLeads,
  typedCountMatches,
} from "../src/lead-review";
import { leadReviewIsRejected } from "../server/lead-alert";

const configuration = {
  actor_id: "member-1",
  initial_status: "new",
  types: ["prospect"],
  statuses: [
    { key: "new", name: "New", category: "To do", semantic_category: "todo" },
    { key: "contacted", name: "Contacted", category: "In progress", semantic_category: "in_progress" },
    { key: "lost", name: "Closed", category: "Done", semantic_category: "done" },
  ],
  workflows: { default: { new: ["contacted", "lost"], contacted: ["lost"], lost: ["new", "contacted"] } },
} as unknown as Configuration;

const now = new Date("2026-12-11T10:00:00.000Z");

const prospect = (
  id: string,
  status = "contacted",
  custom: Record<string, unknown> = {},
  labels: string[] = [],
): Issue =>
  ({
    id,
    title: id,
    type: "prospect",
    status,
    labels,
    custom: { next_follow_up_at: "2026-12-20", ...custom },
  }) as unknown as Issue;
const websiteLead = (
  id: string,
  status = "new",
  custom: Record<string, unknown> = {},
  labels: string[] = [],
) => prospect(id, status, { inquiries: [{ id: `inquiry-${id}`, kind: "demo" }], ...custom }, labels);
const record = (issue: Issue, revision = `rev-${issue.id}`): IssueRecord => ({ issue, revision });

test("a website inquiry in the initial stage without lead_review needs review", () => {
  assert.equal(leadReview(websiteLead("a"), "new").status, "unreviewed");
});

test("a prospect past the initial stage without lead_review reads as accepted", () => {
  assert.equal(leadReview(websiteLead("a", "customer"), "new").status, "accepted");
  assert.equal(leadReview(websiteLead("a", "contacted"), "new").status, "accepted");
});

test("a hand-created prospect in the initial stage without lead_review reads as accepted", () => {
  assert.equal(leadReview(prospect("a", "new"), "new").status, "accepted");
});

test("a bare string and a bogus status are read from stored lead_review", () => {
  assert.equal(leadReview(prospect("a", "new", { lead_review: "accepted" }), "new").status, "accepted");
  assert.equal(
    leadReview(websiteLead("a", "new", { lead_review: { status: "bogus" } }), "new").status,
    "unreviewed",
  );
});

test("accepting records who and when and leaves stage and follow-up alone", () => {
  const changes = leadReviewChanges(prospect("a"), "accepted", configuration, now);
  assert.equal(changes.status, undefined);
  assert.deepEqual(changes.custom.lead_review, {
    status: "accepted",
    reviewer: "member-1",
    at: now.toISOString(),
    previous_status: null,
    previous_follow_up_at: null,
  });
  assert.equal(changes.custom.next_follow_up_at, "2026-12-20");
});

test("rejecting archives, clears the follow-up, and remembers the prior stage", () => {
  const changes = leadReviewChanges(prospect("a"), "rejected", configuration, now);
  assert.equal(changes.status, "lost");
  assert.equal(changes.custom.next_follow_up_at, null);
  assert.equal(
    leadReview({ ...prospect("a"), custom: changes.custom } as unknown as Issue, "new").previous_status,
    "contacted",
  );
});

test("undoing a rejection returns the lead to the stage it came from", () => {
  const rejected = {
    ...prospect("a"),
    status: "lost",
    ...leadReviewChanges(prospect("a"), "rejected", configuration, now),
  } as unknown as Issue;
  const restored = leadReviewChanges(rejected, "unreviewed", configuration, now);
  assert.equal(restored.status, "contacted");
  assert.equal((restored.custom.lead_review as { status: string }).status, "unreviewed");
});

function rejectedAfter(issue: Issue): Issue {
  const changes = leadReviewChanges(issue, "rejected", configuration, now);
  return { ...issue, status: "lost", custom: changes.custom } as unknown as Issue;
}

test("rejecting then undoing restores the stage and the follow-up date", () => {
  const restored = leadReviewChanges(rejectedAfter(prospect("a")), "unreviewed", configuration, now);
  assert.equal(restored.status, "contacted");
  assert.equal(restored.custom.next_follow_up_at, "2026-12-20");
});

test("rejecting an already rejected lead keeps the remembered follow-up date", () => {
  const again = leadReviewChanges(rejectedAfter(prospect("a")), "rejected", configuration, now);
  assert.equal(
    (again.custom.lead_review as { previous_follow_up_at: string }).previous_follow_up_at,
    "2026-12-20",
  );
});

test("undoing a rejection keeps a follow-up date entered after the rejection", () => {
  const rejected = rejectedAfter(prospect("a"));
  const withNewDate = {
    ...rejected,
    custom: { ...rejected.custom, next_follow_up_at: "2027-01-05" },
  } as Issue;
  assert.equal(
    leadReviewChanges(withNewDate, "unreviewed", configuration, now).custom.next_follow_up_at,
    "2027-01-05",
  );
});

test("accepting from rejected also restores the follow-up date", () => {
  assert.equal(
    leadReviewChanges(rejectedAfter(prospect("a")), "accepted", configuration, now).custom.next_follow_up_at,
    "2026-12-20",
  );
});

test("rejecting a lead with no follow-up restores nothing", () => {
  const rejected = rejectedAfter(prospect("a", "contacted", { next_follow_up_at: null }));
  assert.equal(leadReviewChanges(rejected, "unreviewed", configuration, now).custom.next_follow_up_at, null);
});

test("the stored shape is read by the Caducus alert hook as rejected", () => {
  const changes = leadReviewChanges(prospect("a"), "rejected", configuration, now);
  assert.equal(leadReviewIsRejected(changes.custom), true);
  assert.equal(
    leadReviewIsRejected(leadReviewChanges(prospect("a"), "accepted", configuration, now).custom),
    false,
  );
});

test("filters and counts split leads by review state", () => {
  const issues = [
    websiteLead("a"),
    prospect("b", "new", { lead_review: { status: "accepted" } }),
    prospect("c", "lost", { lead_review: { status: "rejected" } }),
    websiteLead("d"),
    prospect("e", "customer"),
  ];
  assert.deepEqual(filterCounts(issues, "new"), { all: 5, needs_review: 2, accepted: 2, rejected: 1 });
  assert.equal(matchesFilter(issues[2], "rejected", "new"), true);
  assert.equal(matchesFilter(issues[2], "needs_review", "new"), false);
  assert.equal(matchesFilter(issues[4], "needs_review", "new"), false);
});

test("counts stay exact for hundreds of leads", () => {
  const issues = Array.from({ length: 250 }, (_, index) =>
    index % 5 === 0 ? prospect(`p${index}`, "customer") : websiteLead(`p${index}`),
  );
  assert.deepEqual(filterCounts(issues, "new"), { all: 250, needs_review: 200, accepted: 50, rejected: 0 });
});

test("select all likely spam skips clean and accepted leads", () => {
  const records = [
    record(websiteLead("spam", "new", {}, ["likely-spam"])),
    record(websiteLead("clean")),
    record(prospect("kept", "new", { lead_review: { status: "accepted" } }, ["likely-spam"])),
    record(prospect("customer", "customer", {}, ["likely-spam"])),
  ];
  assert.deepEqual(likelySpamSelectionIds(records, "new"), ["spam"]);
});

test("select all likely spam reaches every lead of a large list", () => {
  const records = Array.from({ length: 250 }, (_, index) =>
    record(websiteLead(`p${index}`, "new", {}, index % 2 === 0 ? ["likely-spam"] : [])),
  );
  assert.equal(likelySpamSelectionIds(records, "new").length, 125);
});

test("bulk review updates each lead with its own revision and reports conflicts", async () => {
  const calls: Array<{ id: string; revision: string }> = [];
  const api = {
    update: async (id: string, revision: string) => {
      calls.push({ id, revision });
      if (id === "b") throw Object.assign(new Error("conflict"), { status: 409 });
      return record(prospect(id));
    },
  };
  const outcome = await reviewLeads(
    api,
    [record(prospect("a")), record(prospect("b")), record(prospect("c"))],
    "rejected",
    configuration,
    now,
  );
  assert.deepEqual(calls, [
    { id: "a", revision: "rev-a" },
    { id: "b", revision: "rev-b" },
    { id: "c", revision: "rev-c" },
  ]);
  assert.deepEqual(outcome.succeeded, ["a", "c"]);
  assert.deepEqual(outcome.conflicted, ["b"]);
});

test("only rejected leads are deletable, the confirmation names the count, and each delete carries its revision", async () => {
  const rejected = record(prospect("r", "lost", { lead_review: { status: "rejected" } }));
  const accepted = record(prospect("k", "new", { lead_review: { status: "accepted" } }));
  assert.deepEqual(deletableRecords([rejected, accepted, record(websiteLead("u"))]), [rejected]);
  assert.match(deleteConfirmationText(3), /Delete 3 rejected leads forever/);
  assert.match(deleteConfirmationText(1), /Delete 1 rejected lead forever/);
  const requests: Array<{ url: string; method?: string; ifMatch: string | null }> = [];
  const client = new KanbusClient(
    "/api",
    () => "token",
    async (url, options) => {
      requests.push({
        url: String(url),
        method: options?.method,
        ifMatch: new Headers(options?.headers).get("If-Match"),
      });
      return Response.json({});
    },
  );
  const outcome = await deleteLeads(client, [rejected, accepted]);
  assert.deepEqual(outcome.succeeded, ["r"]);
  assert.deepEqual(requests, [{ url: "/api/issues/r", method: "DELETE", ifMatch: "rev-r" }]);
});

test("deleting more than ten leads requires typing the count", () => {
  assert.equal(deleteNeedsTypedCount(10), false);
  assert.equal(deleteNeedsTypedCount(11), true);
  assert.equal(typedCountMatches(" 11 ", 11), true);
  assert.equal(typedCountMatches("10", 11), false);
  assert.equal(typedCountMatches("", 11), false);
});
