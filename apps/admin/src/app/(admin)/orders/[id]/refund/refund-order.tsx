"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { GovernedFeedback, callAdminApi } from "../../../../../components/governed-notice.tsx";
import { ReplacementCardDialog, type ReplacementCard } from "../../../../../components/replacement-card-dialog.tsx";
import { Card, StatusBadge, type BadgeTone } from "../../../../../components/ui.tsx";
import { useGovernedAction } from "../../../../../components/use-governed-action.ts";
import { formatMoney, inputToMinor, minorToInput } from "../../../../../lib/format.ts";
import type { Held } from "../../../../../lib/held-request.ts";
import { extractReplacementGiftCard, replacementGiftCardId } from "../../../../../lib/shown-once.ts";
import {
  executeCoordinatedRefund,
  type CoordinatedRefundOutcome,
  type RefundLegReceipt,
} from "../../../../../lib/refund-exec.ts";
import {
  applyQuoteResponse,
  buildCoordinatedRefundRequests,
  buildRefundExecutionPlan,
  buildSuggestBody,
  canConfirmRefund,
  combineSuggestedRefunds,
  gatewayLabel,
  isQuoteFresh,
  maxSelectableForCardLine,
  refundBody,
  refundCards,
  restockLock,
  type CardStatus,
  type RefundFormLine,
  type RefundQuoteState,
  type SuggestedRefundQuote,
} from "../../../../../lib/refund-form.ts";
import { ConfirmDialog } from "../../../../../components/ui/dialog.tsx";
import { NativeSelect } from "../../../../../components/ui/native-select.tsx";
import { FramePage } from "../../../../../components/frame-page.tsx";

type Suggested = { suggestedRefund: SuggestedRefundQuote };
type Tender = { gateway: string; input: string; maxMinor: number };
type Delivery = { card: ReplacementCard; done: boolean };
type CoordinatedRunState = {
  baseKey: string;
  fingerprint: string;
  outcome: CoordinatedRefundOutcome;
};

const field = "rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2 py-1.5 text-sm text-fg";
const button = "rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-sm font-medium text-fg hover:bg-hover disabled:opacity-50";
const primary = "rounded-[var(--radius-sm)] bg-fg px-4 min-h-8 py-1 text-sm font-medium text-bg disabled:opacity-50";
const CARD_TITLE: Record<CardStatus, string> = { unfulfilled: "Unfulfilled", fulfilled: "Fulfilled" };

const RECEIPT_BADGE: Record<RefundLegReceipt["status"], { label: string; tone: BadgeTone }> = {
  succeeded: { label: "Succeeded", tone: "success" },
  pending_approval: { label: "Needs approval", tone: "warning" },
  failed: { label: "Failed", tone: "danger" },
  unknown: { label: "Outcome unknown", tone: "warning" },
  pending: { label: "Not sent", tone: "neutral" },
};

export function RefundOrder({ orderId, orderNumber, currency, email, refundableMinor, lines, locations, itemsFenced = null, cancelled = false }: {
  itemsFenced?: string | null;
  cancelled?: boolean;
  orderId: string; orderNumber: number; currency: string; email: string; refundableMinor: number; lines: RefundFormLine[];
  locations: { id: string; name: string }[];
}) {
  const router = useRouter();
  const cards = useMemo(() => refundCards(lines), [lines]);
  const splitLineIds = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of cards) {
      for (const l of c.lines) counts.set(l.id, (counts.get(l.id) ?? 0) + 1);
    }
    return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([id]) => id));
  }, [cards]);
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [restock, setRestock] = useState<Record<CardStatus, boolean>>({ unfulfilled: !cancelled, fulfilled: true });
  const [restockLocationId, setRestockLocationId] = useState("");
  const [refundShipping, setRefundShipping] = useState(false);
  const [shippingInput, setShippingInput] = useState("");
  const [reason, setReason] = useState("");
  const [notify, setNotify] = useState(true);
  const [suggested, setSuggested] = useState<SuggestedRefundQuote | null>(null);
  const [legQuotes, setLegQuotes] = useState<SuggestedRefundQuote[]>([]);
  const [tenders, setTenders] = useState<Tender[]>([]);
  const [confirmingKey, setConfirmingKey] = useState<string | null>(null);
  const [delivery, setDelivery] = useState<Delivery | null>(null);
  const [quoteRetry, setQuoteRetry] = useState(0);
  const [coordinatedBusy, setCoordinatedBusy] = useState(false);
  const [coordinatedRun, setCoordinatedRun] = useState<CoordinatedRunState | null>(null);
  const quoteNonceRef = useRef(0);
  const keyPrefix = `ui-refund-${orderId}`;
  const tooLarge = (held: Held) => {
    try { return ((JSON.parse(held.fingerprint) as { transactions?: { amountMinor: number }[] }).transactions ?? []).reduce((s, t) => s + t.amountMinor, 0) > refundableMinor; } catch { return false; }
  };
  const { feedback, setFeedback, startOver, busy, run, refuse, unsettled } = useGovernedAction([{ keyPrefix, subject: "the refund", outcomeShown: tooLarge }]);
  const money = useCallback((minor: string | number) => formatMoney(minor, currency), [currency]);

  const picks = cards.flatMap((c) => {
    const locked = restockLock(c.status, cancelled, c.lines) !== null;
    return c.lines.map((l) => ({
      lineId: l.id,
      productTitle: l.productTitle,
      refundableMax: l.refundableMax,
      restockableMax: l.restockableMax,
      quantity: quantities[l.selectionKey] ?? 0,
      status: c.status,
      restock: restock[c.status] && !locked && l.restockableMax > 0,
    }));
  });
  const picked = picks.filter((p) => p.quantity > 0);
  const shippingMinor = refundShipping && shippingInput.trim() ? inputToMinor(shippingInput, currency) : 0;
  const plan = buildRefundExecutionPlan(picks, restockLocationId, refundShipping ? shippingMinor : null);
  const planError = plan.ok ? null : plan.error;
  const suggestBodies = plan.ok
    ? plan.legs.map((leg) => buildSuggestBody({ items: leg.items, shippingMinor: leg.shippingMinor }))
    : null;
  const key = suggestBodies
    ? JSON.stringify([plan.mode, suggestBodies, restock.unfulfilled, restock.fulfilled, restockLocationId])
    : `conflict:${planError}`;
  const [quote, setQuote] = useState<RefundQuoteState>(() => ({ status: "loading", key, nonce: 0 }));

  useEffect(() => {
    let live = true;
    const nonce = quoteNonceRef.current + 1;
    quoteNonceRef.current = nonce;
    if (!suggestBodies) return () => { live = false; };
    Promise.all(
      suggestBodies.map((body) =>
        callAdminApi<Suggested>(`/orders/${orderId}/refunds/suggest`, {
          method: "POST",
          body,
        }),
      ),
    ).then((results) => {
      if (!live || nonce !== quoteNonceRef.current) return;
      const failed = results.find((res) => !res.ok || !res.data);
      const nextState = applyQuoteResponse(
        { status: "loading", key, nonce },
        {
          activeNonce: quoteNonceRef.current,
          responseNonce: nonce,
          key,
          ok: !failed,
          error: failed?.error,
        },
      );
      setQuote(nextState);
      if (nextState.status === "error") {
        setFeedback({ kind: "error", message: nextState.message });
        return;
      }
      const quotes = results.map((res) => res.data!.suggestedRefund);
      const combined = combineSuggestedRefunds(quotes);
      setFeedback(null);
      setLegQuotes(quotes);
      setSuggested(combined);
      if (!refundShipping && !shippingInput) setShippingInput(minorToInput(combined.shipping.maximumRefundableMinor, currency));
      setTenders(combined.suggestedTransactions.length
        ? combined.suggestedTransactions.map((t) => ({ gateway: t.gateway, input: minorToInput(t.amountMinor, currency), maxMinor: Number(t.maximumRefundableMinor) }))
        : [{ gateway: "", input: minorToInput(0, currency), maxMinor: refundableMinor }]);
    });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, orderId, currency, quoteRetry]);

  const partialFailureLocked = coordinatedRun?.outcome.status === "partial_failure";
  const isBusy = busy || coordinatedBusy;
  const quoteFresh = !planError && isQuoteFresh(quote, key);
  const recalculating = !planError && (quote.status === "loading" || quote.key !== key);
  const quoteFailed = !planError && quote.status === "error" && quote.key === key;
  const amounts = tenders.map((t) => ({ gateway: t.gateway, amountMinor: t.input.trim() ? inputToMinor(t.input, currency) : 0 }));
  const totalMinor = amounts.reduce((s, t) => s + (Number.isSafeInteger(t.amountMinor) ? t.amountMinor : 0), 0);
  const over = tenders.some((t, i) => (amounts[i]?.amountMinor ?? 0) > t.maxMinor);
  const short = quoteFresh && suggested !== null && Number(suggested.amountMinor) > 0 && totalMinor < Number(suggested.amountMinor);
  const itemCount = picked.reduce((s, p) => s + p.quantity, 0);
  const canRefund = !partialFailureLocked && canConfirmRefund({
    busy: isBusy,
    totalMinor,
    over,
    unsettled,
    quote,
    currentKey: key,
    splitDispositionError: planError,
  });

  async function runCoordinated(existingRun: CoordinatedRunState | null = null) {
    if (!plan.ok || plan.mode !== "coordinated") return;
    const fingerprint = JSON.stringify([plan.legs, amounts, reason.trim(), notify]);
    const reuse = existingRun && existingRun.fingerprint === fingerprint ? existingRun : null;
    const baseKey = reuse?.baseKey ?? `${keyPrefix}-${crypto.randomUUID()}`;
    const requests = buildCoordinatedRefundRequests({
      baseKey,
      plan,
      legQuotes,
      transactions: amounts,
      reason,
      notify,
    });
    setCoordinatedBusy(true);
    setFeedback(null);
    try {
      const outcome = await executeCoordinatedRefund({
        baseKey,
        legs: requests,
        ...(reuse ? { priorReceipts: reuse.outcome.receipts } : {}),
        call: (body, idempotencyKey) => callAdminApi(`/orders/${orderId}/refunds`, { method: "POST", body, idempotencyKey }),
      });
      setConfirmingKey(null);
      if (outcome.status === "completed") {
        setCoordinatedRun(null);
        const cardReceipt = outcome.receipts.map((r) => r.replacementCard).find((c): c is NonNullable<typeof c> => c !== null);
        if (cardReceipt?.code) return setDelivery({ card: { code: cardReceipt.code }, done: true });
        if (cardReceipt?.cardId) return setDelivery({ card: { cardId: cardReceipt.cardId }, done: true });
        leave();
        return;
      }

      setCoordinatedRun({ baseKey, fingerprint, outcome });
      const failedLeg = outcome.receipts.find((r) => r.status === "failed" || r.status === "unknown" || r.status === "pending_approval");
      if (outcome.status === "partial_failure") {
        setFeedback({
          kind: failedLeg?.status === "unknown" ? "unknown" : "error",
          message: `Step 1 (Return) succeeded, but Step 2 (Cancel) did not finish. Review the per-step receipts below before retrying Step 2.`,
        });
        router.refresh();
      } else if (failedLeg?.status === "pending_approval" && failedLeg.requestId) {
        setFeedback({ kind: "pending", requestId: failedLeg.requestId, reason: failedLeg.error ?? "Waiting for approval" });
      } else if (failedLeg?.status === "unknown") {
        setFeedback({ kind: "unknown", message: failedLeg.error ?? "We could not confirm whether Step 1 went through." });
        router.refresh();
      } else {
        setFeedback({ kind: "error", message: failedLeg?.error ?? "Step 1 could not be completed." });
      }

      const partialCard = outcome.receipts.map((r) => r.replacementCard).find((c): c is NonNullable<typeof c> => c !== null);
      if (partialCard?.code) setDelivery({ card: { code: partialCard.code }, done: false });
      else if (partialCard?.cardId) setDelivery({ card: { cardId: partialCard.cardId }, done: false });
    } finally {
      setCoordinatedBusy(false);
    }
  }

  async function submit() {
    if (!plan.ok || !isQuoteFresh(quote, key)) {
      setConfirmingKey(null);
      return;
    }
    if (plan.mode === "coordinated") {
      await runCoordinated(coordinatedRun);
      return;
    }
    let body;
    try { body = refundBody({ picks, restockLocationId, shippingMinor, reason, notify, transactions: amounts }); } catch (e) {
      setConfirmingKey(null);
      return refuse((e as Error).message);
    }
    const result = await run({
      keyPrefix, fingerprint: JSON.stringify(body), subject: "the refund", noun: "order", ok: null,
      call: (idempotencyKey) => callAdminApi(`/orders/${orderId}/refunds`, { method: "POST", body, idempotencyKey }),
    });
    setConfirmingKey(null);
    if (!result) return;
    const done = result.outcome.kind === "done";
    const code = extractReplacementGiftCard(result.answer?.data);
    const cardId = code ? null : replacementGiftCardId(result.answer?.data);
    if (code) return setDelivery({ card: { code }, done });
    if (cardId) return setDelivery({ card: { cardId }, done });
    if (done) leave();
  }

  function leave() {
    router.push(`/orders/${orderId}`);
    router.refresh();
  }

  function dismiss() {
    const done = delivery?.done;
    setDelivery(null);
    if (done) return leave();
    router.refresh();
  }

  const tenderSummary = tenders
    .filter((_, i) => (amounts[i]?.amountMinor ?? 0) > 0)
    .map((t) => (t.gateway ? gatewayLabel(t.gateway) : "the original payment"))
    .join(" and ");

  const confirmDescription = plan.ok && plan.mode === "coordinated"
    ? (() => {
        const returnQty = plan.legs[0].items.reduce((sum, item) => sum + item.quantity, 0);
        const cancelQty = plan.legs[1].items.reduce((sum, item) => sum + item.quantity, 0);
        const step1Total = money(legQuotes[0]?.amountMinor ?? "0");
        const step2Total = money(legQuotes[1]?.amountMinor ?? "0");
        return `This refund runs in 2 coordinated steps for order #${orderNumber}: Step 1 returns ${returnQty} fulfilled ${returnQty === 1 ? "unit" : "units"} (${step1Total}), then Step 2 cancels ${cancelQty} unfulfilled ${cancelQty === 1 ? "unit" : "units"} (${step2Total}). Combined refund: ${money(totalMinor)} to ${tenderSummary}.`;
      })()
    : `Refund ${money(totalMinor)} to ${tenderSummary} for order #${orderNumber}.`;

  const secondLeg = coordinatedRun?.outcome.receipts[1];
  const canRetrySecondLeg = Boolean(
    partialFailureLocked &&
    secondLeg &&
    (secondLeg.status === "failed" || secondLeg.status === "unknown"),
  );

  return (
    <div>
      <FramePage title="Refund" back={{ label: `Order #${orderNumber}`, href: `/orders/${orderId}` }} />
      <GovernedFeedback feedback={feedback} onStartOver={startOver} />
      {coordinatedRun && (
        <section
          aria-label="Coordinated refund receipts"
          data-testid="refund-leg-receipts"
          className="mt-3 space-y-3 rounded-[var(--radius-lg)] border border-line-strong bg-surface p-4 text-sm"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-fg">Coordinated refund progress</h2>
              <p className="text-xs text-muted">
                Each leg uses its own deterministic idempotency key so completed steps are never re-submitted.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {canRetrySecondLeg && (
                <button
                  type="button"
                  data-testid="retry-second-leg"
                  disabled={isBusy}
                  className={primary}
                  onClick={() => void runCoordinated(coordinatedRun)}
                >
                  {isBusy ? "Retrying…" : "Retry Step 2 (Cancel)"}
                </button>
              )}
              <Link href={`/orders/${orderId}`} className={button}>
                Back to order
              </Link>
            </div>
          </div>
          <ol className="divide-y divide-line rounded-[var(--radius-md)] border border-line">
            {coordinatedRun.outcome.receipts.map((receipt) => {
              const badge = RECEIPT_BADGE[receipt.status];
              return (
                <li key={receipt.legId} data-testid={`refund-leg-receipt-${receipt.legId}`} className="space-y-1 px-3 py-2.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-fg">{receipt.label}</span>
                    <div className="flex items-center gap-2">
                      <span className="tabular-nums font-medium text-fg">{money(receipt.amountMinor)}</span>
                      <StatusBadge label={badge.label} tone={badge.tone} />
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-muted">
                    <span>Key: <code className="font-mono text-fg">{receipt.idempotencyKey}</code></span>
                    {receipt.refundId && <span>Refund ID: <code className="font-mono text-fg">{receipt.refundId}</code></span>}
                    {receipt.requestId && <span>Request: <code className="font-mono text-fg">{receipt.requestId}</code></span>}
                  </div>
                  {receipt.error && <p className="text-danger">{receipt.error}</p>}
                </li>
              );
            })}
          </ol>
        </section>
      )}
      {itemsFenced && <p role="status" data-testid="items-fenced" className="mt-2 rounded-[var(--radius-md)] border border-line bg-surface p-3 text-sm text-fg">{itemsFenced}</p>}
      <div className="mt-4 grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          {cards.map((card) => {
            const cardLock = restockLock(card.status, cancelled, card.lines);
            return (
              <Card key={card.status} title={CARD_TITLE[card.status]}>
                <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
                  <table className="w-full border-collapse text-left text-sm">
                    <thead>
                      <tr className="border-b border-line text-xs text-muted">
                        <th className="min-w-40 pb-2 pr-4">Product</th><th className="pb-2 pr-4 text-right">Price</th><th className="pb-2 pr-4 text-right">Quantity</th><th className="pb-2 text-right">Total</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {card.lines.map((l) => {
                        const q = quantities[l.selectionKey] ?? 0;
                        const restockLine = restock[card.status] && !cardLock && l.restockableMax > 0;
                        const effectiveMax = maxSelectableForCardLine(l, card.status, quantities, restockLine);
                        const label = splitLineIds.has(l.id)
                          ? `Quantity of ${l.productTitle} to refund (${card.status})`
                          : `Quantity of ${l.productTitle} to refund`;
                        return (
                          <tr key={l.selectionKey}>
                            <td className="py-2.5 pr-4">
                              <p className="font-medium text-fg">{l.productTitle}</p>
                              {l.variantTitle && l.variantTitle !== "Default Title" && <p className="text-xs text-muted">{l.variantTitle}</p>}
                              {l.sku && <p className="font-mono text-xs text-muted">{l.sku}</p>}
                              {splitLineIds.has(l.id) && (
                                <p className="text-xs text-muted">
                                  {card.status === "fulfilled" ? "Shipped units (RETURN)" : "Unshipped units (CANCEL)"}
                                </p>
                              )}
                            </td>
                            <td className="whitespace-nowrap py-2.5 pr-4 text-right tabular-nums">{money(l.unitPriceMinor)}</td>
                            <td className="py-2.5 pr-4 text-right whitespace-nowrap">
                              <input
                                type="number" min={0} max={effectiveMax} value={q} disabled={partialFailureLocked} aria-label={label} className={`${field} w-16 text-right disabled:opacity-50`}
                                onChange={(e) => {
                                  const n = Math.trunc(Number(e.target.value));
                                  const clamped = Number.isFinite(n) ? Math.min(effectiveMax, Math.max(0, n)) : 0;
                                  setQuantities({ ...quantities, [l.selectionKey]: clamped });
                                }}
                              />
                              <span className="ml-1 text-xs text-muted">/ {effectiveMax}</span>
                            </td>
                            <td className="whitespace-nowrap py-2.5 text-right tabular-nums">{money(Number(l.unitPriceMinor) * q)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <label className="mt-3 flex items-center gap-2 text-sm text-fg">
                  <input
                    type="checkbox" checked={restock[card.status] && !cardLock} disabled={cardLock !== null || partialFailureLocked}
                    aria-describedby={cardLock ? `restock-locked-${card.status}` : undefined}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      setRestock((prev) => ({ ...prev, [card.status]: checked }));
                      if (checked) {
                        setQuantities((prev) => {
                          let changed = false;
                          const next = { ...prev };
                          for (const line of card.lines) {
                            if (line.restockableMax <= 0) continue;
                            const current = next[line.selectionKey] ?? 0;
                            const capped = Math.min(current, maxSelectableForCardLine(line, card.status, prev, true));
                            if (capped !== current) {
                              next[line.selectionKey] = capped;
                              changed = true;
                            }
                          }
                          return changed ? next : prev;
                        });
                      }
                    }}
                  />
                  Restock items
                </label>
                {cardLock && <p id={`restock-locked-${card.status}`} className="mt-1 text-xs text-muted">{cardLock}</p>}
                {card.status === "fulfilled" && restock.fulfilled && !cardLock && locations.length > 0 && (
                  <label className="mt-2 block text-xs text-muted">Restock location
                    <NativeSelect className={`${field} mt-1 block`} value={restockLocationId} disabled={partialFailureLocked} onChange={(e) => setRestockLocationId(e.target.value)}>
                      <option value="">Default location</option>
                      {locations.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                    </NativeSelect>
                  </label>
                )}
              </Card>
            );
          })}

          <Card title="Refund shipping">
            <label className="flex items-center gap-2 text-sm text-fg">
              <input type="checkbox" checked={refundShipping} disabled={partialFailureLocked} onChange={(e) => setRefundShipping(e.target.checked)} />
              Shipping · {money(suggested?.shipping.maximumRefundableMinor ?? "0")} left to refund
            </label>
            {refundShipping && (
              <label className="mt-2 block text-xs text-muted">Amount
                <input inputMode="decimal" disabled={partialFailureLocked} className={`${field} mt-1 block w-32`} value={shippingInput} onChange={(e) => setShippingInput(e.target.value)} />
              </label>
            )}
          </Card>

          <Card title="Reason for refund">
            <input aria-label="Reason for refund" disabled={partialFailureLocked} className={`${field} w-full`} value={reason} onChange={(e) => setReason(e.target.value)} />
            <p className="mt-1 text-xs text-muted">Only you and other staff can see this reason.</p>
          </Card>
        </div>

        <div className="space-y-6">
          <Card title="Summary">
            <div className="space-y-3 text-sm">
              {itemCount === 0 && shippingMinor === 0 ? <p className="text-muted">No items selected.</p> : (
                <dl className="space-y-1.5">
                  <div className="flex justify-between"><dt className="text-muted">Items subtotal ({itemCount} {itemCount === 1 ? "item" : "items"})</dt><dd className="tabular-nums">{money(suggested?.subtotalMinor ?? "0")}</dd></div>
                  <div className="flex justify-between"><dt className="text-muted">Tax</dt><dd className="tabular-nums">{money(suggested?.totalTaxMinor ?? "0")}</dd></div>
                  <div className="flex justify-between"><dt className="text-muted">Shipping</dt><dd className="tabular-nums">{money(suggested?.shipping.amountMinor ?? "0")}</dd></div>
                  <div className="flex justify-between border-t border-line pt-2 font-medium text-fg"><dt>Refund total</dt><dd className="tabular-nums">{money(suggested?.amountMinor ?? "0")}</dd></div>
                </dl>
              )}
              {plan.ok && plan.mode === "coordinated" && (
                <div
                  role="status"
                  data-testid="refund-coordinated-plan"
                  className="space-y-1.5 rounded-[var(--radius-md)] border border-line bg-bg px-3 py-2.5 text-xs"
                >
                  <p className="font-semibold text-fg">Coordinated 2-step refund</p>
                  <p className="text-muted">
                    Fulfilled returns and unfulfilled cancellations submit in order with separate idempotency keys.
                  </p>
                  <ol className="space-y-1 pt-1">
                    {plan.legs.map((leg, idx) => {
                      const qty = leg.items.reduce((sum, item) => sum + item.quantity, 0);
                      const legQuote = legQuotes[idx];
                      return (
                        <li key={leg.id} className="flex items-center justify-between gap-2 text-fg">
                          <span>{leg.label} ({qty})</span>
                          <span className="tabular-nums font-medium">
                            {quoteFresh && legQuote ? money(legQuote.amountMinor) : "—"}
                          </span>
                        </li>
                      );
                    })}
                  </ol>
                </div>
              )}
              <label className="block text-xs text-muted">Refund method
                <NativeSelect className={`${field} mt-1 block w-full`} value="original" disabled aria-describedby="refund-method-note">
                  <option value="original">Original payment</option>
                </NativeSelect>
              </label>
              <p id="refund-method-note" className="text-xs text-muted">Store credit is not offered: refunds go back to the payments the order was paid with.</p>
              <div className="space-y-2">
                <p className="text-xs font-medium text-fg">Refund amount</p>
                {tenders.map((t, i) => (
                  <label key={`${t.gateway}-${i}`} className="block text-xs text-muted">{t.gateway ? gatewayLabel(t.gateway) : "Refund amount"}
                    <input
                      inputMode="decimal" disabled={partialFailureLocked} className={`${field} mt-1 block w-full`} value={t.input}
                      onChange={(e) => setTenders(tenders.map((x, j) => (j === i ? { ...x, input: e.target.value } : x)))}
                    />
                    <span className="mt-0.5 block">{money(t.maxMinor)} available for refund</span>
                  </label>
                ))}
              </div>
              {planError && (
                <div role="alert" data-testid="refund-split-disposition-error" className="rounded-[var(--radius-md)] border border-danger/40 bg-danger/5 px-2.5 py-2 text-xs text-danger">
                  {planError}
                </div>
              )}
              {recalculating && (
                <p role="status" data-testid="refund-recalculating" className="rounded-[var(--radius-md)] border border-line bg-bg px-2.5 py-1.5 text-xs text-muted">
                  Recalculating refund quote for the current selection…
                </p>
              )}
              {quoteFailed && (
                <div role="alert" data-testid="refund-quote-error" className="space-y-1.5 rounded-[var(--radius-md)] border border-danger/40 bg-danger/5 px-2.5 py-2 text-xs text-danger">
                  <p>Refund quote could not be calculated. Confirmation is blocked until the quote updates.</p>
                  <button
                    type="button"
                    className={button}
                    onClick={() => {
                      setQuote({ status: "loading", key, nonce: quoteNonceRef.current + 1 });
                      setQuoteRetry((n) => n + 1);
                    }}
                  >
                    Retry quote
                  </button>
                </div>
              )}
              {short && <p role="status" className="text-xs text-warning">You are refunding less than the full value of the selected items.</p>}
              {over && <p role="alert" className="text-xs text-danger">An amount is more than is available for refund.</p>}
              <label className="flex items-center gap-2 text-xs text-fg"><input type="checkbox" checked={notify} disabled={partialFailureLocked} onChange={(e) => setNotify(e.target.checked)} /> Send a notification to {email}</label>
              <button
                type="button"
                className={`${primary} w-full`}
                disabled={!canRefund}
                data-archway-action="cm.payment.refund"
                onClick={() => setConfirmingKey(key)}
              >
                {recalculating ? "Recalculating…" : `Refund ${money(totalMinor)}`}
              </button>
            </div>
          </Card>
        </div>
      </div>

      <ConfirmDialog
        open={confirmingKey === key && quoteFresh}
        onOpenChange={(open) => setConfirmingKey(open ? key : null)}
        title={plan.ok && plan.mode === "coordinated" ? "Confirm 2-step refund" : "Confirm refund"}
        description={confirmDescription}
        confirmLabel={`Refund ${money(totalMinor)}`}
        busy={isBusy}
        onConfirm={submit}
      />

      {delivery && <ReplacementCardDialog card={delivery.card} onDone={dismiss} />}
    </div>
  );
}
