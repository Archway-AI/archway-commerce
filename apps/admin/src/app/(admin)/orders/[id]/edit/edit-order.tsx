"use client";

// Edit quantities and discounts or add products and custom items. The summary shows the amount to collect or refund.
// Each edit fetches updated totals from the pricing engine before staff commit the changes.
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Pencil, Percent, Trash2, Truck } from "lucide-react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../../components/governed-notice.tsx";
import { useGovernedAction } from "../../../../../components/use-governed-action.ts";
import { Card } from "../../../../../components/ui.tsx";
import { ConfirmDialog } from "../../../../../components/ui/dialog.tsx";
import type { CalculatedOrder } from "../../../../../lib/engine-types.ts";
import { formatMoney, minorToInput } from "../../../../../lib/format.ts";
import { discardConfirmCopy, discardOrderEdit, draftStatusCopy, openOrResumeOrderEdit, type OrderEditDraftState } from "../../../../../lib/order-edit-session.ts";
import { NativeSelect } from "../../../../../components/ui/native-select.tsx";
import { FramePage } from "../../../../../components/frame-page.tsx";

type Calculated = { calculatedOrder: CalculatedOrder; addedLineId?: string };
type Variant = { id: string; title: string; sku: string | null; priceMinor: string; currency: string };
type Product = { id: string; title: string; variants: Variant[] };

const field = "rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2 py-1.5 text-sm text-fg";
const button = "rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-sm font-medium text-fg hover:bg-hover disabled:opacity-50";
const primary = "rounded-[var(--radius-sm)] bg-fg px-4 min-h-8 py-1 text-sm font-medium text-bg disabled:opacity-50";

export function EditOrder({ orderId, orderNumber, currency, email, cancelled }: { orderId: string; orderNumber: number; currency: string; email: string; cancelled: boolean }) {
  const router = useRouter();
  const [calc, setCalc] = useState<CalculatedOrder | null>(null);
  const [draftStatus, setDraftStatus] = useState<OrderEditDraftState["status"]>("checking");
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [products, setProducts] = useState<Product[]>([]);
  const [custom, setCustom] = useState({ open: false, title: "", price: "", quantity: "1" });
  const [discountFor, setDiscountFor] = useState<{ lineId: string; kind: "percent" | "fixed"; value: string; description: string } | null>(null);
  const [newShipping, setNewShipping] = useState({ open: false, title: "", price: "" });
  const [editShipping, setEditShipping] = useState<{ id: string; title: string; price: string } | null>(null);
  const [notify, setNotify] = useState(false);
  const [note, setNote] = useState("");
  const [collect, setCollect] = useState<"payment_link" | "later">("payment_link");
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const started = useRef(false);
  // The commit is the one write here that makes the edit real, so it goes through the one outcome model: a lost answer is told as unknown, and the next
  // press sends the same request. Its key is held per edit session (an edit session is committed once), so a closed page does not lose it.
  const commit = useGovernedAction(calc ? [{ keyPrefix: `ui-commit-${calc.id}`, subject: "the order update" }] : []);

  const money = useCallback((minor: string | number) => formatMoney(minor, currency), [currency]);

  /** One call to the edit; a refusal or a wait for approval is shown, a calculated order replaces what is on screen. */
  const call = useCallback(async (path: string, method: string, body?: unknown): Promise<Calculated | null> => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await callAdminApi<Calculated>(path, { method, ...(body === undefined ? {} : { body }), idempotencyKey: `ui-edit-${orderId}-${Date.now()}-${Math.random()}` });
      if (res.pending) { setFeedback({ kind: "pending", ...res.pending }); return null; }
      if (!res.ok || !res.data) { setFeedback({ kind: "error", message: res.error ?? "That change did not work." }); return null; }
      if (res.data.calculatedOrder) setCalc(res.data.calculatedOrder);
      return res.data;
    } finally {
      setBusy(false);
    }
  }, [orderId]);

  // Open the edit, or pick up the one that was left open, and surface which state staff are in.
  useEffect(() => {
    if (started.current || cancelled) return;
    started.current = true;
    (async () => {
      setBusy(true);
      try {
        const res = await openOrResumeOrderEdit(callAdminApi, orderId);
        setDraftStatus(res.status);
        if (res.status === "started" || res.status === "resumed") {
          setCalc(res.session);
        } else if (res.status === "pending") {
          setFeedback({ kind: "pending", requestId: res.requestId, reason: res.reason });
        } else if (res.status === "error") {
          setFeedback({ kind: "error", message: res.message });
        }
      } finally {
        setBusy(false);
      }
    })();
  }, [orderId, cancelled]);

  useEffect(() => {
    callAdminApi<{ products: Product[] }>("/products?limit=100").then((r) => setProducts(r.data?.products ?? []));
  }, []);

  if (cancelled) return <div role="alert" className="banner banner-err">Order #{orderNumber} is cancelled and cannot be edited.</div>;
  const sessionPath = calc ? `/edit-sessions/${calc.id}` : "";
  const matches = query.trim() ? products.flatMap((p) => p.variants.map((v) => ({ p, v }))).filter(({ p, v }) => `${p.title} ${v.title} ${v.sku ?? ""}`.toLowerCase().includes(query.trim().toLowerCase())).slice(0, 8) : [];

  async function discard() {
    if (!calc) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await discardOrderEdit(callAdminApi, calc.id);
      if (res.kind === "pending") {
        setFeedback({ kind: "pending", requestId: res.requestId, reason: res.reason });
        return;
      }
      if (res.kind === "error") {
        setFeedback({ kind: "error", message: res.message });
        return;
      }
      router.push(`/orders/${orderId}`);
      router.refresh();
    } finally {
      setBusy(false);
      setConfirmingDiscard(false);
    }
  }
  async function update() {
    if (!calc) return;
    setFeedback(null);
    const body = { notifyCustomer: notify, staffNote: note.trim() || null, collectBalance: collect, by: "staff" };
    const result = await commit.run({
      keyPrefix: `ui-commit-${calc.id}`, fingerprint: JSON.stringify(body), subject: "the order update", noun: "order",
      call: (key) => callAdminApi<{ paymentUrl?: string | null; paymentLinkError?: string }>(`${sessionPath}/commit`, { method: "POST", body, idempotencyKey: key }),
      ok: null,
    });
    if (result?.outcome.kind !== "done") return;
    router.push(`/orders/${orderId}`);
    router.refresh();
  }

  const balance = calc?.balance;
  const taxPending = calc?.tax?.status === "pending";
  const taxChanged = calc !== null && calc.totals.taxDifferenceMinor !== undefined && calc.totals.taxDifferenceMinor !== "0";
  const shippingChanged = calc !== null && calc.totals.shippingDifferenceMinor !== undefined && calc.totals.shippingDifferenceMinor !== "0";
  const shippingStaged = calc ? (calc.shippingLines ?? []).some((s) => s.stagedStatus !== "existing") : false;
  const changed = calc ? (calc.lines.some((l) => l.quantity !== l.fromQuantity || l.kind !== "existing" || l.discount) || shippingStaged) && calc.totals.differenceMinor !== undefined : false;

  const draftCopy = draftStatusCopy(draftStatus);

  return (
    <div>
      <FramePage title="Edit order" back={{ label: `Order #${orderNumber}`, href: `/orders/${orderId}` }} />
      {draftCopy && (
        <div
          role="status"
          data-testid="edit-draft-status"
          data-draft-state={draftStatus}
          className={`mb-3 rounded-[var(--radius-md)] border px-3 py-2 text-xs ${
            draftStatus === "resumed"
              ? "border-warning/40 bg-warning/10 text-fg"
              : "border-line bg-surface text-fg"
          }`}
        >
          <p className="font-medium">{draftCopy.heading}</p>
          <p className="mt-0.5 text-muted">{draftCopy.detail}</p>
        </div>
      )}
      <GovernedFeedback feedback={feedback ?? commit.feedback} onStartOver={feedback ? null : commit.startOver} />
      <div className="mt-4 grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <Card title="Edit">
            <div className="relative mb-4 flex flex-wrap gap-2">
              <input
                aria-label="Add a product" placeholder="Search products to add" value={query} onChange={(e) => setQuery(e.target.value)}
                className={`${field} min-w-0 flex-1`}
              />
              <button type="button" className={button} onClick={() => setCustom({ ...custom, open: !custom.open })}>Add custom item</button>
              {matches.length > 0 && (
                <ul className="absolute left-0 right-0 top-full z-10 mt-1 max-h-64 overflow-auto rounded-[var(--radius-md)] border border-line bg-surface shadow">
                  {matches.map(({ p, v }) => (
                    <li key={v.id}>
                      <button
                        type="button" className="flex w-full items-center justify-between px-3 min-h-8 py-1 text-left text-sm hover:bg-hover"
                        onClick={async () => { await call(`${sessionPath}/variants`, "POST", { variantId: v.id, quantity: 1, allowDuplicates: false }); setQuery(""); }}
                      >
                        <span>{p.title}{v.title !== "Default Title" ? ` / ${v.title}` : ""}{v.sku ? <span className="ml-2 text-xs text-muted">{v.sku}</span> : null}</span>
                        <span className="tabular-nums text-xs">{money(v.priceMinor)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {custom.open && (
              <form
                className="mb-4 flex flex-wrap items-end gap-2 rounded-[var(--radius-md)] border border-line bg-bg p-3"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const done = await call(`${sessionPath}/custom-items`, "POST", { title: custom.title, price: { amount: custom.price, currencyCode: currency }, quantity: Number(custom.quantity), requiresShipping: false });
                  if (done) setCustom({ open: false, title: "", price: "", quantity: "1" });
                }}
              >
                <label className="text-xs text-muted">Item name<input required className={`${field} mt-1 block`} value={custom.title} onChange={(e) => setCustom({ ...custom, title: e.target.value })} /></label>
                <label className="text-xs text-muted">Price<input required inputMode="decimal" className={`${field} mt-1 block w-28`} value={custom.price} onChange={(e) => setCustom({ ...custom, price: e.target.value })} /></label>
                <label className="text-xs text-muted">Quantity<input required type="number" min={1} className={`${field} mt-1 block w-20`} value={custom.quantity} onChange={(e) => setCustom({ ...custom, quantity: e.target.value })} /></label>
                <button className={primary} disabled={busy}>Add item</button>
              </form>
            )}

            <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
              <table className="w-full border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-line text-xs text-muted">
                    <th className="min-w-40 pb-2 pr-4">Product</th><th className="pb-2 pr-4 text-right">Quantity</th><th className="pb-2 pr-4 text-right">Total</th><th className="pb-2"><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {(calc?.lines ?? []).filter((l) => l.quantity > 0 || l.fromQuantity > 0).map((l) => (
                    <tr key={l.id} className={l.quantity === 0 ? "opacity-50" : ""}>
                      <td className="py-2.5 pr-4">
                        <p className="font-medium text-fg">{l.title}{l.kind === "custom" ? <span className="ml-2 text-xs text-muted">Custom item</span> : null}</p>
                        {l.variantTitle && l.variantTitle !== "Default Title" && <p className="text-xs text-muted">{l.variantTitle}</p>}
                        {l.sku && <p className="font-mono text-xs text-muted">{l.sku}</p>}
                        <p className="text-xs text-muted">{money(l.unitPriceMinor)} each</p>
                        {l.discount && (
                          <p className="mt-1 text-xs text-success">
                            {l.discount.description}: {l.discount.kind === "percent" ? `${l.discount.percentValue}% off` : `${money(l.discount.amountMinor ?? "0")} off`}
                            <button type="button" className="ml-2 underline" onClick={() => call(`${sessionPath}/discounts/${l.discount!.id}`, "DELETE")}>Remove</button>
                          </p>
                        )}
                      </td>
                      <td className="py-2.5 pr-4 text-right">
                        <input
                          type="number" min={0} aria-label={`Quantity of ${l.title}`} defaultValue={l.quantity} key={`${l.id}-${l.quantity}`} disabled={busy}
                          className={`${field} w-20 text-right`}
                          onBlur={(e) => { const q = Number(e.target.value); if (Number.isInteger(q) && q >= 0 && q !== l.quantity) void call(`${sessionPath}/line-items/${l.id}/quantity`, "PUT", { quantity: q, restock: true }); }}
                        />
                      </td>
                      <td className="whitespace-nowrap py-2.5 pr-4 text-right tabular-nums">
                        {l.fromQuantity > 0 && l.totalMinor !== undefined && l.quantity !== l.fromQuantity ? <s className="mr-2 text-xs text-muted">{money(Number(l.unitPriceMinor) * l.fromQuantity)}</s> : null}
                        {money(l.totalMinor)}
                      </td>
                      <td className="py-2.5 text-right whitespace-nowrap">
                        {!l.discount && l.quantity > 0 && <button type="button" aria-label={`Add a discount to ${l.title}`} className="mr-1 rounded p-1 hover:bg-hover" onClick={() => setDiscountFor({ lineId: l.id, kind: "percent", value: "", description: "Discount" })}><Percent className="size-4" /></button>}
                        {l.quantity > 0 && <button type="button" aria-label={`Remove ${l.title}`} className="rounded p-1 hover:bg-hover" onClick={() => call(`${sessionPath}/line-items/${l.id}/quantity`, "PUT", { quantity: 0, restock: true })}><Trash2 className="size-4" /></button>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {discountFor && (
              <form
                className="mt-4 flex flex-wrap items-end gap-2 rounded-[var(--radius-md)] border border-line bg-bg p-3"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const value = discountFor.kind === "percent" ? { percentValue: Number(discountFor.value) } : { fixedValue: { amount: discountFor.value, currencyCode: currency } };
                  const done = await call(`${sessionPath}/line-items/${discountFor.lineId}/discounts`, "POST", { discount: { description: discountFor.description, ...value } });
                  if (done) setDiscountFor(null);
                }}
              >
                <label className="text-xs text-muted">Reason<input required className={`${field} mt-1 block`} value={discountFor.description} onChange={(e) => setDiscountFor({ ...discountFor, description: e.target.value })} /></label>
                <label className="text-xs text-muted">Type
                  <NativeSelect className={`${field} mt-1 block`} value={discountFor.kind} onChange={(e) => setDiscountFor({ ...discountFor, kind: e.target.value as "percent" | "fixed" })}>
                    <option value="percent">Percentage</option><option value="fixed">Amount</option>
                  </NativeSelect>
                </label>
                <label className="text-xs text-muted">Value<input required inputMode="decimal" className={`${field} mt-1 block w-24`} value={discountFor.value} onChange={(e) => setDiscountFor({ ...discountFor, value: e.target.value })} /></label>
                <button className={primary} disabled={busy}>Apply discount</button>
                <button type="button" className={button} onClick={() => setDiscountFor(null)}>Cancel</button>
              </form>
            )}
          </Card>

          <Card
            title="Shipping fees"
            actions={
              <button
                type="button"
                className={button}
                disabled={busy || !calc}
                onClick={() => setNewShipping((prev) => ({ ...prev, open: !prev.open }))}
              >
                Add shipping fee
              </button>
            }
          >
            {newShipping.open && (
              <form
                className="mb-4 flex flex-wrap items-end gap-2 rounded-[var(--radius-md)] border border-line bg-bg p-3"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const done = await call(`${sessionPath}/shipping-lines`, "POST", {
                    title: newShipping.title.trim(),
                    price: { amount: newShipping.price.trim(), currencyCode: currency },
                  });
                  if (done) setNewShipping({ open: false, title: "", price: "" });
                }}
              >
                <label className="text-xs text-muted">
                  Shipping name
                  <input required className={`${field} mt-1 block`} placeholder="Express shipping" value={newShipping.title} onChange={(e) => setNewShipping({ ...newShipping, title: e.target.value })} />
                </label>
                <label className="text-xs text-muted">
                  Price
                  <input required inputMode="decimal" className={`${field} mt-1 block w-28`} placeholder="10.00" value={newShipping.price} onChange={(e) => setNewShipping({ ...newShipping, price: e.target.value })} />
                </label>
                <button className={primary} disabled={busy}>Add fee</button>
                <button type="button" className={button} onClick={() => setNewShipping({ open: false, title: "", price: "" })}>Cancel</button>
              </form>
            )}

            {(calc?.shippingLines ?? []).length === 0 ? (
              <p className="text-sm text-muted">No shipping fees on this order.</p>
            ) : (
              <ul className="divide-y divide-line text-sm">
                {(calc?.shippingLines ?? []).map((s) => (
                  <li key={s.id} className={`flex items-center justify-between gap-3 py-2.5 ${s.stagedStatus === "removed" ? "opacity-50" : ""}`}>
                    <div className="flex items-center gap-2 min-w-0">
                      <Truck className="size-4 shrink-0 text-muted" />
                      <div className="min-w-0">
                        <p className="truncate font-medium text-fg">
                          {s.title}
                          {s.stagedStatus === "added" ? <span className="ml-2 text-xs text-success">Added</span> : null}
                          {s.stagedStatus === "updated" ? <span className="ml-2 text-xs text-warning">Updated</span> : null}
                          {s.stagedStatus === "removed" ? <span className="ml-2 text-xs text-muted">Removed</span> : null}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="tabular-nums">
                        {s.originalPriceMinor !== null && s.originalPriceMinor !== s.priceMinor ? (
                          <s className="mr-2 text-xs text-muted">{money(s.originalPriceMinor)}</s>
                        ) : null}
                        {money(s.priceMinor)}
                      </span>
                      {s.stagedStatus !== "removed" && (
                        <>
                          <button
                            type="button"
                            aria-label={`Edit shipping fee ${s.title}`}
                            className="rounded p-1 hover:bg-hover"
                            disabled={busy}
                            onClick={() => setEditShipping({ id: s.id, title: s.title, price: minorToInput(s.priceMinor, currency) })}
                          >
                            <Pencil className="size-4" />
                          </button>
                          <button
                            type="button"
                            aria-label={`Remove shipping fee ${s.title}`}
                            className="rounded p-1 hover:bg-hover"
                            disabled={busy}
                            onClick={() => void call(`${sessionPath}/shipping-lines/${s.id}`, "DELETE")}
                          >
                            <Trash2 className="size-4" />
                          </button>
                        </>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}

            {editShipping && (
              <form
                className="mt-4 flex flex-wrap items-end gap-2 rounded-[var(--radius-md)] border border-line bg-bg p-3"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const done = await call(`${sessionPath}/shipping-lines/${editShipping.id}`, "PATCH", {
                    title: editShipping.title.trim(),
                    price: { amount: editShipping.price.trim(), currencyCode: currency },
                  });
                  if (done) setEditShipping(null);
                }}
              >
                <label className="text-xs text-muted">
                  Shipping name
                  <input required className={`${field} mt-1 block`} value={editShipping.title} onChange={(e) => setEditShipping({ ...editShipping, title: e.target.value })} />
                </label>
                <label className="text-xs text-muted">
                  Price
                  <input required inputMode="decimal" className={`${field} mt-1 block w-28`} value={editShipping.price} onChange={(e) => setEditShipping({ ...editShipping, price: e.target.value })} />
                </label>
                <button className={primary} disabled={busy}>Save shipping</button>
                <button type="button" className={button} onClick={() => setEditShipping(null)}>Cancel</button>
              </form>
            )}
          </Card>
        </div>

        <div className="space-y-6">
          <Card title="Summary">
            {calc ? (
              <dl className="space-y-1.5 text-sm">
                <div className="flex justify-between"><dt className="text-muted">Subtotal</dt><dd className="tabular-nums">{money(calc.totals.subtotalMinor)}</dd></div>
                {Number(calc.totals.discountMinor) > 0 && <div className="flex justify-between"><dt className="text-muted">Discount</dt><dd className="tabular-nums">-{money(calc.totals.discountMinor)}</dd></div>}
                <div className="flex justify-between"><dt className="text-muted">Shipping</dt><dd className="tabular-nums" data-testid="edit-shipping">{money(calc.totals.shippingMinor)}</dd></div>
                {shippingChanged && <div className="flex justify-between text-xs text-muted"><dt>Shipping was</dt><dd className="tabular-nums">{money(calc.totals.previousShippingMinor ?? "0")}</dd></div>}
                <div className="flex justify-between"><dt className="text-muted">Tax</dt><dd className="tabular-nums" data-testid="edit-tax">{taxPending ? "Not calculated" : money(calc.totals.taxMinor)}</dd></div>
                {taxChanged && <div className="flex justify-between text-xs text-muted"><dt>Tax was</dt><dd className="tabular-nums">{money(calc.totals.previousTaxMinor ?? "0")}</dd></div>}
                <div className="flex justify-between border-t border-line pt-2 font-semibold text-fg"><dt>New total</dt><dd className="tabular-nums">{money(calc.totals.totalMinor)}</dd></div>
                <div className="flex justify-between text-xs text-muted"><dt>Was</dt><dd className="tabular-nums">{money(calc.totals.previousTotalMinor)}</dd></div>
                <div className="flex justify-between text-xs text-muted"><dt>Paid so far</dt><dd className="tabular-nums">{money(calc.totals.paidMinor)}</dd></div>
                <div className="flex justify-between border-t border-line pt-2 text-sm font-medium text-fg">
                  <dt>{balance?.kind === "owed" ? "Amount to collect" : balance?.kind === "refundable" ? "Amount to refund" : "Balance"}</dt>
                  <dd className="tabular-nums">{money(balance?.amountMinor ?? "0")}</dd>
                </div>
                <p className="pt-1 text-xs text-muted">Shipping and tax reflect your staged changes before you update the order.</p>
                {taxPending && (
                  <div role="alert" className="banner banner-warn space-y-2" data-testid="edit-tax-pending">
                    <p>The tax for these changes has not been calculated{calc.tax?.error ? `: ${calc.tax.error}` : "."}</p>
                    <button type="button" className={button} onClick={() => call(`${sessionPath}/recalculate-tax`, "POST", {})} disabled={busy}>Calculate tax again</button>
                  </div>
                )}
              </dl>
            ) : <p className="text-sm text-muted">Opening the edit…</p>}
          </Card>

          <Card title="Update order">
            <div className="space-y-3 text-sm">
              <label className="block text-xs text-muted">Note for staff<textarea className={`${field} mt-1 block w-full`} rows={2} value={note} onChange={(e) => setNote(e.target.value)} /></label>
              {balance?.kind === "owed" && (
                <label className="block text-xs text-muted">Collect the balance
                  <NativeSelect className={`${field} mt-1 block w-full`} value={collect} onChange={(e) => setCollect(e.target.value as "payment_link" | "later")}>
                    <option value="payment_link">Send a payment link</option><option value="later">Collect later</option>
                  </NativeSelect>
                </label>
              )}
              {balance?.kind === "refundable" && <p className="text-xs text-muted">After you update, refund {money(balance.amountMinor)} from the order page.</p>}
              <label className="flex items-center gap-2 text-xs text-fg"><input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} /> Send a notification to {email}</label>
              <div className="flex gap-2">
                <button type="button" className={button} onClick={() => setConfirmingDiscard(true)} disabled={busy || !calc}>Discard</button>
                <button type="button" className={primary} onClick={update} disabled={busy || commit.busy || !calc || !changed || taxPending}>Update order</button>
              </div>
            </div>
          </Card>
        </div>
      </div>
      <ConfirmDialog
        open={confirmingDiscard}
        onOpenChange={setConfirmingDiscard}
        title="Discard edit draft?"
        description={discardConfirmCopy(draftStatus, calc?.by)}
        confirmLabel="Discard draft"
        danger
        busy={busy}
        onConfirm={() => void discard()}
      />
    </div>
  );
}
