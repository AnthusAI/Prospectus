import type { Configuration, Issue, IssueRecord, KanbusClient } from "./client";
import { websiteInquiries } from "./prospect";
import { hiddenAsSpam, spamSummary } from "./spam-review";

export type LeadReviewStatus = "unreviewed" | "accepted" | "rejected";
export type LeadReviewFilter = "all" | "needs_review" | "accepted" | "rejected";

export interface LeadReview {
  status: LeadReviewStatus;
  reviewer: string | null;
  at: string | null;
  previous_status: string | null;
  previous_follow_up_at: string | null;
}

export const LEAD_REVIEW_FILTERS: Array<{ key: LeadReviewFilter; label: string }> = [
  { key: "all", label: "All" },
  { key: "needs_review", label: "Needs review" },
  { key: "accepted", label: "Accepted" },
  { key: "rejected", label: "Rejected" },
];

const FILTER_STATUS: Record<LeadReviewFilter, LeadReviewStatus | null> = {
  all: null,
  needs_review: "unreviewed",
  accepted: "accepted",
  rejected: "rejected",
};

const VALID_STATUSES: LeadReviewStatus[] = ["unreviewed", "accepted", "rejected"];

export const LARGE_DELETE_THRESHOLD = 10;
export const LEAD_LOAD_CAP = 2000;

export function deleteNeedsTypedCount(count: number): boolean {
  return count > LARGE_DELETE_THRESHOLD;
}

export function typedCountMatches(typed: string, count: number): boolean {
  return typed.trim() === String(count);
}

function unreviewedByDefault(issue: Issue, initialStatus: string): boolean {
  return issue.status === initialStatus && websiteInquiries(issue).length > 0;
}

export function leadReview(issue: Issue, initialStatus: string): LeadReview {
  const stored = issue.custom?.lead_review;
  const stringOrNull = (value: unknown) => (typeof value === "string" ? value : null);
  const candidate =
    typeof stored === "string"
      ? stored
      : stored && typeof stored === "object"
        ? (stored as { status?: unknown }).status
        : null;
  const absent = stored === undefined || stored === null;
  const fallbackStatus: LeadReviewStatus =
    absent && !unreviewedByDefault(issue, initialStatus) ? "accepted" : "unreviewed";
  const status = VALID_STATUSES.find((known) => known === candidate) ?? fallbackStatus;
  const object = stored && typeof stored === "object" ? (stored as Record<string, unknown>) : {};
  return {
    status,
    reviewer: stringOrNull(object.reviewer),
    at: stringOrNull(object.at),
    previous_status: stringOrNull(object.previous_status),
    previous_follow_up_at: stringOrNull(object.previous_follow_up_at),
  };
}

export function leadReviewStatus(issue: Issue, initialStatus: string): LeadReviewStatus {
  return leadReview(issue, initialStatus).status;
}

export function isRejectedLead(issue: Issue): boolean {
  const stored = issue.custom?.lead_review;
  const candidate =
    typeof stored === "string"
      ? stored
      : stored && typeof stored === "object"
        ? (stored as { status?: unknown }).status
        : null;
  return candidate === "rejected";
}

export function matchesFilter(issue: Issue, filter: LeadReviewFilter, initialStatus: string): boolean {
  const wanted = FILTER_STATUS[filter];
  return wanted === null || leadReviewStatus(issue, initialStatus) === wanted;
}

export function filterCounts(issues: Issue[], initialStatus: string): Record<LeadReviewFilter, number> {
  return {
    all: issues.length,
    needs_review: issues.filter((issue) => matchesFilter(issue, "needs_review", initialStatus)).length,
    accepted: issues.filter((issue) => matchesFilter(issue, "accepted", initialStatus)).length,
    rejected: issues.filter((issue) => matchesFilter(issue, "rejected", initialStatus)).length,
  };
}

export function isLikelySpamLead(issue: Issue): boolean {
  return hiddenAsSpam(issue) || spamSummary(issue).verdict === "likely_spam";
}

export function likelySpamSelectionIds(records: IssueRecord[], initialStatus: string): string[] {
  return records
    .filter(
      (record) =>
        isLikelySpamLead(record.issue) && leadReviewStatus(record.issue, initialStatus) !== "accepted",
    )
    .map((record) => record.issue.id);
}

export function deletableRecords(records: IssueRecord[]): IssueRecord[] {
  return records.filter((record) => isRejectedLead(record.issue));
}

export function deleteConfirmationText(count: number): string {
  return count === 1
    ? "Delete 1 rejected lead forever? This removes it and cannot be undone."
    : `Delete ${count} rejected leads forever? This removes them and cannot be undone.`;
}

export function leadReviewChanges(
  issue: Issue,
  status: LeadReviewStatus,
  configuration: Configuration,
  now: Date = new Date(),
): Partial<Issue> & { custom: Record<string, unknown> } {
  const previous = leadReview(issue, configuration.initial_status);
  const workflow = configuration.workflows?.prospect ?? configuration.workflows?.default ?? {};
  const closed = configuration.statuses.find((entry) => entry.semantic_category === "done")?.key;
  const canMove = (target: string | undefined): target is string =>
    Boolean(target && target !== issue.status && (workflow[issue.status] ?? []).includes(target));
  const custom = issue.custom ?? {};
  const record = (extra: Partial<LeadReview>): LeadReview => ({
    status,
    reviewer: configuration.actor_id,
    at: now.toISOString(),
    previous_status: null,
    previous_follow_up_at: null,
    ...extra,
  });

  if (status === "rejected") {
    const alreadyClosed = issue.status === closed;
    const cameFrom = previous.status === "rejected" ? previous.previous_status : null;
    const currentFollowUp = typeof custom.next_follow_up_at === "string" ? custom.next_follow_up_at : null;
    const followUpBeforeRejection =
      previous.status === "rejected" ? previous.previous_follow_up_at : currentFollowUp;
    return {
      ...(canMove(closed) ? { status: closed } : {}),
      custom: {
        ...custom,
        lead_review: record({
          previous_status: cameFrom ?? (alreadyClosed ? null : issue.status),
          previous_follow_up_at: followUpBeforeRejection,
        }),
        next_follow_up_at: null,
      },
    };
  }

  const restoreTarget =
    previous.status === "rejected" && issue.status === closed
      ? [previous.previous_status ?? undefined, configuration.initial_status].find(canMove)
      : undefined;
  const followUpToRestore =
    previous.status === "rejected" && !custom.next_follow_up_at ? previous.previous_follow_up_at : null;
  return {
    ...(restoreTarget ? { status: restoreTarget } : {}),
    custom: {
      ...custom,
      ...(followUpToRestore ? { next_follow_up_at: followUpToRestore } : {}),
      lead_review: record({}),
    },
  };
}

export interface BulkOutcome {
  succeeded: string[];
  conflicted: string[];
  failed: Array<{ id: string; message: string }>;
}

async function runForEach(
  records: IssueRecord[],
  action: (record: IssueRecord) => Promise<unknown>,
  isConflict: (cause: unknown) => boolean,
): Promise<BulkOutcome> {
  const outcome: BulkOutcome = { succeeded: [], conflicted: [], failed: [] };
  for (const record of records) {
    try {
      await action(record);
      outcome.succeeded.push(record.issue.id);
    } catch (cause) {
      if (isConflict(cause)) outcome.conflicted.push(record.issue.id);
      else outcome.failed.push({ id: record.issue.id, message: (cause as Error).message });
    }
  }
  return outcome;
}

const conflictStatus = (cause: unknown) => (cause as { status?: number } | null)?.status === 409;

export function reviewLeads(
  api: Pick<KanbusClient, "update">,
  records: IssueRecord[],
  status: LeadReviewStatus,
  configuration: Configuration,
  now: Date = new Date(),
): Promise<BulkOutcome> {
  return runForEach(
    records,
    (record) =>
      api.update(
        record.issue.id,
        record.revision,
        leadReviewChanges(record.issue, status, configuration, now),
      ),
    conflictStatus,
  );
}

export function deleteLeads(api: Pick<KanbusClient, "delete">, records: IssueRecord[]): Promise<BulkOutcome> {
  return runForEach(
    deletableRecords(records),
    (record) => api.delete(record.issue.id, record.revision),
    conflictStatus,
  );
}

export function bulkOutcomeMessage(verb: string, outcome: BulkOutcome): string {
  const parts = [`${verb} ${outcome.succeeded.length}.`];
  if (outcome.conflicted.length)
    parts.push(
      `${outcome.conflicted.length} changed since you loaded them and were left alone; reload and retry.`,
    );
  if (outcome.failed.length) parts.push(`${outcome.failed.length} failed: ${outcome.failed[0].message}`);
  return parts.join(" ");
}
