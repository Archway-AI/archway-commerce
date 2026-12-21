"use client";

import { Trash2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Money } from "../../../../components/inv-ui/money.tsx";
import { NoticeBanner } from "../../../../components/inv-ui/notices.tsx";
import { ProductCell } from "../../../../components/inv-ui/product-thumb.tsx";
import { btn, card, input, label } from "../../../../components/inv-ui/styles.ts";
import { useInvWrite } from "../../../../components/inv-ui/use-invwrite.ts";
import { invRead } from "../../../../lib/inv/client.ts";
import { hasRealVariant, plural } from "../../../../lib/inv/format.ts";
import { buildPurchaseOrderBody, draftTotals, PAYMENT_TERMS, PO_CURRENCIES, type DraftLine, type PurchaseOrder } from "../../../../lib/inv/po-types.ts";
import { minorToInput } from "../../../../lib/format.ts";
import type { InventoryItem, ItemsResponse } from "../../../../lib/inv/types.ts";
import { NativeSelect } from "../../../../components/ui/native-select.tsx";

type Place = { id: string; name: string };

/** Create a purchase order, or edit a draft: supplier, destination, terms, products with quantity and unit cost, and the totals. */
export function PurchaseOrderForm({
  locations,
  shopCurrency,
  mode,
  purchaseOrder,
  initialLines = [],
}: {
  locations: Place[];
  shopCurrency: string;
  mode: "create" | "edit";
  purchaseOrder?: PurchaseOrder | undefined;
  initialLines?: DraftLine[];
}) {
  const router = useRouter();
  const { run, busy, notice } = useInvWrite();
  const po = purchaseOrder;
  const [supplierName, setSupplierName] = useState(po?.supplier.name ?? "");
  const [supplierEmail, setSupplierEmail] = useState(po?.supplier.email ?? "");
  const [supplierPhone, setSupplierPhone] = useState(po?.supplier.phone ?? "");
  const [destination, setDestination] = useState(po?.destinationLocationId ?? locations[0]?.id ?? "");
  const [currency, setCurrency] = useState(po?.currencyCode ?? shopCurrency);
  const [reference, setReference] = useState(po?.referenceNumber ?? "");
  const [terms, setTerms] = useState(po?.paymentTerms ?? "");
  const [expected, setExpected] = useState(po?.expectedDate?.slice(0, 10) ?? "");
  const [note, setNote] = useState(po?.note ?? "");
  const [tags, setTags] = useState((po?.tags ?? []).join(", "));
  const [lines, setLines] = useState<DraftLine[]>(initialLines);
  const [problem, setProblem] = useState<string | null>(null);

  const [search, setSearch] = useState("");
  const [found, setFound] = useState<{ term: string; items: InventoryItem[] }>({ term: "", items: [] });
  const term = search.trim();
  const searching = term !== "" && found.term !== term;
  const results = term !== "" && found.term === term ? found.items : [];

  useEffect(() => {
    if (!term) return;
    const timer = setTimeout(async () => {
      const res = await invRead<ItemsResponse>(`/inventory/items?q=${encodeURIComponent(term)}&limit=8&includeUnstocked=true`);
      setFound({ term, items: res?.items ?? [] });
    }, 250);
    return () => clearTimeout(timer);
  }, [term]);

  const currencies = Array.from(new Set([currency, shopCurrency, ...PO_CURRENCIES]));
  const totals = draftTotals(lines, currency);

  function add(item: InventoryItem) {
    setLines((cur) =>
      cur.some((l) => l.inventoryItemId === item.inventoryItemId)
        ? cur
        : [...cur, { inventoryItemId: item.inventoryItemId, productTitle: item.productTitle, variantTitle: item.variantTitle, sku: item.sku, imageUrl: item.imageUrl, quantity: "1", unitCost: "" }],
    );
    setSearch("");
  }

  function patch(id: string, change: Partial<DraftLine>) {
    setLines((cur) => cur.map((l) => (l.inventoryItemId === id ? { ...l, ...change } : l)));
  }

  async function save() {
    setProblem(null);
    const built = buildPurchaseOrderBody({
      supplierName,
      supplierEmail,
      supplierPhone,
      destinationLocationId: destination,
      currencyCode: currency,
      referenceNumber: reference,
      paymentTerms: terms,
      expectedDate: expected,
      note,
      tags: tags.split(",").map((t) => t.trim()).filter(Boolean),
      lines,
    });
    if ("error" in built) return setProblem(built.error);
    if (mode === "create") {
      const res = await run<{ purchaseOrder: PurchaseOrder }>("/purchase-orders", { method: "POST", body: built.body });
      if (res.kind === "ok") router.push(`/inventory/purchase-orders/${res.data.purchaseOrder.id}`);
    } else if (po) {
      const res = await run<{ purchaseOrder: PurchaseOrder }>(`/purchase-orders/${po.id}`, { method: "PATCH", body: { ...built.body, expectedVersion: po.version } });
      if (res.kind === "ok") router.push(`/inventory/purchase-orders/${po.id}`);
    }
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      className="space-y-4"
    >
      <NoticeBanner notice={notice} />
      {problem && (
        <div role="alert" className="banner banner-err">
          <p className="font-medium">{problem}</p>
        </div>
      )}
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          <section className={`${card} p-4`}>
            <h2 className="mb-3 text-sm font-semibold text-fg">Supplier and destination</h2>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <label htmlFor="po-supplier" className={label}>
                  Supplier
                </label>
                <input id="po-supplier" value={supplierName} onChange={(e) => setSupplierName(e.target.value)} className={input} maxLength={255} />
              </div>
              <div>
                <label htmlFor="po-supplier-email" className={label}>
                  Supplier email
                </label>
                <input id="po-supplier-email" type="email" value={supplierEmail} onChange={(e) => setSupplierEmail(e.target.value)} className={input} />
              </div>
              <div>
                <label htmlFor="po-supplier-phone" className={label}>
                  Supplier phone
                </label>
                <input id="po-supplier-phone" type="tel" value={supplierPhone} onChange={(e) => setSupplierPhone(e.target.value)} className={input} />
              </div>
              <div>
                <label htmlFor="po-destination" className={label}>
                  Destination
                </label>
                <NativeSelect id="po-destination" value={destination} onChange={(e) => setDestination(e.target.value)} className={input}>
                  {locations.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <div>
                <label htmlFor="po-currency" className={label}>
                  Supplier currency
                </label>
                <NativeSelect
                  id="po-currency"
                  value={currency}
                  onChange={(e) => {
                    setCurrency(e.target.value);
                  }}
                  className={input}
                >
                  {currencies.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </NativeSelect>
              </div>
            </div>
          </section>

          <section className={card}>
            <div className="border-b border-line p-4">
              <h2 className="mb-3 text-sm font-semibold text-fg">Add products</h2>
              <div className="relative">
                <input
                  type="search"
                  aria-label="Search products"
                  placeholder="Search products by title or SKU"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className={input}
                  autoComplete="off"
                />
                {search.trim() && (
                  <ul role="listbox" aria-label="Matching products" className="absolute left-0 right-0 top-full z-20 mt-1 max-h-72 overflow-y-auto rounded-[var(--radius-md)] border border-line-strong bg-surface shadow-lg">
                    {searching && results.length === 0 ? <li className="px-3 py-2 text-sm text-muted">Searching…</li> : null}
                    {!searching && results.length === 0 ? <li className="px-3 py-2 text-sm text-muted">No products match.</li> : null}
                    {results.map((item) => (
                      <li key={item.inventoryItemId} role="option" aria-selected={false}>
                        <button type="button" onClick={() => add(item)} className="flex w-full items-center justify-between gap-3 px-3 min-h-8 py-1 text-left hover:bg-hover">
                          <ProductCell url={item.imageUrl} title={item.productTitle} variant={hasRealVariant(item.variantTitle) ? item.variantTitle : null} sku={item.sku} />
                          <span className="shrink-0 text-xs text-muted">{item.totals.onHand} on hand</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
            {lines.length === 0 ? (
              <p className="px-4 py-8 text-center text-sm text-muted">Search for the products you are ordering.</p>
            ) : (
              <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
                <table aria-label="Products on this purchase order" className="w-full border-collapse text-left text-sm">
                  <thead>
                    <tr className="border-b border-line bg-surface-strong/50 text-xs font-medium text-muted">
                      <th className="min-w-40 px-3 py-2">Product</th>
                      <th className="w-28 px-3 py-2 text-right">Quantity</th>
                      <th className="w-32 px-3 py-2 text-right">Cost per unit</th>
                      <th className="w-28 px-3 py-2 text-right">Total</th>
                      <th className="w-10 px-3 py-2">
                        <span className="sr-only">Remove</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {lines.map((l) => {
                      const name = `${l.productTitle}${hasRealVariant(l.variantTitle) ? `, ${l.variantTitle}` : ""}`;
                      const line = draftTotals([l], currency);
                      return (
                        <tr key={l.inventoryItemId}>
                          <td className="px-3 py-1.5">
                            <ProductCell url={l.imageUrl} title={l.productTitle} variant={hasRealVariant(l.variantTitle) ? l.variantTitle : null} sku={l.sku} />
                          </td>
                          <td className="px-3 py-1.5 text-right">
                            <input
                              type="number"
                              min={1}
                              step={1}
                              aria-label={`Quantity of ${name}`}
                              value={l.quantity}
                              onChange={(e) => patch(l.inventoryItemId, { quantity: e.target.value })}
                              className={`${input} w-24 text-right tabular-nums`}
                            />
                          </td>
                          <td className="px-3 py-1.5 text-right">
                            <input
                              type="number"
                              min={0}
                              step="0.01"
                              inputMode="decimal"
                              aria-label={`Cost per unit of ${name}`}
                              placeholder="0.00"
                              value={l.unitCost}
                              onChange={(e) => patch(l.inventoryItemId, { unitCost: e.target.value })}
                              className={`${input} w-28 text-right tabular-nums`}
                            />
                          </td>
                          <td className="whitespace-nowrap px-3 py-1.5 text-right tabular-nums">
                            <Money amount={minorToInput(line.costMinor, currency)} currency={currency} />
                          </td>
                          <td className="px-3 py-1.5 text-right">
                            <button
                              type="button"
                              aria-label={`Remove ${l.productTitle}`}
                              onClick={() => setLines((cur) => cur.filter((x) => x.inventoryItemId !== l.inventoryItemId))}
                              className="rounded-[var(--radius-sm)] p-1.5 text-muted hover:bg-hover hover:text-danger"
                            >
                              <Trash2 className="size-4" aria-hidden />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className={`${card} p-4`} aria-label="Cost summary">
            <h2 className="mb-3 text-sm font-semibold text-fg">Cost summary</h2>
            <dl className="space-y-1.5 text-sm">
              <div className="flex justify-between">
                <dt className="text-muted">Items</dt>
                <dd className="tabular-nums">{plural(totals.quantity, "unit")}</dd>
              </div>
              <div className="flex justify-between font-semibold text-fg">
                <dt>Total</dt>
                <dd>
                  <Money amount={minorToInput(totals.costMinor, currency)} currency={currency} />
                </dd>
              </div>
            </dl>
          </section>
        </div>

        <aside className={`${card} h-fit space-y-3 p-4`}>
          <h2 className="text-sm font-semibold text-fg">Shipment details</h2>
          <div>
            <label htmlFor="po-expected" className={label}>
              Estimated arrival
            </label>
            <input id="po-expected" type="date" value={expected} onChange={(e) => setExpected(e.target.value)} className={input} />
          </div>
          <div>
            <label htmlFor="po-reference" className={label}>
              Reference number
            </label>
            <input id="po-reference" value={reference} onChange={(e) => setReference(e.target.value)} className={input} maxLength={255} />
          </div>
          <div>
            <label htmlFor="po-terms" className={label}>
              Payment terms
            </label>
            <NativeSelect id="po-terms" value={terms} onChange={(e) => setTerms(e.target.value)} className={input}>
              {PAYMENT_TERMS.map((t) => (
                <option key={t.label} value={t.value}>
                  {t.label}
                </option>
              ))}
              {terms && !PAYMENT_TERMS.some((t) => t.value === terms) ? <option value={terms}>{terms}</option> : null}
            </NativeSelect>
          </div>
          <div>
            <label htmlFor="po-tags" className={label}>
              Tags
            </label>
            <input id="po-tags" value={tags} onChange={(e) => setTags(e.target.value)} placeholder="Separate with commas" className={input} />
          </div>
          <div>
            <label htmlFor="po-note" className={label}>
              Note to supplier
            </label>
            <textarea id="po-note" value={note} onChange={(e) => setNote(e.target.value)} rows={3} className={input} />
          </div>
        </aside>
      </div>

      <div className="flex justify-end gap-2">
        <Link href={mode === "edit" && po ? `/inventory/purchase-orders/${po.id}` : "/inventory/purchase-orders"} className={btn.secondary}>
          Discard
        </Link>
        <button type="submit" disabled={busy} className={btn.primary}>
          {busy ? "Saving…" : mode === "create" ? "Save as draft" : "Save changes"}
        </button>
      </div>
    </form>
  );
}
