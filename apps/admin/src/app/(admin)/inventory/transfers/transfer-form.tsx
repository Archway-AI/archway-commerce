"use client";

import { Trash2 } from "lucide-react";
import { TitleSlot } from "../../../../components/frame-page.tsx";
import { LeaveGuard } from "../../../../components/save-bar.tsx";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { NoticeBanner } from "../../../../components/inv-ui/notices.tsx";
import { ProductCell } from "../../../../components/inv-ui/product-thumb.tsx";
import { btn, card, input, label } from "../../../../components/inv-ui/styles.ts";
import { useInvWrite } from "../../../../components/inv-ui/use-invwrite.ts";
import { invRead } from "../../../../lib/inv/client.ts";
import { hasRealVariant } from "../../../../lib/inv/format.ts";
import type { InventoryItem, ItemsResponse, Transfer } from "../../../../lib/inv/types.ts";
import { NativeSelect } from "../../../../components/ui/native-select.tsx";

type Line = { item: InventoryItem; quantity: number };
type Place = { id: string; name: string };

/** Create a transfer, or edit a draft: origin and destination, products and quantities, reference, tags and a note. */
export function TransferForm({
  locations,
  mode,
  transfer,
  initialLines = [],
}: {
  locations: Place[];
  mode: "create" | "edit";
  transfer?: Transfer | undefined;
  initialLines?: Line[];
}) {
  const router = useRouter();
  const { run, busy, notice } = useInvWrite();
  const [origin, setOrigin] = useState(transfer?.originLocationId ?? locations[0]?.id ?? "");
  const [destination, setDestination] = useState(transfer?.destinationLocationId ?? "");
  const [lines, setLines] = useState<Line[]>(initialLines);
  const [editSummary, setEditSummary] = useState(!transfer);
  const [reference, setReference] = useState(transfer?.referenceName ?? "");
  const [tags, setTags] = useState((transfer?.tags ?? []).join(", "));
  const [note, setNote] = useState(transfer?.note ?? "");
  const draft = JSON.stringify({ origin, destination, reference, note, tags, lines });
  const [original] = useState(draft);
  const [problem, setProblem] = useState<string | null>(null);

  const [search, setSearch] = useState("");
  const [found, setFound] = useState<{ term: string; items: InventoryItem[] }>({ term: "", items: [] });
  const term = search.trim();
  const settled = found.term === term;
  const results = settled ? found.items : [];
  const searching = term !== "" && !settled;

  useEffect(() => {
    if (!term) return;
    const timer = setTimeout(async () => {
      const res = await invRead<ItemsResponse>(`/inventory/items?q=${encodeURIComponent(term)}&limit=8`);
      setFound({ term, items: res?.items ?? [] });
    }, 250);
    return () => clearTimeout(timer);
  }, [term]);

  const availableAtOrigin = (item: InventoryItem) => item.levels.find((l) => l.locationId === origin)?.available ?? 0;

  function add(item: InventoryItem) {
    setLines((cur) => (cur.some((l) => l.item.inventoryItemId === item.inventoryItemId) ? cur : [...cur, { item, quantity: 1 }]));
    setSearch("");
  }

  async function save() {
    setProblem(null);
    if (!origin || !destination) return setProblem("Choose an origin and a destination.");
    if (origin === destination) return setProblem("The origin and destination must be different locations.");
    if (lines.length === 0) return setProblem("Add at least one product to transfer.");
    if (lines.some((l) => !Number.isInteger(l.quantity) || l.quantity < 1)) return setProblem("Each quantity must be a whole number of at least 1.");
    const body = {
      originLocationId: origin,
      destinationLocationId: destination,
      lineItems: lines.map((l) => ({ inventoryItemId: l.item.inventoryItemId, quantity: l.quantity })),
      referenceName: reference.trim() || null,
      note: note.trim() || null,
      tags: tags
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
    };
    if (mode === "create") {
      const res = await run<{ inventoryTransfer: Transfer }>("/inventory/transfers", { method: "POST", body });
      if (res.kind === "ok") router.push(`/inventory/transfers/${res.data.inventoryTransfer.id}`);
    } else if (transfer) {
      const res = await run<{ inventoryTransfer: Transfer }>(`/inventory/transfers/${transfer.id}`, { method: "PATCH", body: { ...body, expectedVersion: transfer.version } });
      if (res.kind === "ok") router.push(`/inventory/transfers/${transfer.id}`);
    }
  }

  return (
    <form id="transfer-draft"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      className="space-y-4"
    >
      <LeaveGuard dirty={draft !== original} />
      <TitleSlot>
        <Link href={mode === "edit" && transfer ? `/inventory/transfers/${transfer.id}` : "/inventory/transfers"} className={btn.secondary}>
          Discard
        </Link>
        <button form="transfer-draft" type="submit" disabled={busy} className={btn.primary}>
          {busy ? "Saving…" : mode === "create" ? "Save transfer" : "Save"}
        </button>
      </TitleSlot>
      <p className="text-sm text-muted">{transfer && <>Created {new Date(transfer.dateCreated).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })}. </>}Saving a draft does not put stock in transit.</p>
      <NoticeBanner notice={notice} />
      {problem && (
        <div role="alert" className="banner banner-err">
          <p className="font-medium">{problem}</p>
        </div>
      )}
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          <section className={`${card} p-4`}>
            <h2 className="-mx-4 -mt-4 mb-3 border-b border-line px-4 py-3 text-sm font-medium text-fg">Origin and destination</h2>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="tf-origin" className={label}>
                  Origin
                </label>
                <NativeSelect id="tf-origin" value={origin} onChange={(e) => setOrigin(e.target.value)} className={input}>
                  {locations.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <div>
                <label htmlFor="tf-destination" className={label}>
                  Destination
                </label>
                <NativeSelect id="tf-destination" value={destination} onChange={(e) => setDestination(e.target.value)} className={input}>
                  <option value="">Select a location</option>
                  {locations.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                    </option>
                  ))}
                </NativeSelect>
              </div>
            </div>
          </section>

          <section className={card}>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2">
              <h2 className="text-sm font-medium text-fg">Items</h2>
              <div className="relative w-full sm:w-60">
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
                    {!searching && results.length === 0 ? <li className="px-3 py-2 text-sm text-muted">No stocked products match.</li> : null}
                    {results.map((item) => (
                      <li key={item.inventoryItemId} role="option" aria-selected={false}>
                        <button type="button" onClick={() => add(item)} className="flex w-full items-center justify-between gap-3 px-3 min-h-8 py-1 text-left hover:bg-hover">
                          <ProductCell url={item.imageUrl} title={item.productTitle} variant={hasRealVariant(item.variantTitle) ? item.variantTitle : null} sku={item.sku} />
                          <span className="shrink-0 text-xs text-muted">{availableAtOrigin(item)} ready to sell</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
            {lines.length === 0 ? (
              <p className="px-4 py-8 text-center text-sm text-muted">Search for the products you want to move.</p>
            ) : (
              <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
                <table aria-label="Products to transfer" className="w-full border-collapse text-left text-sm">
                  <thead>
                    <tr className="border-b border-line whitespace-nowrap text-xs text-muted [&_th]:font-normal">
                      <th className="min-w-40 px-3 py-2">Product</th>
                      <th className="px-3 py-2">SKU</th>
                      <th className="w-32 px-3 py-2 text-right">Quantity</th>
                      {transfer && ["Received", "Rejected", "On the way"].map(label => <th key={label} className="px-2 py-2 text-right">{label}</th>)}
                      <th className="w-10 px-3 py-2">
                        <span className="sr-only">Remove</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {lines.map((l) => {
                      const available = availableAtOrigin(l.item);
                      const saved = transfer?.lineItems.find(row => row.inventoryItemId === l.item.inventoryItemId);
                      return (
                        <tr key={l.item.inventoryItemId}>
                          <td className="px-3 py-1.5">
                            <ProductCell url={l.item.imageUrl} title={l.item.productTitle} variant={hasRealVariant(l.item.variantTitle) ? l.item.variantTitle : null} />
                            <span className="text-xs text-muted">{available} ready to sell at origin</span>
                          </td>
                          <td className="px-3 py-1.5 whitespace-nowrap text-muted">{l.item.sku ?? "—"}</td>
                          <td className="px-3 py-1.5 text-right">
                            <input
                              type="number"
                              min={1}
                              step={1}
                              aria-label={`Quantity of ${l.item.productTitle}${hasRealVariant(l.item.variantTitle) ? `, ${l.item.variantTitle}` : ""}`}
                              value={Number.isNaN(l.quantity) ? "" : l.quantity}
                              onChange={(e) => {
                                const quantity = e.target.value === "" ? Number.NaN : Number(e.target.value);
                                setLines((cur) => cur.map((x) => (x.item.inventoryItemId === l.item.inventoryItemId ? { ...x, quantity } : x)));
                              }}
                              className={`${input} w-24 text-right tabular-nums`}
                            />
                            {l.quantity > available ? <p className="mt-0.5 text-xs text-warning">More than is ready to sell</p> : null}
                          </td>
                          {transfer && <>
                            <td className="px-2 text-right">{saved?.receivedQuantity ?? "—"}</td>
                            <td className="px-2 text-right">{saved?.rejectedQuantity ?? "—"}</td>
                            <td className="px-2 text-right">{saved ? Math.max(0, saved.shippedQuantity - saved.receivedQuantity - saved.rejectedQuantity) : "—"}</td>
                          </>}
                          <td className="px-3 py-1.5 text-right">
                            <button
                              type="button"
                              aria-label={`Remove ${l.item.productTitle}`}
                              onClick={() => setLines((cur) => cur.filter((x) => x.item.inventoryItemId !== l.item.inventoryItemId))}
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
        </div>

        <aside className={`${card} h-fit space-y-3 p-4`}>
          <h2 className="-mx-4 -mt-4 border-b border-line px-4 py-3 text-sm font-medium text-fg">Summary
            {transfer && <button type="button" className="float-right text-[13px] text-muted" onClick={() => setEditSummary(!editSummary)}>
              {editSummary ? "Done" : "Edit summary"}
            </button>}
          </h2>
          <dl className="grid grid-cols-[auto_1fr] gap-2 text-sm [&_dt]:text-[13px] [&_dt]:text-muted [&_dd]:text-right">
            <dt>Origin</dt><dd>{locations.find(l => l.id === origin)?.name ?? "Not known"}</dd>
            <dt>Destination</dt><dd>{locations.find(l => l.id === destination)?.name ?? "Not known"}</dd>
            <dt>Status</dt><dd>Draft</dd>
            {!editSummary && <>
              <dt>Reference number</dt><dd className="break-all">{reference || "—"}</dd>
              <dt>Tags</dt><dd className="break-all">{tags || "—"}</dd>
              <dt>Note</dt><dd className="break-all">{note || "—"}</dd>
            </>}
          </dl>
          {editSummary && <>
          <div>
            <label htmlFor="tf-reference" className={label}>
              Reference number
            </label>
            <input id="tf-reference" value={reference} onChange={(e) => setReference(e.target.value)} className={input} maxLength={255} />
          </div>
          <div>
            <label htmlFor="tf-tags" className={label}>
              Tags
            </label>
            <input id="tf-tags" value={tags} onChange={(e) => setTags(e.target.value)} placeholder="Separate with commas" className={input} />
          </div>
          <div>
            <label htmlFor="tf-note" className={label}>
              Note
            </label>
            <textarea id="tf-note" value={note} onChange={(e) => setNote(e.target.value)} rows={3} className={input} />
          </div>
          </>}
        </aside>
      </div>


    </form>
  );
}
