"use client";

import { MoneyInput } from "../../../../../components/ui/input.tsx";
import { TriangleAlert } from "lucide-react";
import { ProductThumb } from "../../../../../components/inv-ui/product-thumb.tsx";
import { mediaPreviewUrl } from "../../../../../lib/media-list.ts";

// Group refund lines by fulfillment status. Staff can refund shipping and add a private reason.
// POST /orders/:id/refunds/suggest supplies the amounts per payment for the confirmation dialog.
import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { GovernedFeedback, callAdminApi } from "../../../../../components/governed-notice.tsx";
import { ReplacementCardDialog, type ReplacementCard } from "../../../../../components/replacement-card-dialog.tsx";
import { Card } from "../../../../../components/ui.tsx";
import { useGovernedAction } from "../../../../../components/use-governed-action.ts";
import { formatMoney, moneyProblem, minorUnits, minorToInput } from "../../../../../lib/format.ts";
import type { Held } from "../../../../../lib/held-request.ts";
import { extractReplacementGiftCard, replacementGiftCardId } from "../../../../../lib/shown-once.ts";
import {
  applyQuoteResponse,
  canConfirmRefund,
  gatewayLabel,
  isQuoteFresh,
  refundAmountInput,
  excessRefundNotice,
  refundBody,
  refundCards,
  restockLock,
  type CardStatus,
  type RefundFormLine,
  type RefundQuoteState,
} from "../../../../../lib/refund-form.ts";
import { Button, Dialog, DialogContent, DialogTitle, DialogDescription, DialogFooter, SelectField } from "@archwayai/ui/ui";
import { FramePage, TitleSlot } from "../../../../../components/frame-page.tsx";

type Suggested = {
  suggestedRefund: {
    amountMinor: string; subtotalMinor: string; totalTaxMinor: string; maximumRefundableMinor: string;
    shipping: { amountMinor: string; maximumRefundableMinor: string };
    suggestedTransactions: { parentTransactionId?: string | null; gateway: string; amountMinor: string; maximumRefundableMinor: string }[];
  };
};
type Tender = { id: string; gateway: string; input: string; maxMinor: number };
/** The replacement gift card the refund funded, and whether the refund went through (then the page goes back to the order once it is dismissed). */
type Delivery = { card: ReplacementCard; done: boolean };

const field = "h-9 rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2 py-1.5 text-sm text-fg";
const button = "rounded-[var(--radius-sm)] border border-line bg-surface px-3 min-h-8 py-1 text-[13px] font-medium text-fg hover:bg-hover disabled:opacity-50";
const primary = "rounded-[var(--radius-sm)] bg-fg px-4 min-h-8 py-1 text-[13px] font-medium text-bg disabled:opacity-50";
const CARD_TITLE: Record<CardStatus, string> = { unfulfilled: "Unfulfilled", fulfilled: "Fulfilled" };

export function RefundOrder({ editBalance = "0", orderId, orderNumber, currency, email, customerName, refundableMinor, lines, locations, itemsFenced = null, cancelled = false }: {
  /** The engine's refusal of item refunds on this order, shown in place of the items. */
  itemsFenced?: string | null;
  editBalance?: string;
  /** The order was cancelled: its unshipped items were restocked then, so they are not offered for restock again. */
  cancelled?: boolean;
  orderId: string; orderNumber: number; currency: string; email: string; customerName?: string; refundableMinor: number; lines: RefundFormLine[];
  locations: { id: string; name: string }[];
}) {
  const router = useRouter();
  const cards = useMemo(() => refundCards(lines), [lines]);
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [restock, setRestock] = useState<Record<CardStatus, boolean>>({ unfulfilled: !cancelled, fulfilled: true });
  const [restockLocationId, setRestockLocationId] = useState("");
  const [refundShipping, setRefundShipping] = useState(false);
  const [shippingInput, setShippingInput] = useState<string | undefined>();
  const [reason, setReason] = useState("");
  const [notify, setNotify] = useState(true);
  const [suggested, setSuggested] = useState<Suggested["suggestedRefund"] | null>(null);
  const [tenders, setTenders] = useState<Tender[]>([{ id: "manual", gateway: "", input: "", maxMinor: refundableMinor }]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [confirming, setConfirming] = useState(false);
  const [delivery, setDelivery] = useState<Delivery | null>(null);
  const [quoteRetry, setQuoteRetry] = useState(0);
  const quoteNonceRef = useRef(0);
  const confirmTriggerRef = useRef<HTMLButtonElement | null>(null);
  const keyPrefix = `ui-refund-${orderId}`;
  // A held refund for more than is left can no longer be made as sent, so the person may start over.
  const tooLarge = (held: Held) => {
    try { return ((JSON.parse(held.fingerprint) as { transactions?: { amountMinor: number }[] }).transactions ?? []).reduce((s, t) => s + t.amountMinor, 0) > refundableMinor; } catch { return false; }
  };
  const { feedback, setFeedback, startOver, busy, run, refuse, unsettled } = useGovernedAction([{ keyPrefix, subject: "the refund", outcomeShown: tooLarge }]);
  const money = useCallback((minor: string | number) => formatMoney(minor, currency), [currency]);

  const picks = cards.flatMap((c) => c.lines.map((l) => ({ lineId: l.id, quantity: quantities[l.id] ?? 0, status: c.status, restock: restock[c.status] && !restockLock(c.status, cancelled) })));
  const picked = picks.filter((p) => p.quantity > 0);
  const shippingError = refundShipping ? moneyProblem(shippingInput ?? "", currency) : null;
  const shippingMinor = refundShipping ? minorUnits((shippingInput ?? "").trim(), currency) ?? 0 : 0;
  const key = JSON.stringify([picked.map((p) => [p.lineId, p.quantity]), refundShipping ? shippingMinor : null]);
  const [quote, setQuote] = useState<RefundQuoteState>(() => ({ status: "loading", key, nonce: 0 }));

  // Ask the engine what the picked items and shipping come to, and how that splits across the order's payments.
  // A monotonic nonce plus the serialized selection key ensures stale or out-of-order quotes never enable Confirm.
  useEffect(() => {
    let live = true;
    const nonce = quoteNonceRef.current + 1;
    quoteNonceRef.current = nonce;
    setQuote({ status: "loading", key, nonce });
    setConfirming(false);
    if (shippingError) {
      setQuote({ status: "error", key, nonce, message: shippingError });
      return;
    }
    const [items, shipping] = JSON.parse(key) as [[string, number][], number | null];
    callAdminApi<Suggested>(`/orders/${orderId}/refunds/suggest`, {
      method: "POST",
      body: { refundLineItems: items.map(([lineItemId, quantity]) => ({ lineItemId, quantity, restockType: "NO_RESTOCK" })), ...(shipping !== null ? { shipping: { amountMinor: shipping } } : {}) },
    }).then((res) => {
      if (!live || nonce !== quoteNonceRef.current) return;
      const nextState = applyQuoteResponse(
        { status: "loading", key, nonce },
        {
          activeNonce: quoteNonceRef.current,
          responseNonce: nonce,
          key,
          ok: Boolean(res.ok && res.data?.suggestedRefund?.shipping && Array.isArray(res.data.suggestedRefund.suggestedTransactions)),
          error: res.error,
        },
      );
      setQuote(nextState);
      if (nextState.status === "error") {
        setFeedback({ kind: "error", message: nextState.message });
        return;
      }
      const s = res.data!.suggestedRefund;
      setFeedback(null);
      setSuggested(s);
      if (shipping === null) setShippingInput(current => current ?? minorToInput(s.shipping.maximumRefundableMinor, currency));
      const next = s.suggestedTransactions.length
        ? s.suggestedTransactions.map((t, i) => ({
            id: JSON.stringify([t.gateway, t.parentTransactionId ?? i]),
            gateway: t.gateway,
            input: minorToInput(t.amountMinor, currency),
            maxMinor: Number(t.maximumRefundableMinor),
          }))
        : [{ id: "manual", gateway: "", input: minorToInput(0, currency), maxMinor: refundableMinor }];
      setTenders(next);
      // Only a single destination can inherit an unsplit draft.
      const single = next.length === 1 ? next[0] : undefined;
      if (single && single.gateway) setDrafts(current => {
        if (current.manual === undefined || current[single.id] !== undefined) return current;
        const { manual, ...rest } = current;
        return { ...rest, [single.id]: manual };
      });
    }).catch(() => {
      if (!live || nonce !== quoteNonceRef.current) return;
      setQuote({ status: "error", key, nonce, message: "Could not load the refund quote." });
    });
    return () => { live = false; };
    // refundableMinor is read for the fallback tender only:
    // the re-read after an unknown outcome must not reset the amounts, so the same refund can be sent again under its key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, orderId, currency, quoteRetry, shippingError]);

  const quoteFresh = isQuoteFresh(quote, key);
  const recalculating = quote.status === "loading" || quote.key !== key;
  const quoteFailed = quote.status === "error" && quote.key === key;
  const inputs = tenders.map(t => refundAmountInput(t.input, drafts[t.id], quoteFresh));
  const tenderError = quoteFresh ? inputs.map(input => moneyProblem(input, currency)).find(Boolean) : null;
  const amounts = !quoteFresh || tenderError ? [] : tenders.map((t, i) => ({ gateway: t.gateway, amountMinor: minorUnits(inputs[i]!.trim(), currency)! }));
  const totalMinor = amounts.reduce((s, t) => s + (Number.isSafeInteger(t.amountMinor) ? t.amountMinor : 0), 0);
  const over = tenders.some((t, i) => (amounts[i]?.amountMinor ?? 0) > t.maxMinor);
  const excess = excessRefundNotice(totalMinor, quoteFresh && suggested ? Number(suggested.amountMinor) : null, money, picked.length > 0 || refundShipping);
  const short = quoteFresh && suggested !== null && Number(suggested.amountMinor) > 0 && totalMinor < Number(suggested.amountMinor);
  const itemCount = picked.reduce((s, p) => s + p.quantity, 0);
  const canRefund = !shippingError && !tenderError && canConfirmRefund({ busy, totalMinor, over, unsettled, quote, currentKey: key });

  async function submit() {
    if (!canRefund) {
      setConfirming(false);
      return;
    }
    let body;
    try { body = refundBody({ picks, restockLocationId, shippingMinor, reason, notify, transactions: amounts }); } catch (e) {
      setConfirming(false);
      return refuse((e as Error).message);
    }
    const result = await run({
      keyPrefix, fingerprint: JSON.stringify(body), subject: "the refund", noun: "order", ok: null,
      call: (key) => callAdminApi(`/orders/${orderId}/refunds`, { method: "POST", body, idempotencyKey: key }),
    });
    setConfirming(false);
    if (!result) return;
    // A refund that funded a replacement gift card answers with its code once (201, or 409 when another leg failed): show it before anything else.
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

  return (
    <div className="accent-fg [&_input]:bg-[var(--ds-card)]">
      <FramePage title={`Refund order ${orderNumber}`} back={{ label: "Orders", href: "/orders" }} />
      <TitleSlot><a className={button} href={`/orders/${orderId}`}>Cancel</a></TitleSlot>
      <GovernedFeedback feedback={feedback} onStartOver={startOver} />
      {Number(editBalance) > 0 && <p role="status" className="banner banner-warn">Refund due from edit · {money(editBalance)}. Check pending refunds and review the amount for each payment before confirming.</p>}
      {itemsFenced && <p role="status" data-testid="items-fenced" className="mt-2 rounded-[var(--radius-md)] border border-line bg-surface p-3 text-sm text-fg">{itemsFenced}</p>}
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(20rem,33%)]">
        <div className="space-y-4 min-w-0">
          {cards.map((card) => (
            <Card flush key={card.status} title={CARD_TITLE[card.status]}>
              <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
                <table className="w-full border-collapse [&_tr>:first-child]:pl-4 [&_tr>:last-child]:pr-4 text-left text-sm">
                  <thead>
                    <tr className="text-xs text-dim [&_th]:font-normal">
                      <th className="min-w-40 py-2 pr-4">Product</th><th className="py-2 pr-4 text-right">Price</th><th className="py-2 pr-4 text-right">Quantity</th><th className="py-2 text-right">Total</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {card.lines.map((l) => {
                      const q = quantities[l.id] ?? 0;
                      return (
                        <tr key={l.id}>
                          <td className="py-2.5 pr-4">
                            <div className="flex items-center gap-2">
                              {l.imageUrl && <ProductThumb url={mediaPreviewUrl(l.imageUrl)} alt={l.productTitle} size={36} />}
                              <div>
                                <p className="font-medium text-fg">{l.productTitle}</p>
                                {l.variantTitle && l.variantTitle !== "Default Title" && <p className="text-[13px] text-muted">{l.variantTitle}</p>}
                                {l.sku && <p className="font-mono text-[13px] text-muted">{l.sku}</p>}
                                <p className="text-[13px] text-muted">{l.quantity} ordered</p>
                              </div>
                            </div>
                          </td>
                          <td className="whitespace-nowrap py-2.5 pr-4 text-right tabular-nums">{money(l.unitPriceMinor)}</td>
                          <td className="py-2.5 pr-4 text-right whitespace-nowrap">
                            <input
                              type="number" min={0} max={l.max} value={q} aria-label={`Quantity of ${l.productTitle} to refund`} className={`${field} w-16 text-right`}
                              onChange={(e) => { const n = Math.trunc(Number(e.target.value)); setQuantities({ ...quantities, [l.id]: Number.isFinite(n) ? Math.min(l.max, Math.max(0, n)) : 0 }); }}
                            />
                            <span className="ml-1 text-[13px] text-muted">/ {l.max}</span>
                          </td>
                          <td className="whitespace-nowrap py-2.5 text-right tabular-nums">{money(Number(l.unitPriceMinor) * q)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <label className="mx-4 my-3 flex items-center gap-2 text-sm text-fg">
                <SharedCheckbox
                  checked={restock[card.status] && !restockLock(card.status, cancelled)} disabled={restockLock(card.status, cancelled) !== null}
                  aria-describedby={restockLock(card.status, cancelled) ? `restock-locked-${card.status}` : undefined}
                  onCheckedChange={selectedValue => setRestock({ ...restock, [card.status]: selectedValue === true })}
                />
                Restock items
              </label>
              {restockLock(card.status, cancelled) && <p id={`restock-locked-${card.status}`} className="mx-4 mb-3 text-[13px] text-muted">{restockLock(card.status, cancelled)}</p>}
              {card.status === "unfulfilled" && restock.unfulfilled && !cancelled && (
                <p className="mx-4 mb-3 text-[13px] text-muted">Stock is released at the locations that reserved these items.</p>
              )}
              {card.status === "fulfilled" && restock.fulfilled && locations.length > 0 && (
                <label className="mx-4 mb-3 block text-[13px] text-muted">Restock location
                  <SelectField aria-label="Restock location" value={restockLocationId || "default"}
                    onValueChange={value => setRestockLocationId(value === "default" ? "" : value)}
                    options={[{ value: "default", label: "Default location" }, ...locations.map(({ id, name }) => ({ value: id, label: name }))]} />

                </label>
              )}
            </Card>
          ))}

          <Card title="Refund shipping">
            <label className="flex items-center gap-2 text-sm text-fg">
              <SharedCheckbox checked={refundShipping} onCheckedChange={selectedValue => setRefundShipping(selectedValue === true)} />
              Shipping · {!quoteFresh ? "Not known" : `${money(suggested!.shipping.maximumRefundableMinor)} left to refund`}
            </label>
            {refundShipping && (
              <label className="mt-2 block text-[13px] text-muted">Amount
                <MoneyInput currency={currency} className={`${field} mt-1 block w-32`} value={shippingInput ?? ""} placeholder="Not known yet" onChange={(e) => setShippingInput(e.target.value)} />
              </label>
            )}
          </Card>

          <Card title="Reason for refund">
            <input aria-label="Reason for refund" className={`${field} w-full`} value={reason} onChange={(e) => setReason(e.target.value)} />
            <p className="mt-1 text-[13px] text-muted">Only you and other staff can see this reason.</p>
          </Card>
        </div>

        <div className="space-y-4">
          <Card title="Summary">
            <div className="space-y-3 text-sm">
              {itemCount === 0 && shippingMinor === 0 ? <p className="text-muted">No items selected.</p> : (
                <dl className="space-y-2 text-[13px]">
                  <div className="flex justify-between"><dt className="text-muted">Items, {itemCount}</dt><dd className="tabular-nums">{!quoteFresh ? "—" : money(suggested?.subtotalMinor ?? "0")}</dd></div>
                  <div className="flex justify-between"><dt className="text-muted">Tax</dt><dd className="tabular-nums">{!quoteFresh ? "—" : money(suggested?.totalTaxMinor ?? "0")}</dd></div>
                  <div className="flex justify-between"><dt className="text-muted">Shipping</dt><dd className="tabular-nums">{!quoteFresh ? "—" : money(suggested?.shipping.amountMinor ?? "0")}</dd></div>
                  <div className="flex justify-between border-t border-line pt-2 text-sm font-medium text-fg [&_dd]:font-normal"><dt>Refund total</dt><dd className="tabular-nums">{!quoteFresh ? "—" : money(suggested?.amountMinor ?? "0")}</dd></div>
                </dl>
              )}
            </div>
          </Card>
          <Card title="Refund to">
            <div className="space-y-3 text-sm">
              <label className="block text-[13px] font-medium text-fg">Refund method
                <SelectField aria-label="Refund method" value="original" disabled className="disabled:opacity-100" aria-describedby="refund-method-note"
                  options={[{ value: "original", label: "Original payment" }]} />

              </label>
              <div className="space-y-2">
                <p className="sr-only">Refund amount ({currency})</p>
                {tenders.map((t, i) => (
                  <label key={t.id} className="block text-[13px] font-medium text-fg">{t.gateway ? gatewayLabel(t.gateway) : "Refund amount"}
                    <MoneyInput currency={currency}
                      className={`${field} mt-1.5 block w-full font-normal`} value={inputs[i] ?? ""}
                      placeholder={quoteFresh ? undefined : "Not known yet"}
                      onChange={e => setDrafts({ ...drafts, [t.id]: e.target.value })}
                    />
                    <span className="mt-0.5 block font-normal text-muted">{quoteFresh ? `${money(t.maxMinor)} available for refund` : "Available for refund · Not known"}</span>
                  </label>
                ))}
              </div>
              {recalculating && (
                <p role="status" data-testid="refund-recalculating" className="rounded-[var(--radius-md)] border border-line bg-bg px-2.5 py-1.5 text-[13px] text-muted">
                  Recalculating refund quote for the current selection…
                </p>
              )}
              <p id="refund-method-note" className="text-[13px] text-muted">Store credit is not offered. Money goes back to the original payment methods.</p>
              {shippingError && <p role="alert" className="text-danger">Shipping. {shippingError}</p>}
              {tenderError && <p role="alert" className="text-danger">Refund amount. {tenderError}</p>}
              {excess && <p role="status" className="text-xs text-warning">{excess}</p>}
              {short && <p role="status" className="text-xs text-warning">You are refunding less than the full value of the selected items.</p>}
              {over && <p role="alert" className="text-xs text-danger">An amount is more than is available for refund.</p>}
              <label className="flex items-center gap-2 text-[13px] text-fg wrap-anywhere"><SharedCheckbox checked={notify} onCheckedChange={selectedValue => setNotify(selectedValue === true)} /> Send a notification to {email}</label>
              {!quoteFailed && !recalculating && totalMinor === 0 && <p id="refund-missing" className="text-[13px] text-muted">
                {itemsFenced ? "Enter a refund amount greater than zero." : "Choose a quantity or enter a refund amount greater than zero."}
              </p>}
              <button
                aria-describedby={!quoteFailed && !recalculating && totalMinor === 0 ? "refund-missing" : undefined}
                ref={confirmTriggerRef}
                type="button"
                className={quoteFailed ? `${button} flex opacity-50` : `${confirming || delivery ? button : primary} w-full`}
                disabled={!canRefund}
                data-archway-action="cm.payment.refund"
                onClick={() => setConfirming(true)}
              >
                {recalculating ? "Recalculating…" : quoteFailed ? "Refund" : `Refund ${money(totalMinor)}`}
              </button>
              {!shippingError && quoteFailed && (
                <div role="alert" data-testid="refund-quote-error" className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface-subtle p-3 text-xs">
                  <TriangleAlert size={14} aria-hidden />
                  <strong className="mr-auto text-sm font-medium">Quote could not load</strong>
                  <button type="button" className={button} onClick={() => setQuoteRetry((n) => n + 1)}>
                    Try again
                  </button>
                </div>
              )}
            </div>
          </Card>
        </div>
      </div>

      <Dialog open={confirming && quoteFresh} onOpenChange={setConfirming}>
        <DialogContent onCloseAutoFocus={event => {
          event.preventDefault();
          confirmTriggerRef.current?.focus();
        }}>
          <DialogTitle>Confirm refund</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            {excess && <span className="block text-warning">{excess}</span>}
            Review the payment and email choice before sending the refund.
          </DialogDescription>
          <dl className="mt-3 text-sm px-4 [&_dt]:text-[13px] [&_dt]:text-muted">
            <div className="flex justify-between gap-3 py-2"><dt>Order</dt><dd className="wrap-anywhere">{orderNumber}{customerName && ` · ${customerName}`}</dd></div>
            {amounts.map(({ gateway, amountMinor }, i) => amountMinor > 0 && (
              <div className="flex justify-between gap-3 py-2" key={i}>
                <dt>{gateway ? gatewayLabel(gateway) : "Original payment"}</dt><dd>{money(amountMinor)}</dd>
              </div>
            ))}
            <div className="flex justify-between gap-3 py-2"><dt>Notify</dt><dd className="wrap-anywhere">{notify && email ? email : "No customer email selected"}</dd></div>
            {amounts.filter(t => t.amountMinor > 0).length > 1 && <div className="flex justify-between gap-3 py-2 font-medium"><dt>Refund total</dt><dd>{money(totalMinor)}</dd></div>}
          </dl>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setConfirming(false)} disabled={busy}>Cancel</Button>
            <Button variant="danger" onClick={submit} disabled={!canRefund}>{busy ? "Refunding…" : `Refund ${money(totalMinor)}`}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {delivery && <ReplacementCardDialog card={delivery.card} onDone={dismiss} />}
    </div>
  );
}
