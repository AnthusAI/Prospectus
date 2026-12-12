import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Configuration, IssuePage, IssueRecord, KanbusClient } from "../client";
import {
  LEAD_REVIEW_FILTERS,
  bulkOutcomeMessage,
  LEAD_LOAD_CAP,
  deleteConfirmationText,
  deleteLeads,
  deleteNeedsTypedCount,
  deletableRecords,
  filterCounts,
  leadReview,
  likelySpamSelectionIds,
  matchesFilter,
  reviewLeads,
  typedCountMatches,
  type LeadReviewFilter,
  type LeadReviewStatus,
} from "../lead-review";
import { websiteInquiries } from "../prospect";
import { spamSummary } from "../spam-review";
import { Eyebrow } from "../shared/ui";

const LEAD_LOAD_PAGE_SIZE = 100;

const REVIEW_TEXT: Record<LeadReviewStatus, string> = {
  unreviewed: "Needs review",
  accepted: "Accepted",
  rejected: "Rejected",
};

function receivedAt(record: IssueRecord): string {
  const inquiries = websiteInquiries(record.issue);
  const latest = inquiries[inquiries.length - 1]?.received_at;
  const created = (record.issue as { created_at?: unknown }).created_at;
  const value = typeof latest === "string" ? latest : typeof created === "string" ? created : "";
  return value.slice(0, 10);
}

function sourceOf(record: IssueRecord): string {
  const inquiries = websiteInquiries(record.issue);
  const kind = inquiries[inquiries.length - 1]?.kind;
  return typeof kind === "string" ? kind : "manual";
}

export function LeadsView({
  api,
  configuration,
  version,
  search,
  onOpen,
  onError,
  onNotice,
}: {
  api: KanbusClient;
  configuration: Configuration;
  version: number;
  search: string;
  onOpen: (record: IssueRecord) => void;
  onError: (message: string) => void;
  onNotice: (message: string) => void;
}) {
  const [records, setRecords] = useState<IssueRecord[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [capped, setCapped] = useState(false);
  const [confirmingLargeDelete, setConfirmingLargeDelete] = useState(false);
  const [typedDeleteCount, setTypedDeleteCount] = useState("");
  const [filter, setFilter] = useState<LeadReviewFilter>("needs_review");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [working, setWorking] = useState(false);
  const [reloadCount, setReloadCount] = useState(0);
  const requestSequence = useRef(0);

  const initialStatus = configuration.initial_status;

  const refresh = useCallback(async () => {
    const sequence = ++requestSequence.current;
    setLoading(true);
    setCapped(false);
    const collected: IssueRecord[] = [];
    let next: string | null = null;
    try {
      do {
        const result: IssuePage = await api.issues({
          type: "prospect",
          search,
          limit: LEAD_LOAD_PAGE_SIZE,
          ...(next ? { cursor: next } : {}),
        });
        if (requestSequence.current !== sequence) return;
        collected.push(...result.issues);
        next = result.next_cursor;
        setRecords([...collected]);
        setLoaded(true);
      } while (next && collected.length < LEAD_LOAD_CAP);
      setCapped(Boolean(next));
      setLoading(false);
    } catch (cause) {
      if (requestSequence.current === sequence) {
        setLoading(false);
        onError((cause as Error).message);
      }
    }
  }, [api, search, onError]);
  useEffect(() => {
    void refresh();
  }, [refresh, version, reloadCount]);

  const counts = useMemo(
    () =>
      filterCounts(
        records.map((record) => record.issue),
        initialStatus,
      ),
    [records, initialStatus],
  );
  const shown = useMemo(
    () => records.filter((record) => matchesFilter(record.issue, filter, initialStatus)),
    [records, filter, initialStatus],
  );
  const selectedRecords = useMemo(
    () => shown.filter((record) => selectedIds.has(record.issue.id)),
    [shown, selectedIds],
  );
  const deletableSelected = deletableRecords(selectedRecords);
  const bulkDisabled = working || loading;
  const largeDeletePending = confirmingLargeDelete && deleteNeedsTypedCount(deletableSelected.length);
  const allShownSelected = shown.length > 0 && selectedRecords.length === shown.length;

  const toggle = (id: string) =>
    setSelectedIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  async function reviewSelected(status: LeadReviewStatus, verb: string) {
    setWorking(true);
    const outcome = await reviewLeads(api, selectedRecords, status, configuration);
    setWorking(false);
    setSelectedIds(new Set(outcome.conflicted.concat(outcome.failed.map((failure) => failure.id))));
    if (outcome.conflicted.length || outcome.failed.length) onError(bulkOutcomeMessage(verb, outcome));
    else onNotice(bulkOutcomeMessage(verb, outcome));
    setReloadCount((value) => value + 1);
  }

  function startDelete() {
    if (deleteNeedsTypedCount(deletableSelected.length)) {
      setTypedDeleteCount("");
      setConfirmingLargeDelete(true);
      return;
    }
    if (window.confirm(deleteConfirmationText(deletableSelected.length))) void deleteSelected();
  }

  async function deleteSelected() {
    setConfirmingLargeDelete(false);
    setWorking(true);
    const outcome = await deleteLeads(api, deletableSelected);
    setWorking(false);
    setSelectedIds(new Set(outcome.conflicted.concat(outcome.failed.map((failure) => failure.id))));
    if (outcome.conflicted.length || outcome.failed.length) onError(bulkOutcomeMessage("Deleted", outcome));
    else onNotice(bulkOutcomeMessage("Deleted", outcome));
    setReloadCount((value) => value + 1);
  }

  return (
    <main className="one-main wide" aria-label="Leads">
      <div className="one-pagehead">
        <div>
          <Eyebrow>•••••• Sell / Leads</Eyebrow>
          <h1>Leads</h1>
        </div>
        <div className="one-toolbar">
          <div className="one-segmented" role="group" aria-label="Review filter">
            {LEAD_REVIEW_FILTERS.map((entry) => (
              <button
                key={entry.key}
                type="button"
                aria-pressed={filter === entry.key}
                onClick={() => {
                  setFilter(entry.key);
                  setSelectedIds(new Set());
                }}
              >
                {entry.label} ({counts[entry.key]})
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="one-spam-actions" role="group" aria-label="Bulk actions">
        <button
          type="button"
          className="one-button small"
          disabled={bulkDisabled || shown.length === 0}
          onClick={() =>
            setSelectedIds(new Set(allShownSelected ? [] : shown.map((record) => record.issue.id)))
          }
        >
          {allShownSelected ? "Clear selection" : "Select all shown"}
        </button>
        <button
          type="button"
          className="one-button small"
          disabled={bulkDisabled}
          onClick={() => setSelectedIds(new Set(likelySpamSelectionIds(shown, initialStatus)))}
        >
          Select all likely spam
        </button>
        <button
          type="button"
          className="one-button small"
          disabled={bulkDisabled || selectedRecords.length === 0}
          onClick={() => void reviewSelected("accepted", "Accepted")}
        >
          Accept selected ({selectedRecords.length})
        </button>
        <button
          type="button"
          className="one-button small"
          disabled={bulkDisabled || selectedRecords.length === 0}
          onClick={() => void reviewSelected("rejected", "Rejected")}
        >
          Reject selected ({selectedRecords.length})
        </button>
        {filter === "rejected" && (
          <button
            type="button"
            className="one-button small"
            disabled={bulkDisabled || deletableSelected.length === 0}
            onClick={startDelete}
          >
            Delete forever ({deletableSelected.length})
          </button>
        )}
      </div>
      {largeDeletePending && (
        <form
          className="one-spam-actions"
          aria-label="Confirm delete forever"
          onSubmit={(event) => {
            event.preventDefault();
            if (typedCountMatches(typedDeleteCount, deletableSelected.length)) void deleteSelected();
          }}
        >
          <label>
            {`Type ${deletableSelected.length} to delete ${deletableSelected.length} rejected leads forever. This cannot be undone.`}
            <input
              value={typedDeleteCount}
              inputMode="numeric"
              autoComplete="off"
              onChange={(event) => setTypedDeleteCount(event.target.value)}
            />
          </label>
          <button
            type="submit"
            className="one-button small"
            disabled={!typedCountMatches(typedDeleteCount, deletableSelected.length)}
          >
            {`Delete ${deletableSelected.length} leads forever`}
          </button>
          <button type="button" className="one-button small" onClick={() => setConfirmingLargeDelete(false)}>
            Cancel
          </button>
        </form>
      )}
      {loading && loaded && <p role="status">{`Loading leads… ${records.length} so far`}</p>}
      {capped && <p role="status">{`Showing the first ${LEAD_LOAD_CAP.toLocaleString("en-US")} leads`}</p>}
      {loaded ? (
        <table className="one-table" aria-label="Leads">
          <thead>
            <tr>
              <th scope="col">
                <span className="sr-only">Select</span>
              </th>
              <th scope="col">Name</th>
              <th scope="col">Source</th>
              <th scope="col">Received</th>
              <th scope="col">Spam check</th>
              <th scope="col">Review</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((record) => {
              const review = leadReview(record.issue, initialStatus);
              const company = String(record.issue.custom?.company ?? "");
              return (
                <tr key={record.issue.id}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`Select ${record.issue.title}`}
                      checked={selectedIds.has(record.issue.id)}
                      onChange={() => toggle(record.issue.id)}
                    />
                  </td>
                  <td>
                    <a
                      href={`/pipeline/${encodeURIComponent(record.issue.id)}`}
                      onClick={(event) => {
                        if (event.metaKey || event.ctrlKey || event.shiftKey) return;
                        event.preventDefault();
                        onOpen(record);
                      }}
                    >
                      {record.issue.title}
                    </a>
                    {company && <span className="one-muted"> · {company}</span>}
                  </td>
                  <td>{sourceOf(record)}</td>
                  <td>{receivedAt(record)}</td>
                  <td>{spamSummary(record.issue).verdictText}</td>
                  <td>{REVIEW_TEXT[review.status]}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : (
        <p role="status">Loading leads…</p>
      )}
      {loaded && shown.length === 0 && <p className="one-muted">No leads match this filter.</p>}
    </main>
  );
}
