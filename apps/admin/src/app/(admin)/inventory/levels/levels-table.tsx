"use client";

import { Pencil } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { ContextualSaveBar } from "../../../../components/inv-ui/contextual-save-bar.tsx";
import { type LevelTarget, MoveQuantityDialog, ThresholdDialog } from "../../../../components/inv-ui/inventory-dialogs.tsx";
import { NoticeBanner } from "../../../../components/inv-ui/notices.tsx";
import { ProductThumb } from "../../../../components/inv-ui/product-thumb.tsx";
import { btn, input } from "../../../../components/inv-ui/styles.ts";
import { useInvWrite } from "../../../../components/inv-ui/use-invwrite.ts";
import { hasRealVariant } from "../../../../lib/inv/format.ts";
import { ADJUST_REASON_OPTIONS, unavailableParts } from "../../../../lib/inv/labels.ts";
import type { Counts, InventoryItem, ItemLevel } from "../../../../lib/inv/types.ts";
import { NativeSelect } from "../../../../components/ui/native-select.tsx";

type Row = { item: InventoryItem; counts: Counts; level: ItemLevel | null };

/**
 * Choose a location to edit availability, move units between states or set a low stock alert.
 * The save bar applies one reason to all availability edits. All locations shows read-only totals.
 */
export function LevelsTable({ items, locationId, locationName, emptyText }: { items: InventoryItem[]; locationId: string | null; locationName: string | null; emptyText: string }) {
  const rows: Row[] = items.map((item) => ({ item, counts: locationId ? (item.levels[0] ?? item.totals) : item.totals, level: locationId ? (item.levels[0] ?? null) : null }));
  const editable = locationId !== null;
  const { run, busy, notice, setNotice } = useInvWrite();
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [reason, setReason] = useState<string>("correction");
  const [moving, setMoving] = useState<LevelTarget | null>(null);
  const [alerting, setAlerting] = useState<LevelTarget | null>(null);

  const changed = rows.flatMap(({ item, counts, level }) => {
    const raw = edits[item.inventoryItemId];
    if (raw === undefined || !level) return [];
    const next = Number(raw);
    return raw.trim() !== "" && Number.isInteger(next) && next >= 0 && next !== counts.available ? [{ item, delta: next - counts.available, locationId: level.locationId }] : [];
  });

  const target = (item: InventoryItem, level: ItemLevel): LevelTarget => ({
    inventoryItemId: item.inventoryItemId,
    locationId: level.locationId,
    locationName: level.locationName,
    title: item.productTitle,
    variant: hasRealVariant(item.variantTitle) ? item.variantTitle : null,
    available: level.available,
    unavailable: level.unavailable,
    lowStockThreshold: level.lowStockThreshold,
  });

  async function save() {
    const res = await run(
      "/inventory/adjustments",
      { method: "POST", body: { reason, name: "available", changes: changed.map((c) => ({ delta: c.delta, inventoryItemId: c.item.inventoryItemId, locationId: c.locationId })) } },
      changed.length === 1 ? "Quantity updated." : `${changed.length} quantities updated.`,
    );
    if (res.kind === "ok") setEdits({});
  }

  if (rows.length === 0) return <p className="px-4 py-10 text-center text-sm text-muted">{emptyText}</p>;

  return (
    <div>
      {changed.length > 0 && (
        <div className="p-3">
          <ContextualSaveBar
            message={`${changed.length} unsaved ${changed.length === 1 ? "change" : "changes"}`}
            busy={busy}
            onDiscard={() => {
              setEdits({});
              setNotice(null);
            }}
            onSave={save}
          >
            <label className="flex items-center gap-2 text-sm">
              <span>Reason</span>
              <NativeSelect aria-label="Reason" value={reason} onChange={(e) => setReason(e.target.value)} className="rounded-[var(--radius-sm)] border border-bg/40 bg-fg px-2 py-1 text-sm text-bg [--select-chevron:var(--select-chevron-inverted)]">
                {ADJUST_REASON_OPTIONS.map((r) => (
                  <option key={r.value} value={r.value}>
                    {r.label}
                  </option>
                ))}
              </NativeSelect>
            </label>
          </ContextualSaveBar>
        </div>
      )}
      {notice && (
        <div className="p-3">
          <NoticeBanner notice={notice} />
        </div>
      )}
      {!editable && <p className="border-b border-line px-4 py-2 text-xs text-muted">Showing totals for all locations. Choose a location to change quantities.</p>}
      <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
        <table aria-label="Inventory" className="w-full border-collapse text-left text-sm">
          <thead>
            <tr className="border-b border-line bg-surface-strong/50 text-xs font-medium text-muted">
              <th scope="col" className="px-2 sm:px-3 py-2">Product</th>
              <th scope="col" className="hidden px-2 sm:px-3 py-2 md:table-cell">SKU</th>
              <th scope="col" className="px-2 sm:px-3 py-2 text-right">Unavailable</th>
              <th scope="col" className="hidden px-2 sm:px-3 py-2 text-right sm:table-cell">Committed</th>
              <th scope="col" className="px-2 sm:px-3 py-2 text-right">Available</th>
              <th scope="col" className="px-2 sm:px-3 py-2 text-right">On hand</th>
              <th scope="col" className="hidden px-2 sm:px-3 py-2 text-right sm:table-cell">Incoming</th>
              {editable && <th scope="col" className="px-2 sm:px-3 py-2 text-right">Low stock alert</th>}
              {editable && (
                <th scope="col" className="px-2 sm:px-3 py-2">
                  <span className="sr-only">Actions</span>
                </th>
              )}
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {rows.map(({ item, counts, level }) => {
              const variant = hasRealVariant(item.variantTitle) ? item.variantTitle : null;
              const dirty = edits[item.inventoryItemId] !== undefined && changed.some((c) => c.item.inventoryItemId === item.inventoryItemId);
              const parts = unavailableParts(counts.unavailable).filter((p) => p.quantity > 0);
              const full = `${item.productTitle}${variant ? `, ${variant}` : ""}`;
              return (
                <tr key={item.inventoryItemId} className={dirty ? "bg-warning/5" : "hover:bg-hover/60"}>
                  <td className="px-2 sm:px-3 py-1.5">
                    <div className="flex min-w-0 items-center gap-3">
                      <span className="hidden sm:inline-flex">
                        <ProductThumb url={item.imageUrl} />
                      </span>
                      <div className="min-w-0">
                        <Link href={`/inventory/items/${item.inventoryItemId}`} className="font-medium text-fg hover:underline">
                          {item.productTitle}
                        </Link>
                        {variant && <span className="ml-2 rounded-[var(--radius-sm)] bg-surface-strong px-1.5 py-0.5 text-xs text-muted">{variant}</span>}
                      </div>
                    </div>
                  </td>
                  <td className="hidden px-2 sm:px-3 py-1.5 text-muted md:table-cell">{item.sku ?? "No SKU"}</td>
                  <td className="px-2 sm:px-3 py-1.5 text-right tabular-nums" title={parts.map((p) => `${p.label} ${p.quantity}`).join(", ") || undefined}>
                    {counts.unavailable.total}
                  </td>
                  <td className="hidden px-2 sm:px-3 py-1.5 text-right tabular-nums sm:table-cell">{counts.committed}</td>
                  <td className="px-2 sm:px-3 py-1.5 text-right tabular-nums">
                    {editable && level ? (
                      <input
                        type="number"
                        min={0}
                        step={1}
                        aria-label={`Available, ${full}`}
                        value={edits[item.inventoryItemId] ?? String(counts.available)}
                        onChange={(e) => setEdits((cur) => ({ ...cur, [item.inventoryItemId]: e.target.value }))}
                        className={`${input} w-20 text-right tabular-nums`}
                      />
                    ) : (
                      counts.available
                    )}
                  </td>
                  <td className="px-2 sm:px-3 py-1.5 text-right tabular-nums">{counts.onHand}</td>
                  <td className="hidden px-2 sm:px-3 py-1.5 text-right tabular-nums sm:table-cell">{counts.incoming}</td>
                  {editable && (
                    <td className="px-2 sm:px-3 py-1.5 text-right tabular-nums">
                      {level && (
                        <button
                          type="button"
                          aria-label={`Low stock alert, ${full}`}
                          onClick={() => setAlerting(target(item, level))}
                          className="inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] px-2 py-1 hover:bg-hover"
                        >
                          {level.lowStockThreshold === null ? <span className="text-dim">None</span> : level.lowStockThreshold}
                          <Pencil className="size-3 text-muted" aria-hidden />
                        </button>
                      )}
                    </td>
                  )}
                  {editable && (
                    <td className="px-2 sm:px-3 py-1.5 text-right">
                      {level && (
                        <button type="button" onClick={() => setMoving(target(item, level))} aria-label={`Move quantity, ${full}`} className={btn.plain}>
                          Move
                        </button>
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {locationName && <p className="sr-only">Quantities at {locationName}</p>}
      <MoveQuantityDialog target={moving} onClose={() => setMoving(null)} onSaved={(message) => setNotice({ kind: "ok", message })} />
      <ThresholdDialog target={alerting} onClose={() => setAlerting(null)} onSaved={(message) => setNotice({ kind: "ok", message })} />
    </div>
  );
}
