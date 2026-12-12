import type { Configuration, IssueRecord, KanbusClient } from "../client";
import { leadReview, leadReviewChanges, type LeadReviewStatus } from "../lead-review";
import type { Write } from "./PipelineView";

const STATE_TEXT: Record<LeadReviewStatus, string> = {
  unreviewed: "Needs review",
  accepted: "Accepted as real",
  rejected: "Rejected as not real",
};

export function LeadReviewPanel({
  record,
  configuration,
  api,
  busy,
  write,
}: {
  record: IssueRecord;
  configuration: Configuration;
  api: KanbusClient;
  busy: boolean;
  write: Write;
}) {
  const review = leadReview(record.issue, configuration.initial_status);
  const decide = (status: LeadReviewStatus) =>
    void write(() =>
      api.update(record.issue.id, record.revision, leadReviewChanges(record.issue, status, configuration)),
    );
  return (
    <section className="one-spam" aria-label="Lead review">
      <span className="one-field-label">Lead review</span>
      <p>
        <span className={`one-spam-badge ${review.status}`}>{STATE_TEXT[review.status]}</span>
        {review.reviewer && review.at && (
          <span className="one-muted">
            {" "}
            · {review.reviewer}, {review.at.slice(0, 10)}
          </span>
        )}
      </p>
      {review.status === "rejected" && (
        <p className="one-muted">Archived and out of the pipeline. Undo to restore it.</p>
      )}
      <div className="one-spam-actions" role="group" aria-label="Lead review decision">
        {review.status !== "accepted" && review.status !== "rejected" && (
          <button
            type="button"
            className="one-button small"
            disabled={busy}
            onClick={() => decide("accepted")}
          >
            Accept as real
          </button>
        )}
        {review.status !== "rejected" && (
          <button
            type="button"
            className="one-button small"
            disabled={busy}
            onClick={() => decide("rejected")}
          >
            Reject as not real
          </button>
        )}
        {review.status !== "unreviewed" && (
          <button
            type="button"
            className="one-button small"
            disabled={busy}
            onClick={() => decide("unreviewed")}
          >
            {review.status === "rejected" ? "Undo rejection" : "Mark needs review"}
          </button>
        )}
      </div>
    </section>
  );
}
