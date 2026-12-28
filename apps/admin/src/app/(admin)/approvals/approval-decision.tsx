"use client";

import { DecisionActions } from "./review-panel.tsx";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../components/governed-notice.tsx";
import { ShownOnce } from "../../../components/shown-once.tsx";
import { interpretApprovalExecution, type ApprovalActionResponse } from "../../../lib/approval-execution.ts";
import type { ApprovalItem } from "../../../lib/engine-types.ts";
import type { OnceValue } from "../../../lib/shown-once.ts";

export function ApprovalDecision({
  action,
  approvalId,
  status,
  allowed,
  blockedReason,
  canFinish = false,
  finishBlockedReason,
}: {
  action?: string;
  approvalId: string;
  status?: ApprovalItem["status"] | undefined;
  allowed: boolean;
  blockedReason?: string | undefined;
  canFinish?: boolean | undefined;
  finishBlockedReason?: string | undefined;
}) {
  const router = useRouter();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"approve" | "reject" | "execute" | null>(null);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [onceValues, setOnceValues] = useState<OnceValue[]>([]);
  const [summaryRows, setSummaryRows] = useState<{ label: string; value: string }[]>([]);
  const [finished, setFinished] = useState(false);

  async function decide(verdict: "approve" | "reject") {
    setFeedback(null);
    setOnceValues([]);
    setSummaryRows([]);
    setBusy(verdict);
    try {
      const res = await callAdminApi<ApprovalActionResponse>(`/approvals/${approvalId}/${verdict}`, {
        method: "POST",
        body: note.trim() ? { note: note.trim() } : {},
      });
      const view = interpretApprovalExecution(verdict, res);
      setFeedback(view.feedback);
      setOnceValues(view.onceValues);
      setSummaryRows(view.summaryRows);
      setFinished(view.finished);
      if (res.ok) router.refresh();
    } finally {
      setBusy(null);
    }
  }

  async function finish() {
    setFeedback(null);
    setOnceValues([]);
    setSummaryRows([]);
    setBusy("execute");
    try {
      const res = await callAdminApi<ApprovalActionResponse>(`/approvals/${approvalId}/execute`, {
        method: "POST",
        body: {},
      });
      const view = interpretApprovalExecution("execute", res);
      setFeedback(view.feedback);
      setOnceValues(view.onceValues);
      setSummaryRows(view.summaryRows);
      setFinished(view.finished);
      if (res.ok) router.refresh();
    } finally {
      setBusy(null);
    }
  }

  const runnable = status === "outcome_unknown" || status === "approved";

  return (
    <div className="space-y-3">
      <GovernedFeedback feedback={feedback} />

      {onceValues.map((item) => (
        <ShownOnce
          key={item.field}
          label={item.label}
          value={item.value}
          warning={item.warning}
          codeTestId="replacement-gift-card-code"
          copyLabel="Copy code"
        />
      ))}

      {summaryRows.length > 0 && (
        <dl className="space-y-1.5 rounded-[var(--radius-md)] border border-line bg-bg px-3 py-2.5 text-xs" data-testid="execution-result">
          {summaryRows.map((row) => (
            <div key={row.label} className="flex items-baseline justify-between gap-3">
              <dt className="text-muted">{row.label}</dt>
              <dd className="text-right font-medium text-fg">{row.value}</dd>
            </div>
          ))}
        </dl>
      )}

      {finished || (status && status !== "pending" && !runnable) ? null : runnable ? (
        <div className="space-y-3">
          {!canFinish && finishBlockedReason && (
            <div role="status" className="banner banner-warn">
              <p className="font-medium text-fg">Finish unavailable</p>
              <p className="mt-0.5 text-xs text-muted">{finishBlockedReason}</p>
            </div>
          )}
          <p className="text-xs text-muted">
            {status === "outcome_unknown"
              ? "This request did not finish. Finish it to check the outcome and complete any remaining work."
              : "This request is approved and ready to run."}
          </p>
          <button
            data-testid="finish-approval"
            data-archway-action="cm.approval.execute"
            type="button"
            disabled={!canFinish || busy !== null || finished}
            onClick={() => void finish()}
            className="rounded-[var(--radius-sm)] bg-primary px-4 min-h-8 py-1 text-[13px] font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50"
          >
            {busy === "execute" ? "Finishing…" : "Finish"}
          </button>
        </div>
      ) : (
        <>
          {!allowed && blockedReason && !feedback && (
            <div role="status" className="banner banner-warn">
              <p className="font-medium text-fg">Decision unavailable</p>
              <p className="mt-0.5 text-xs text-muted">{blockedReason}</p>
            </div>
          )}

          <div>
            <label htmlFor="decision-note" className="mb-1 block text-[13px] font-medium text-fg">
              Note (optional)
            </label>
            <textarea
              id="decision-note"
              rows={3}
              maxLength={500}
              disabled={!allowed || busy !== null}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Say why you decline"
              className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-2 text-sm text-fg disabled:opacity-60"
            />
          </div>

          <p className="text-xs text-muted">Up to 500 characters.{action === "cm.payment.refund" && " Approval runs the refund."}</p>
          <DecisionActions>
            <div className="flex flex-wrap gap-2">
              <button data-archway-action="cm.approval.approve"
                type="button"
                disabled={!allowed || busy !== null}
                onClick={() => void decide("approve")}
                className={`rounded-[var(--radius-sm)] px-4 min-h-8 py-1 text-[13px] font-medium disabled:opacity-50 ${action === "cm.payment.refund" ? "bg-danger text-white hover:bg-danger/90" : "bg-primary text-on-primary hover:bg-primary-hover"}`}
              >
                {busy === "approve" ? "Approving…" : action === "cm.payment.refund" ? "Approve and run refund" : "Approve & run"}
              </button>
              <button data-archway-action="cm.approval.reject"
                type="button"
                disabled={!allowed || busy !== null}
                onClick={() => void decide("reject")}
                className="rounded-[var(--radius-sm)] border border-line bg-surface px-4 min-h-8 py-1 text-[13px] font-medium text-fg hover:bg-hover disabled:opacity-50"
              >
                {busy === "reject" ? "Declining…" : "Decline"}
              </button>
            </div>
          </DecisionActions>
        </>
      )}
    </div>
  );
}
