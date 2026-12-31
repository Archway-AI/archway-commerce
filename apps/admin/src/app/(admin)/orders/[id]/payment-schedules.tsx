"use client";

// What is still to take on an order paid with a deposit: the instalments the engine holds, and the one governed write that charges the next one.
// The charge is money, so it goes through useGovernedAction: one Idempotency-Key per schedule, held until the engine answers about that request.
import { useState } from "react";
import { useRouter } from "next/navigation";
import { GovernedFeedback, callAdminApi } from "../../../../components/governed-notice.tsx";
import { useGovernedAction } from "../../../../components/use-governed-action.ts";
import { PlainBadge } from "../../../../components/badges.tsx";
import type { CollectBalanceResponse, PaymentScheduleView } from "../../../../lib/engine-types.ts";
import { formatMoney } from "../../../../lib/format.ts";
import { shortDateTime } from "../../../../lib/relative.ts";

const TONE: Record<PaymentScheduleView["status"], "neutral" | "warning" | "success" | "critical"> = {
  pending: "warning",
  overdue: "critical",
  paid: "success",
  cancelled: "neutral",
};

const STATUS_LABEL: Record<PaymentScheduleView["status"], string> = {
  pending: "Pending",
  overdue: "Overdue",
  paid: "Paid",
  cancelled: "Cancelled",
};

/** The instalment the button charges: the first one still to take. Nothing to take means no button. */
export const nextToCollect = (schedules: readonly PaymentScheduleView[]): PaymentScheduleView | null =>
  schedules.find((s) => s.status === "pending" || s.status === "overdue") ?? null;

/** What the screen says about each answer the engine gives. A charge the customer has to finish is neither done nor refused, so it has its own notice. */
export function collectMessage(outcome: CollectBalanceResponse["outcome"], amount: string): { kind: "ok" | "error" | "action"; message: string } {
  switch (outcome) {
    case "paid": return { kind: "ok", message: `${amount} collected.` };
    case "processing": return { kind: "ok", message: `${amount} is processing with Stripe. It will be recorded once settled.` };
    case "requires_action": return { kind: "action", message: `${amount} is waiting for the customer to finish the payment.` };
    case "declined": return { kind: "error", message: `The payment of ${amount} was declined. The customer's bank refused it.` };
  }
}

export function PaymentSchedules({ orderId, currency, remainingBalanceMinor, schedules, timeZone, readOnly }: {
  orderId: string;
  currency: string;
  remainingBalanceMinor: string;
  schedules: PaymentScheduleView[];
  timeZone: string;
  readOnly: boolean;
}) {
  const router = useRouter();
  const next = nextToCollect(schedules);
  // One action, one key prefix: the key the hook mints under it survives a lost answer, a reload and a sign-out, so a charge is never taken twice.
  const action = { keyPrefix: `ui-collect-balance-${orderId}`, subject: "the payment" };
  const { feedback, setFeedback, busy, run, startOver } = useGovernedAction([action]);
  const [waiting, setWaiting] = useState<{ message: string; paymentUrl: string | null } | null>(null);
  const [copyNotice, setCopyNotice] = useState("");
  async function copyLink(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopyNotice("Payment link copied.");
    } catch {
      setCopyNotice("Could not copy. Open the payment link to copy it.");
    }
  }
  const remaining = Number(remainingBalanceMinor);

  async function collect() {
    if (!next) return;
    setWaiting(null);
    const body = { scheduleId: next.id };
    const result = await run({
      ...action,
      fingerprint: JSON.stringify(body),
      noun: "order",
      // The engine answers 200 for a declined charge too, so the outcome, not the status, decides what the screen says.
      ok: null,
      rereadOnRefusal: true,
      call: (key) => callAdminApi<CollectBalanceResponse>(`/orders/${orderId}/collect-balance`, { method: "POST", body, idempotencyKey: key }),
    });
    if (!result || result.outcome.kind !== "done") return;
    const data = result.answer?.data as CollectBalanceResponse | null;
    const said = collectMessage(data?.outcome ?? "requires_action", formatMoney(next.amountMinor, currency));
    if (said.kind === "action") setWaiting({ message: said.message, paymentUrl: data?.paymentUrl ?? null });
    else setFeedback({ kind: said.kind, message: said.message });
    router.refresh();
  }

  const links = schedules.filter(s => s.paymentUrl && (s.status === "pending" || s.status === "overdue"));
  const singleLink = links.length === 1 ? links[0]?.paymentUrl : null;
  return (
    <section className="m-3 rounded-lg border border-line" aria-label="Payment schedule">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-3">
        <h2 className="text-sm font-medium">Payment schedule</h2>
        <p className="text-[13px] text-muted">
          <span data-testid="remaining-balance">{formatMoney(remainingBalanceMinor, currency)}</span> remaining
        </p>
      </div>
      <div className="min-w-0 max-w-full overflow-x-auto p-3">
        <table className="w-full text-left text-xs">
          <thead className="text-muted [&_th]:font-normal"><tr><th>Due</th><th className="w-32 px-2 text-right">Amount</th><th className="w-36">Status</th></tr></thead>
          <tbody>
          {schedules.map((s) => (
            <tr key={s.id} className="border-t border-line align-top" data-testid="payment-schedule-row">
              <td className="py-2">{s.dueAt ? <time dateTime={s.dueAt}>{shortDateTime(s.dueAt, timeZone)}</time> : "No due date"}</td>
              <td className="p-2 text-right text-sm tabular-nums">{formatMoney(s.amountMinor, s.currency || currency)}</td>
              <td className="py-2 wrap-anywhere">
                <PlainBadge label={STATUS_LABEL[s.status]} tone={TONE[s.status]} />
                {s.paidAt ? <> · paid {shortDateTime(s.paidAt, timeZone)}</> : null}
                {s.attemptCount > 0 ? <> · {s.attemptCount} {s.attemptCount === 1 ? "attempt" : "attempts"}</> : null}
                {s.lastError === "The payment is processing" ? (
                  <p role="status" className="text-xs text-muted">{s.lastError}</p>
                ) : s.lastError ? (
                  <p className="text-xs text-danger">{s.lastError}</p>
                ) : null}
                {s.paymentUrl && links.includes(s) && (
                  <div className="mt-2 flex flex-wrap justify-end gap-2">
                    {!singleLink && <button type="button" className="rounded border border-line px-2 py-1" onClick={() => void copyLink(s.paymentUrl!)}>Copy payment link</button>}
                    <a className="py-1 text-[13px] font-medium text-muted underline" href={s.paymentUrl}>Open payment link<span className="sr-only"> {s.paymentUrl}</span></a>
                  </div>
                )}
              </td>
            </tr>
          ))}
          </tbody>
        </table>
        {(singleLink || (!readOnly && next && remaining > 0)) && (
          <div className="flex flex-wrap gap-2 border-t border-line pt-3">
            {singleLink && (
              <button type="button" className="min-h-8 rounded border border-line px-3 text-[13px] font-medium" onClick={() => void copyLink(singleLink)}>Copy payment link</button>
            )}
            {!readOnly && next && remaining > 0 && (
              <button
                type="button"
                data-archway-action="cm.order.collect_balance"
                disabled={busy}
                onClick={() => void collect()}
                className="min-h-8 rounded-[var(--radius-sm)] border border-line-strong px-3 py-1 text-[13px] font-medium text-fg disabled:opacity-50"
              >
                {busy ? "Collecting…" : "Collect remaining balance"}
              </button>
            )}
          </div>
        )}
        {copyNotice ? <p role="status" className="text-xs">{copyNotice}</p> : null}
      </div>
      {waiting && (
        <div role="status" className="banner banner-warn mx-3 mb-3 space-y-1" data-testid="collect-requires-action">
          <p className="font-medium text-fg">{waiting.message}</p>
          {waiting.paymentUrl && (
            <p className="break-all text-xs">
              Link for the customer: <a className="underline" href={waiting.paymentUrl}>{waiting.paymentUrl}</a>
            </p>
          )}
        </div>
      )}
      <div className="px-3 pb-3">
        <GovernedFeedback feedback={feedback} onStartOver={startOver} />
      </div>
    </section>
  );
}
