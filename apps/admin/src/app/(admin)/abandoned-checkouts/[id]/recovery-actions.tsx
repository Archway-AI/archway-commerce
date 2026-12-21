"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "../../../../components/ui/button.tsx";
import {
  canRecoverCheckoutRole,
  sendRecovery,
  type RecoveryFeedback,
} from "../../../../lib/abandoned-checkouts.ts";

export function AbandonedRecoveryActions({
  checkoutId,
  canRecoverPayment,
  hasStripeSession,
  recoveredOrderNumber,
  principalRole,
  principalKind,
}: {
  checkoutId: string;
  canRecoverPayment: boolean;
  hasStripeSession: boolean;
  recoveredOrderNumber: number | null;
  principalRole: string;
  principalKind: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<RecoveryFeedback | null>(null);
  const [resolvedOrderNumber, setResolvedOrderNumber] = useState<number | null>(recoveredOrderNumber);
  const attempt = useRef<string | null>(null);

  const perm = canRecoverCheckoutRole({ role: principalRole, kind: principalKind });

  async function runRecovery() {
    if (busy || !perm.allowed) return;
    setBusy(true);
    setFeedback(null);
    try {
      const result = await sendRecovery(checkoutId, attempt);
      setFeedback(result);
      if (result.kind === "success" || result.kind === "info") {
        setResolvedOrderNumber(result.orderNumber);
        router.refresh();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3" data-testid="abandoned-recovery-actions">
      {resolvedOrderNumber !== null ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-md)] border border-line bg-surface-subtle p-3 text-sm">
          <span>
            This checkout is already linked to{" "}
            <Link href={`/orders/${resolvedOrderNumber}`} className="font-semibold underline underline-offset-2">
              Order #{resolvedOrderNumber}
            </Link>
            .
          </span>
          <Link
            href={`/orders/${resolvedOrderNumber}`}
            className="inline-flex h-8 items-center rounded-[var(--radius-sm)] border border-line bg-surface px-3 text-xs font-medium text-fg hover:bg-surface-strong"
          >
            View order
          </Link>
        </div>
      ) : !hasStripeSession ? (
        <p className="text-sm text-muted">
          No Stripe Checkout session is attached to this checkout, so payment recovery is unavailable.
        </p>
      ) : !perm.allowed ? (
        <div className="space-y-2">
          <Button type="button" variant="secondary" disabled>
            <RefreshCw className="size-3.5" aria-hidden />
            Recover order from payment
          </Button>
          <p className="text-xs text-muted">{perm.reason}</p>
        </div>
      ) : (
        <div className="space-y-2">
          <p className="text-sm text-muted">
            If Stripe recorded payment for this checkout but the webhook was delayed or missed, recover the order here.
            If an order already exists for this checkout, pressing again reports that order and does not create a second one.
          </p>
          <Button
            type="button"
            variant="default"
            disabled={busy || !canRecoverPayment}
            onClick={runRecovery}
            data-testid="recover-checkout-btn"
          >
            <RefreshCw className={`size-3.5 ${busy ? "animate-spin" : ""}`} aria-hidden />
            {busy ? "Checking payment…" : "Recover order from payment"}
          </Button>
        </div>
      )}

      {feedback && (
        <div
          role={feedback.kind === "error" ? "alert" : "status"}
          aria-live="polite"
          data-testid="recovery-feedback"
          className={
            feedback.kind === "error"
              ? "banner banner-err"
              : feedback.kind === "success"
                ? "banner banner-ok"
                : "banner banner-info"
          }
        >
          <span>{feedback.message}</span>
          {(feedback.kind === "success" || feedback.kind === "info") && feedback.orderNumber > 0 && (
            <>
              {" "}
              <Link href={`/orders/${feedback.orderNumber}`} className="font-semibold underline underline-offset-2">
                Open Order #{feedback.orderNumber}
              </Link>
            </>
          )}
          {feedback.kind === "approval" && feedback.approvalId && (
            <>
              {" "}
              <Link href={`/approvals/${feedback.approvalId}`} className="font-semibold underline underline-offset-2">
                View approval request
              </Link>
            </>
          )}
        </div>
      )}
    </div>
  );
}
