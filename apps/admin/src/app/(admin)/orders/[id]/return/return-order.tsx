"use client";

import { ProductThumb } from "../../../../../components/inv-ui/product-thumb.tsx";
import { mediaPreviewUrl } from "../../../../../lib/media-list.ts";

// Record a quantity and reason for each return line and allow optional exchanges.
// The route identifies the order. Request return waits for approval. Create return opens the return immediately.
import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { callAdminApi } from "../../../../../components/governed-notice.tsx";
import { TitleSlot } from "../../../../../components/frame-page.tsx";
import { Button } from "../../../../../components/ui/button.tsx";
import { Checkbox } from "../../../../../components/ui/checkbox.tsx";
import { Input } from "../../../../../components/ui/input.tsx";
import { SimpleSelect } from "../../../../../components/ui/select.tsx";
import type { ReturnPolicyView } from "../../../../../lib/engine-types.ts";
import { formatMoney } from "../../../../../lib/format.ts";
import { RETURN_REASON_OPTIONS, estimateReturn } from "../../../../../lib/returns.ts";
import { Result, useAction } from "../order-panels.tsx";
import { DetailLayout } from "../../../../../components/detail.tsx";

export type ReturnLine = { imageUrl?: string | null; id: string; title: string; variantTitle: string; sku: string | null; unitPriceMinor: string; quantity: number };
export type ExchangeVariant = { id: string; productTitle: string; variantTitle: string; sku: string | null; priceMinor: string; currency: string };

type Selection = { selected: boolean; quantity: number; reason: string; note: string };
type Exchange = { key: number; variantId: string; quantity: number; discount: string };

const card = "rounded-[var(--radius-lg)] border border-line bg-[var(--ds-card)] px-4 py-3 [&>h2]:-mx-4 [&>h2]:mb-3 [&>h2]:border-b [&>h2]:border-line [&>h2]:px-4 [&>h2]:pb-3 [&>h2]:text-sm [&>h2]:font-medium";
const cardTitle = "text-sm font-medium text-fg";
const row = "flex items-baseline justify-between gap-3";
const emptySelection: Selection = { selected: false, quantity: 1, reason: "SIZE_TOO_SMALL", note: "" };

const variantName = (v: ExchangeVariant) => `${v.productTitle}${v.variantTitle !== "Default Title" ? `, ${v.variantTitle}` : ""}`;

export function ReturnOrder({
  orderId,
  orderNumber,
  currency,
  lines,
  variants,
  policy,
}: {
  orderId: string;
  orderNumber: number;
  currency: string;
  lines: ReturnLine[];
  variants: ExchangeVariant[];
  policy: ReturnPolicyView | null;
}) {
  const router = useRouter();
  const { feedback, busy, run } = useAction();
  const [selections, setSelections] = useState<Record<string, Selection>>({});
  const [exchanges, setExchanges] = useState<Exchange[]>([]);
  const [nextKey, setNextKey] = useState(1);
  const [note, setNote] = useState("");

  const money = (minor: string | number | bigint) => formatMoney(minor, currency);
  const eligible = useMemo(() => variants.filter((v) => v.currency === currency), [variants, currency]);
  const variantOptions = eligible.map((v) => ({ value: v.id, label: `${variantName(v)} (${money(v.priceMinor)})` }));
  const reasonOptions = RETURN_REASON_OPTIONS.map((r) => ({ value: r.value, label: r.label }));
  const sel = (id: string) => selections[id] ?? emptySelection;
  const patchSel = (id: string, patch: Partial<Selection>) => setSelections((prev) => ({ ...prev, [id]: { ...sel(id), ...patch } }));
  const patchExchange = (key: number, patch: Partial<Exchange>) => setExchanges((prev) => prev.map((x) => (x.key === key ? { ...x, ...patch } : x)));
  const discountOf = (x: Exchange) => Math.min(100, Math.max(0, Number(x.discount) || 0));

  const est = estimateReturn({
    returns: lines.filter((l) => sel(l.id).selected).map((l) => ({ unitPriceMinor: l.unitPriceMinor, quantity: sel(l.id).quantity })),
    exchanges: exchanges.flatMap((x) => {
      const v = eligible.find((e) => e.id === x.variantId);
      return v ? [{ unitPriceMinor: v.priceMinor, quantity: x.quantity, discountPercent: discountOf(x) }] : [];
    }),
    policy,
  });

  function submit(openNow: boolean) {
    const returnLineItems = lines
      .filter((l) => sel(l.id).selected)
      .map((l) => {
        const s = sel(l.id);
        return { lineItemId: l.id, quantity: s.quantity, returnReason: s.reason, ...(s.note.trim() ? { customerNote: s.note.trim() } : {}) };
      });
    if (returnLineItems.length === 0) return void run(async () => ({ ok: false, status: 400, data: null, pending: null, requestId: null, error: "Choose at least one item to return." }), { ok: "" });
    const exchangeLineItems = exchanges
      .filter((x) => x.variantId && x.quantity > 0)
      .map((x) => ({
        variantId: x.variantId,
        quantity: x.quantity,
        ...(discountOf(x) > 0 ? { appliedDiscount: { value: { percentage: discountOf(x) }, description: "Exchange discount" } } : {}),
      }));
    const made: { id?: string | undefined } = {};
    const kind = exchangeLineItems.length > 0 ? "Exchange" : "Return";
    void (async () => {
      const ok = await run(
        async () => {
          const res = await callAdminApi<{ return?: { id: string } }>(openNow ? `/orders/${orderNumber}/returns/create` : `/orders/${orderNumber}/returns`, {
            method: "POST",
            body: { returnLineItems, ...(exchangeLineItems.length ? { exchangeLineItems } : {}), ...(note.trim() ? { note: note.trim() } : {}) },
          });
          made.id = res.data?.return?.id;
          return res;
        },
        { ok: `${kind} ${openNow ? "created" : "requested"} for order #${orderNumber}.` },
      );
      if (ok) router.push(made.id ? `/returns/${made.id}` : `/orders/${orderId}`);
    })();
  }

  const balanceTitle = est.netMinor > 0n ? "Balance to collect" : est.netMinor < 0n ? "Estimated refund" : "Net difference";
  const exchanging = exchanges.length > 0;

  return (
    <DetailLayout
      main={
        <>
          <section className={card} aria-label="Items to return">
            <h2 className={cardTitle}>Return items</h2>
            <ul className="mt-2 divide-y divide-line">
              {lines.map((line) => {
                const s = sel(line.id);
                return (
                  <li key={line.id} className="space-y-2 py-2.5 text-[13px] first:pt-0 last:pb-0">
                    <div className="flex items-center gap-3">
                      <Checkbox className="rounded-[3px]" aria-label={`Return ${line.title}`} checked={s.selected} onCheckedChange={(v) => patchSel(line.id, { selected: v === true })} />
                      {line.imageUrl && <ProductThumb url={mediaPreviewUrl(line.imageUrl)} alt={line.title} size={36} />}
                      <div className="min-w-0 flex-1">
                        <span className="font-medium text-fg">{line.title}</span>
                        <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[13px] text-muted">
                          {line.variantTitle && line.variantTitle !== "Default Title" && <span className="text-muted">{line.variantTitle}</span>}
                          {line.sku && <span>{line.sku}</span>}
                        </p>
                      </div>
                      <span className="whitespace-nowrap text-sm tabular-nums">{money(line.unitPriceMinor)} <span className="text-[13px] text-muted">× {line.quantity}</span></span>
                    </div>
                    {s.selected && (
                      <div className="grid gap-3 sm:grid-cols-[5rem_minmax(0,1fr)]">
                        <label className="block text-[13px] font-medium text-fg">Quantity
                          <Input
                            className="mt-1"
                            aria-label={`Return quantity for ${line.title}`}
                            type="number"
                            min={1}
                            max={line.quantity}
                            value={s.quantity}
                            onChange={(e) => patchSel(line.id, { quantity: Math.max(1, Math.min(line.quantity, Number(e.target.value) || 1)) })}
                          />
                        </label>
                        <div className="text-[13px] font-medium text-fg">
                          <span className="mb-1 block">Return reason</span>
                          <SimpleSelect ariaLabel={`Return reason for ${line.title}`} value={s.reason} onValueChange={(v) => patchSel(line.id, { reason: v })} options={reasonOptions} />
                        </div>
                        <label className="block text-[13px] font-medium text-fg sm:col-span-2">Customer note
                          <Input className="mt-1" aria-label={`Customer note for ${line.title}`} value={s.note} placeholder="Optional" onChange={(e) => patchSel(line.id, { note: e.target.value })} />
                        </label>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>

          <section className={card} aria-label="Exchange items">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className={cardTitle}>Exchange items</h2>
                {eligible.length > 0 && <p className="mt-0.5 text-[13px] text-muted">Exchange items reserve stock on approval and ship separately.</p>}
              </div>
              {eligible.length > 0 && <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => { setExchanges((prev) => [...prev, { key: nextKey, variantId: eligible[0]?.id ?? "", quantity: 1, discount: "" }]); setNextKey(nextKey + 1); }}
              >
                Add exchange item
              </Button>}
            </div>
            {exchanges.length === 0 ? (
              <p className="mt-2 text-[13px] text-muted" data-testid="exchange-note">
                {eligible.length === 0 ? "Exchanges are unavailable for this order. Creating a return does not issue a refund." : "No exchange items. Creating a return does not issue a refund."}
              </p>
            ) : (
              <ul className="mt-3 space-y-3">
                {exchanges.map((x, i) => (
                  <li key={x.key} className="grid items-end gap-3 text-[13px] font-medium text-fg sm:grid-cols-[1fr_5rem_6rem_auto]">
                    <div>
                      <span className="mb-1 block">Replacement item</span>
                      <SimpleSelect ariaLabel={`Replacement item ${i + 1}`} value={x.variantId} onValueChange={(v) => patchExchange(x.key, { variantId: v })} options={variantOptions} />
                    </div>
                    <label className="block">Quantity
                      <Input className="mt-1" aria-label={`Exchange quantity ${i + 1}`} type="number" min={1} value={x.quantity} onChange={(e) => patchExchange(x.key, { quantity: Math.max(1, Number(e.target.value) || 1) })} />
                    </label>
                    <label className="block">Discount (%)
                      <Input className="mt-1" aria-label={`Exchange discount ${i + 1}`} inputMode="decimal" placeholder="0" value={x.discount} onChange={(e) => patchExchange(x.key, { discount: e.target.value })} />
                    </label>
                    <Button type="button" variant="secondary" onClick={() => setExchanges((prev) => prev.filter((e) => e.key !== x.key))}>Remove</Button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      }
      aside={
        <>
          <section className={card} aria-label="Return summary">
            <h2 className={`${cardTitle} mb-2`}>Summary</h2>
            <dl className="space-y-1.5 text-[13px]">
              <div className={row}><dt className="text-muted">Items to return</dt><dd>{money(est.returnTotalMinor)}</dd></div>
              {est.restockingFeeMinor > 0n && <div className={row}><dt className="text-muted">Restocking fee ({policy?.restockingFeePercent}%)</dt><dd>-{money(est.restockingFeeMinor)}</dd></div>}
              {policy && (
                <div className={row}>
                  <dt className="text-muted">Return shipping</dt>
                  <dd>{policy.freeReturnShipping ? "Free" : est.shippingFeeMinor > 0n ? `-${money(est.shippingFeeMinor)}` : money(policy.effectiveReturnShippingFeeMinor)}</dd>
                </div>
              )}
              {exchanging && <div className={row}><dt className="text-muted">Exchange items</dt><dd>{money(est.exchangeTotalMinor)}</dd></div>}
              <div className={`${row} border-t border-line pt-2 font-semibold`}>
                <dt>{balanceTitle}</dt>
                <dd>{est.netMinor === 0n ? "Even" : money(est.netMinor > 0n ? est.netMinor : -est.netMinor)}</dd>
              </div>
            </dl>
            {!policy && <p role="alert" className="mt-2 text-xs text-danger">Return fees could not be loaded. The estimate may be incomplete.</p>}
            <p className="mt-2 text-[13px] text-muted">An estimate. The final figures are set when the return is made.</p>
          </section>

          <section className={card} aria-label="Return note">
            <h2 className="mb-2 text-sm font-medium">Return note</h2>
            <label><span className="block text-[13px] font-medium">Note</span>
              <Input className="mt-1" placeholder="Internal note for this return" value={note} onChange={(e) => setNote(e.target.value)} />
            </label>
            <TitleSlot>
              <Button type="button" variant="secondary" disabled={busy} onClick={() => submit(false)} data-archway-action="cm.return.request">
                {exchanging ? "Request exchange" : "Request return"}
              </Button>
              <Button type="button" variant="default" disabled={busy} onClick={() => submit(true)} data-archway-action="cm.return.create">
                {busy ? "Working..." : exchanging ? "Create exchange" : "Create return"}
              </Button>
            </TitleSlot>
            <p className="mt-2 text-[13px] text-muted">Request waits for approval. Create opens it now{exchanging ? " and reserves the exchange stock" : ""}.</p>
            <div className="mt-3"><Result feedback={feedback} /></div>
          </section>
        </>
      }
    />
  );
}
