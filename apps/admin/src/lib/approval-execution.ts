import type { ActionFeedback } from "../components/governed-notice.tsx";
import type { ApprovalItem } from "./engine-types.ts";
import { extractReplacementGiftCard, summarizeResultBody, type OnceValue } from "./shown-once.ts";

export type ApprovalActionResponse = {
  approval?: ApprovalItem;
  message?: string;
  result?: { status: number; body?: unknown; onceFields?: string[] };
};

export type ApprovalExecutionView = {
  feedback: ActionFeedback;
  onceValues: OnceValue[];
  summaryRows: { label: string; value: string }[];
  finished: boolean;
};

/** Approval and settlement are separate. A split refund can fail after one tender succeeded. */
export function refundFailure(approval: ApprovalItem): string {
  const decision = approval.approval === "person" ? "Approval saved. "
    : approval.approval === "policy" ? "Approved by policy. "
    : approval.approval === "self_owner" ? "Owner approval saved. " : "";
  return decision + "Refund failed. Part may have gone through. Check the order before refunding again.";
}

/** Maps a POST /approvals/:id/{approve|reject|execute} response to UI feedback and any one-time values to display once. */
export function interpretApprovalExecution(
  action: "approve" | "reject" | "execute",
  response: { ok: boolean; error: string | null; data: ApprovalActionResponse | null },
): ApprovalExecutionView {
  if (!response.ok) {
    const fallback = action === "execute" ? "Failed to finish request." : `Failed to ${action} request.`;
    return {
      feedback: { kind: "error", message: response.error ?? fallback },
      onceValues: [],
      summaryRows: [],
      finished: false,
    };
  }

  const approval = response.data?.approval;
  const result = response.data?.result;
  const isRefund = approval?.action === "cm.payment.refund";
  const replacement = isRefund ? extractReplacementGiftCard(result?.body) : null;
  const onceValues = replacement ? [replacement] : [];
  // A non-refund executor can return any one-time field, including an entire customer record.
  const onceFields = result?.onceFields;
  const storedBody = onceFields && result?.body && typeof result.body === "object"
    ? Object.fromEntries(Object.entries(result.body).filter(([field]) => !onceFields.includes(field)))
    : null;
  const summary = summarizeResultBody(isRefund ? result?.body : storedBody, isRefund);

  if (action === "reject") {
    return {
      feedback: { kind: "ok", message: "Request rejected." },
      onceValues: [],
      summaryRows: [],
      finished: true,
    };
  }

  if (approval?.status === "failed") {
    const outcomeError = approval.outcome && "ok" in approval.outcome && !approval.outcome.ok ? approval.outcome.error : null;
    const error = summary.error ?? (isRefund ? outcomeError?.trim() : outcomeError);
    const fallback = action === "approve" ? "Request approved, but execution failed." : "The request failed.";
    return {
      feedback: { kind: "error", message: isRefund ? error || refundFailure(approval) : error ?? fallback },
      onceValues,
      summaryRows: isRefund && error ? [{ label: "Refund result", value: refundFailure(approval) }, ...summary.rows] : summary.rows,
      finished: true,
    };
  }

  if (approval?.status === "outcome_unknown") {
    const reason = approval.outcome && "unknown" in approval.outcome ? approval.outcome.reason : null;
    return {
      feedback: {
        kind: "unknown",
        message: isRefund
          ? ["Outcome unknown. Do not refund again until it settles.", reason].filter(Boolean).join(" ")
          : reason ? `Outcome is still unknown: ${reason}` : "Outcome is still unknown. Try finishing again.",
      },
      onceValues,
      summaryRows: summary.rows,
      finished: false,
    };
  }

  if (approval?.status === "approved") {
    return {
      feedback: {
        kind: "ok",
        message: response.data?.message ?? (action === "approve" ? "Request approved. Waiting for the requester to run it." : "Request is approved."),
      },
      onceValues,
      summaryRows: summary.rows,
      finished: false,
    };
  }

  return {
    feedback: {
      kind: "ok",
      message: action === "approve" ? "Request approved and executed." : "Request finished.",
    },
    onceValues,
    summaryRows: summary.rows,
    finished: true,
  };
}
