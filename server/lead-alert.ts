import type { Inquiry } from "./intake";

export const LEAD_CONSOLE_ORIGIN = "https://prospectus.anth.us";
export const LEAD_ALERT_TIMEOUT_MILLISECONDS = 5000;
const MAXIMUM_EXCERPT_CHARACTERS = 280;

export interface LeadAlertRequest {
  inquiryId: string;
  inquiryKind: "demo" | "contact";
  name: string;
  company: string;
  messageExcerpt: string;
  spamVerdict: "clean" | "uncertain";
  leadUrl: string;
  receivedAt: string;
}

export type LeadNotifier = (request: LeadAlertRequest) => Promise<void>;

export function leadReviewIsRejected(custom: Record<string, unknown> | undefined): boolean {
  const review = custom?.lead_review;
  if (review === "rejected") return true;
  return (
    typeof review === "object" && review !== null && (review as { status?: unknown }).status === "rejected"
  );
}

export function leadAlertFor(
  inquiry: Inquiry,
  issueId: string,
  custom: Record<string, unknown> | undefined,
): LeadAlertRequest | null {
  if (inquiry.kind !== "demo" && inquiry.kind !== "contact") return null;
  if (inquiry.spam_verdict !== "clean" && inquiry.spam_verdict !== "uncertain") return null;
  if (leadReviewIsRejected(custom)) return null;
  return {
    inquiryId: inquiry.id,
    inquiryKind: inquiry.kind,
    name: inquiry.name,
    company: inquiry.company,
    messageExcerpt: inquiry.message.slice(0, MAXIMUM_EXCERPT_CHARACTERS),
    spamVerdict: inquiry.spam_verdict,
    leadUrl: `${LEAD_CONSOLE_ORIGIN}/pipeline/${encodeURIComponent(issueId)}`,
    receivedAt: inquiry.received_at,
  };
}

export async function deliverLeadAlertWithoutBlocking(
  notifier: LeadNotifier,
  request: LeadAlertRequest,
  timeoutMilliseconds: number = LEAD_ALERT_TIMEOUT_MILLISECONDS,
): Promise<"delivered" | "failed"> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("lead alert timed out")), timeoutMilliseconds);
  });
  try {
    await Promise.race([Promise.resolve().then(() => notifier(request)), timeout]);
    return "delivered";
  } catch {
    return "failed";
  } finally {
    clearTimeout(timer);
  }
}

export function lambdaLeadNotifier(
  client: { send: (command: unknown) => Promise<{ FunctionError?: string }> },
  functionName: string,
  createInvokeCommand: (input: Record<string, unknown>) => unknown,
): LeadNotifier {
  return async (request) => {
    const result = await client.send(
      createInvokeCommand({
        FunctionName: functionName,
        InvocationType: "Event",
        Payload: Buffer.from(JSON.stringify(request)),
      }),
    );
    if (result.FunctionError) throw new Error("lead alert invocation failed");
  };
}
