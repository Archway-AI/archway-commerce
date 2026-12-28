"use client";

import Link from "next/link";
import { useState } from "react";
import { GovernedFeedback, callAdminApi } from "../../../../components/governed-notice.tsx";
import { useGovernedAction } from "../../../../components/use-governed-action.ts";
import { formatMoney } from "../../../../lib/format.ts";
import type { OrderEditView } from "../../../../lib/engine-types.ts";

/**
 * What is left to settle on the order: collect an increase from an edit (payment link, or mark as paid), collect the payment of an order placed
 * with a manual payment (Mark as paid, which needs no edit), or refund a decrease with the refund that already exists.
 * `manualPending`: the order was placed with a manual payment and nothing has been paid yet; the engine's order-level mark-as-paid takes it.
 */
export function EditBalance({ paidMinor, totalMinor, orderId, currency, owedMinor, refundableMinor, canRefund, edit, manualPending = false }: { paidMinor: number; totalMinor: string; orderId: string; currency: string; owedMinor: number; refundableMinor: number; canRefund: boolean; edit: OrderEditView | null; manualPending?: boolean }) {
  // Each way of taking the money is its own action with its own key, held per order (an edit's own id, or the order's for the order-level payment).
  const prefixOf = (kind: "link" | "paid") => `ui-${kind === "paid" && manualPending ? "order" : "edit"}-${kind}-${kind === "paid" && manualPending ? orderId : edit?.id ?? orderId}`;
  const { feedback, startOver, busy, run } = useGovernedAction([
    { keyPrefix: prefixOf("link"), subject: "the payment link" },
    { keyPrefix: prefixOf("paid"), subject: "the payment" },
  ]);
  const [pressed, setPressed] = useState<"link" | "paid" | null>(null);
  const [link, setLink] = useState<string | null>(edit?.paymentUrl ?? null);

  async function pay(kind: "link" | "paid") {
    const orderLevel = kind === "paid" && manualPending;
    if (!edit && !orderLevel) return;
    const path = orderLevel ? `/orders/${orderId}/mark-as-paid` : kind === "link" ? `/order-edits/${edit!.id}/payment-link` : `/order-edits/${edit!.id}/mark-paid`;
    const body = kind === "paid" && !orderLevel ? { by: "staff" } : {};
    setPressed(kind);
    try {
      // The key survives a lost answer, a closed page and a reload (a payment recorded twice is the failure to avoid), and the page re-reads the order when the outcome is unknown.
      const result = await run({
        keyPrefix: prefixOf(kind), fingerprint: path, subject: kind === "link" ? "the payment link" : "the payment", noun: "order",
        call: (key) => callAdminApi<{ paymentUrl?: string }>(path, { method: "POST", body, idempotencyKey: key }),
        ok: kind === "link" ? "Payment link ready." : "Payment recorded.",
      });
      const url = (result?.answer?.data as { paymentUrl?: string } | null)?.paymentUrl;
      if (result?.outcome.kind === "done" && kind === "link" && url) setLink(url);
    } finally {
      setPressed(null);
    }
  }

  // Nothing left to settle: the panel goes, but what the last action said stays (a payment recorded, or one that could not be confirmed).
  if (owedMinor <= 0 && refundableMinor <= 0) return feedback ? <div className="mb-4"><GovernedFeedback feedback={feedback} onStartOver={startOver} /></div> : null;
  return (
    <div className="mx-3 p-3 text-sm">
      {owedMinor > 0 ? (
        <>
          <p className="font-medium text-fg">Amount to collect: {formatMoney(owedMinor, currency)}</p>
          <p className="text-xs text-muted">{edit ? "This order was edited and now costs more than the customer paid." : manualPending ? "This order is waiting for a payment taken another way." : "The order total is above what the customer paid."}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" disabled={busy || !edit} onClick={() => void pay("link")} className="rounded-[var(--radius-sm)] bg-fg px-3 min-h-8 py-1 text-xs font-medium text-bg disabled:opacity-50">
              {pressed === "link" ? "Making link…" : link ? "Make a new payment link" : "Send payment link"}
            </button>
            <button type="button" disabled={busy || (!edit && !manualPending)} onClick={() => void pay("paid")} className="rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-xs font-medium text-fg hover:bg-hover disabled:opacity-50">
              Mark as paid
            </button>
          </div>
          {link && <p className="mt-2 break-all text-xs text-muted">Link for the customer: <a className="underline" href={link}>{link}</a></p>}
        </>
      ) : (
        <>
          <h3 className="mb-2 font-medium">Order edit balance</h3>
          <dl className="space-y-2 px-4 text-[13px] text-muted [&_dd]:text-fg">
            <div className="flex justify-between"><dt>Paid</dt><dd>{formatMoney(paidMinor, currency)}</dd></div>
            <div className="flex justify-between"><dt>Updated total</dt><dd>{formatMoney(totalMinor, currency)}</dd></div>
            <div className="flex justify-between"><dt>Refund due</dt><dd>{formatMoney(refundableMinor, currency)}</dd></div>
          </dl>
          {canRefund && <Link href={`/orders/${orderId}/refund`} className="mt-3 ml-auto flex w-fit rounded-sm border border-line-strong px-3 py-2 text-[13px] font-medium">Refund balance</Link>}
        </>
      )}
      <div className="mt-2"><GovernedFeedback feedback={feedback} onStartOver={startOver} /></div>
    </div>
  );
}
