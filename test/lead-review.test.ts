import assert from "node:assert/strict";
import test from "node:test";
import { KanbusClient, type Configuration, type Issue, type IssueRecord } from "../src/client";
import {
  deletableRecords,
  deleteConfirmationText,
  deleteLeads,
  filterCounts,
  leadReview,
  leadReviewChanges,
  likelySpamSelectionIds,
  matchesFilter,
  reviewLeads,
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
const record = (issue: Issue, revision = `rev-${issue.id}`): IssueRecord => ({ issue, revision });

test("a prospect without lead_review is unreviewed, and a bare string is read too", () => {
  assert.equal(leadReview(prospect("a")).status, "unreviewed");
  assert.equal(leadReview(prospect("a", "new", { lead_review: "accepted" })).status, "accepted");
  assert.equal(leadReview(prospect("a", "new", { lead_review: { status: "bogus" } })).status, "unreviewed");
});

test("accepting records who and when and leaves stage and follow-up alone", () => {
  const changes = leadReviewChanges(prospect("a"), "accepted", configuration, now);
  assert.equal(changes.status, undefined);
  assert.deepEqual(changes.custom.lead_review, {
    status: "accepted",
    reviewer: "member-1",
    at: now.toISOString(),
    previous_status: null,
  });
  assert.equal(changes.custom.next_follow_up_at, "2026-12-20");
});

test("rejecting archives, clears the follow-up, and remembers the prior stage", () => {
  const changes = leadReviewChanges(prospect("a"), "rejected", configuration, now);
  assert.equal(changes.status, "lost");
  assert.equal(changes.custom.next_follow_up_at, null);
  assert.equal(
    leadReview({ ...prospect("a"), custom: changes.custom } as unknown as Issue).previous_status,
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
    prospect("a"),
    prospect("b", "new", { lead_review: { status: "accepted" } }),
    prospect("c", "lost", { lead_review: { status: "rejected" } }),
    prospect("d"),
  ];
  assert.deepEqual(filterCounts(issues), { all: 4, needs_review: 2, accepted: 1, rejected: 1 });
  assert.equal(matchesFilter(issues[2], "rejected"), true);
  assert.equal(matchesFilter(issues[2], "needs_review"), false);
});

test("select all likely spam skips clean and accepted leads", () => {
  const records = [
    record(prospect("spam", "new", {}, ["likely-spam"])),
    record(prospect("clean")),
    record(prospect("kept", "new", { lead_review: { status: "accepted" } }, ["likely-spam"])),
  ];
  assert.deepEqual(likelySpamSelectionIds(records), ["spam"]);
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
  assert.deepEqual(deletableRecords([rejected, accepted, record(prospect("u"))]), [rejected]);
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
