import { classify, type Answer } from "../lib/action-outcome.ts";
import Link from "next/link";

const labels = {
  accepted: "Request accepted",
  pending: "Awaiting approval",
  declined: "Request declined",
  unknown: "Unconfirmed",
  lost: "Unconfirmed · No response",
  skipped: "Not attempted",
};

type Result = keyof typeof labels;
export type CaptureReport = {
  kind: "captures";
  staffId: string;
  rows: { number: string | null; result: Result; approvalId: string | null; error: string | null }[];
};

function replyResult(id: string, reply: Answer): Result {
  if (reply.pending) return "pending";
  const data = reply.data as { order?: { id?: unknown }; code?: unknown; status?: unknown } | null;
  if ([data?.code, data?.status, reply.error].includes("outcome_unknown")) return "unknown";
  if (reply.ok) return reply.status === 200 && id && data?.order?.id === id ? "accepted" : "unknown";
  if (reply.status < 400 || [401, 403, 408, 425, 429].includes(reply.status)) return "unknown";
  return classify(reply).kind === "unknown" ? "unknown" : "declined";
}

// The existing sequential loop stops at a thrown request. A missing reply says nothing about that charge.
export function captureReport(staffId: string, items: readonly { id: string; linkValue?: string | undefined }[], replies: readonly Answer[]): CaptureReport {
  const rows = items.map(({ id, linkValue }, index) => {
    const reply = replies[index];
    const result: Result = reply ? replyResult(id, reply) : index === replies.length ? "lost" : "skipped";
    const data = reply?.data as { status?: unknown; requestId?: unknown } | null;
    const idFromReply = data?.requestId;
    const approvalId = reply?.ok && reply.status === 202 && data?.status === "pending_approval" &&
      typeof idFromReply === "string" && /^[A-Za-z0-9_-]+$/.test(idFromReply) &&
      idFromReply === reply.pending?.requestId && (reply.requestId == null || idFromReply === reply.requestId)
      ? idFromReply : null;
    return {
      number: linkValue && /^\d+$/.test(linkValue) ? linkValue : null,
      result,
      approvalId,
      error: reply && !reply.ok ? reply.error : null,
    };
  });
  return { kind: "captures", staffId, rows };
}

export function CaptureResults({ report, approverHint }: { report: CaptureReport; approverHint: string }) {
  const accepted = report.rows.filter(row => row.result === "accepted").length;
  const check = report.rows.some(row => row.result === "declined" || row.result === "lost" || row.result === "unknown");
  return (
    <section aria-label="Capture payments" className="space-y-3 text-sm [overflow-wrap:anywhere]">
      <div role={check ? "alert" : "status"} className="banner banner-warn">
        <p className="font-medium text-fg">Capture payments · {accepted} accepted {accepted === 1 ? "reply" : "replies"} for {report.rows.length} {report.rows.length === 1 ? "order" : "orders"}</p>
        <p>These replies do not confirm amounts or settlement. Check each order and its approvals before trying again. You could charge a customer twice.</p>
        {report.rows.some(row => row.result === "pending") && <p data-testid="approver-hint">Needs approval. {approverHint}</p>}
        {report.rows.some(row => row.result === "lost") && <p>Some orders may have changed. Check the list for updates.</p>}
      </div>
      <ul className="divide-y divide-line rounded-[var(--radius-lg)] border border-line">
        {report.rows.map(({ number, result, approvalId, error }, index) => (
          <li key={index} className="flex flex-col gap-1 px-3 py-2 sm:flex-row sm:justify-between sm:gap-3">
            <span className="font-medium text-fg">{number ? `Order #${number}` : `Order number unavailable (row ${index + 1})`}</span>
            <div className="min-w-0 sm:text-right">
              <span className={result === "declined" ? "font-medium text-fg" : "text-muted"}>{labels[result]}</span>
              {error && <p>{error}</p>}
              {result === "pending" && (approvalId ? (
                <Link href={`/approvals/${approvalId}`} prefetch={false} className="block font-medium text-fg underline underline-offset-4">
                  View approval request<span className="sr-only">{number ? ` for order #${number}` : ` for row ${index + 1}`}</span>
                </Link>
              ) : <p>Approval link unavailable. Check Approvals before trying again.</p>)}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
