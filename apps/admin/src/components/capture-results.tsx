import { classify, type Answer } from "../lib/action-outcome.ts";
import { GovernedFeedback } from "./governed-notice.tsx";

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
  rows: { number: string | null; result: Result }[];
  approval: Answer["pending"];
  error: { index: number; message: string } | null;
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
    return { number: linkValue && /^\d+$/.test(linkValue) ? linkValue : null, result };
  });
  const failed = replies.findIndex(reply => !reply.ok);
  const message = replies.length === items.length ? replies[failed]?.error : null;
  // Keep the existing approval link only for a completed batch without errors.
  const approval = failed === -1 && replies.length === items.length ? replies.find(reply => reply.pending)?.pending : null;
  return {
    kind: "captures", staffId, rows,
    error: message ? { index: failed, message } : null,
    approval: approval?.requestId ? approval : null,
  };
}

export function CaptureResults({ report }: { report: CaptureReport }) {
  const accepted = report.rows.filter(row => row.result === "accepted").length;
  const check = report.rows.some(row => row.result === "declined" || row.result === "lost" || row.result === "unknown");
  return (
    <section aria-label="Capture payments" className="space-y-3 text-sm [overflow-wrap:anywhere]">
      <div role={check ? "alert" : "status"} className="banner banner-warn">
        <p className="font-medium text-fg">Capture payments · {accepted} accepted {accepted === 1 ? "reply" : "replies"} for {report.rows.length} {report.rows.length === 1 ? "order" : "orders"}</p>
        <p>These replies do not confirm amounts or settlement. Check each order and its approvals before trying again. You could charge a customer twice.</p>
        {report.rows.some(row => row.result === "lost") && <p>Some orders may have changed. Check the list for updates.</p>}
      </div>
      <ul className="divide-y divide-line rounded-[var(--radius-lg)] border border-line">
        {report.rows.map(({ number, result }, index) => (
          <li key={index} className="flex flex-col gap-1 px-3 py-2 sm:flex-row sm:justify-between sm:gap-3">
            <span className="font-medium text-fg">{number ? `Order #${number}` : `Order number unavailable (row ${index + 1})`}</span>
            <div className="min-w-0 sm:text-right">
              <span className={result === "declined" ? "font-medium text-fg" : "text-muted"}>{labels[result]}</span>
              {report.error?.index === index && <p>{report.error.message}</p>}
            </div>
          </li>
        ))}
      </ul>
      {report.approval && <GovernedFeedback feedback={{ kind: "pending", ...report.approval }} />}
    </section>
  );
}
