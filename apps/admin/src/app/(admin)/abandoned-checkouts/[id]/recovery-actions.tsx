"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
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
  const [confirmedNumber, setResolvedOrderNumber] = useState<number | null>(null);
  const resolvedOrderNumber = recoveredOrderNumber ?? confirmedNumber;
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
        <div className="flex items-center justify-between gap-2 text-sm">
          <span className="text-[13px] text-muted">Linked order</span>
          <Link href={`/orders/${resolvedOrderNumber}`} className="hover:underline">
            {recoveredOrderNumber === null ? "Open order" : resolvedOrderNumber}
          </Link>
        </div>
      ) : !hasStripeSession ? (
        <p className="text-[13px] text-muted">
          No Stripe Checkout session is attached to this checkout, so payment recovery is unavailable.
        </p>
      ) : !perm.allowed ? (
        <div className="space-y-2">
          <Button type="button" variant="secondary" disabled>
            Recover order from payment
          </Button>
          <p className="text-xs text-muted">{perm.reason}</p>
        </div>
      ) : (
        <div className="space-y-2">
          <p className="text-[13px] text-muted">
            If Stripe took payment for this checkout but no order appeared, make the order here.
            Pressing again does not make a second order.
          </p>
          <Button
            type="button"
            variant="secondary"
            disabled={busy || !canRecoverPayment}
            onClick={runRecovery}
            data-testid="recover-checkout-btn"
          >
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
