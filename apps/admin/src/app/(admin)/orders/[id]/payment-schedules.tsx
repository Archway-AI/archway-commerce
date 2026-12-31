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
import { longDateTime } from "../../../../lib/relative.ts";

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
    case "processing": return { kind: "ok", message: `${amount} is processing with your payment provider. It will be recorded once settled.` };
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

  return (
    <section className="mb-4 rounded-[var(--radius-lg)] border border-line bg-surface" aria-label="Payment schedule">
      <h2 className="px-3 pt-3 text-[13px] font-semibold text-fg">Payment schedule</h2>
      <p className="px-3 pt-1 text-[13px] text-fg">
        Remaining balance <strong data-testid="remaining-balance">{formatMoney(remainingBalanceMinor, currency)}</strong>
      </p>
      <ul className="m-3 divide-y divide-line rounded-[var(--radius-md)] border border-line text-[13px]">
        {schedules.map((s) => (
          <li key={s.id} className="space-y-1 px-3 py-2.5" data-testid="payment-schedule-row">
            <div className="flex items-baseline justify-between gap-3">
              <span className="font-medium text-fg">{formatMoney(s.amountMinor, s.currency || currency)}</span>
              <PlainBadge label={STATUS_LABEL[s.status]} tone={TONE[s.status]} />
            </div>
            <p className="text-xs text-muted">
              {s.dueAt ? <>Due <time dateTime={s.dueAt}>{longDateTime(s.dueAt, timeZone)}</time></> : "No due date"}
              {s.paidAt ? <> · paid {longDateTime(s.paidAt, timeZone)}</> : null}
              {s.attemptCount > 0 ? <> · {s.attemptCount} {s.attemptCount === 1 ? "attempt" : "attempts"}</> : null}
            </p>
            {s.lastError === "The payment is processing" ? (
              <p role="status" className="text-xs text-muted">{s.lastError}</p>
            ) : s.lastError ? (
              <p className="text-xs text-danger">{s.lastError}</p>
            ) : null}
            {s.paymentUrl && (s.status === "pending" || s.status === "overdue") && (
              <p className="break-all text-xs text-muted">
                Link for the customer: <a className="underline" href={s.paymentUrl}>{s.paymentUrl}</a>
              </p>
            )}
          </li>
        ))}
      </ul>
      {!readOnly && next && remaining > 0 && (
        <div className="px-3 pb-3">
          <button
            type="button"
            data-archway-action="cm.order.collect_balance"
            disabled={busy}
            onClick={() => void collect()}
            className="rounded-[var(--radius-sm)] bg-fg px-3 min-h-8 py-1 text-xs font-medium text-bg disabled:opacity-50"
          >
            {busy ? "Collecting…" : "Collect remaining balance"}
          </button>
        </div>
      )}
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
