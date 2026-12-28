"use client";

import { MetricStrip } from "@archwayai/ui/ui";

import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import { ChevronDown } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { SaveBar } from "../../../../components/save-bar.tsx";
import { type LevelTarget, MoveQuantityDialog, ThresholdDialog } from "../../../../components/inv-ui/inventory-dialogs.tsx";
import { NoticeBanner } from "../../../../components/inv-ui/notices.tsx";
import { ProductThumb } from "../../../../components/inv-ui/product-thumb.tsx";
import { btn, input, card } from "../../../../components/inv-ui/styles.ts";
import { useInvWrite } from "../../../../components/inv-ui/use-invwrite.ts";
import { hasRealVariant } from "../../../../lib/inv/format.ts";
import { ADJUST_REASON_OPTIONS, unavailableParts } from "../../../../lib/inv/labels.ts";
import type { Counts, InventoryItem, ItemLevel } from "../../../../lib/inv/types.ts";
import { SimpleSelect } from "../../../../components/ui/select.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../../../../components/ui/popover.tsx";
import { Button } from "../../../../components/ui/button.tsx";

type Adjustment = { inventoryItemId: string; locationId: string; quantityAfterChange: number };
type Row = { item: InventoryItem; counts: Counts; level: ItemLevel | null };

function QuantityAdjustPopover({
  label,
  current,
  minValue = 0,
  initialReason,
  onApply,
}: {
  label: string;
  current: number;
  minValue?: number;
  initialReason: string;
  onApply: (nextValue: number, reason: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"adjust" | "set">("adjust");
  const [value, setValue] = useState("0");
  const [reason, setReason] = useState(initialReason);

  const parsed = Number(value);
  const validInt = value.trim() !== "" && Number.isInteger(parsed);
  const resulting = mode === "adjust" ? current + (validInt ? parsed : 0) : (validInt ? parsed : current);
  const valid = validInt && resulting >= minValue && resulting !== current;

  function openPopover(nextOpen: boolean) {
    if (nextOpen) {
      setMode("adjust");
      setValue("0");
      setReason(initialReason);
    }
    setOpen(nextOpen);
  }

  return (
    <Popover open={open} onOpenChange={openPopover}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={label}
          className="inline-flex pointer-fine:-mr-4 pointer-fine:opacity-0 group-hover:opacity-100 focus-visible:opacity-100 size-6 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg cursor-pointer"
        >
          <ChevronDown className="size-3.5" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-64 space-y-2.5 p-3 text-left text-xs">
        <div role="group" aria-label="Edit mode" className="grid grid-cols-2 gap-1 rounded-[var(--radius-sm)] bg-surface-strong p-0.5">
          <button
            type="button"
            aria-pressed={mode === "adjust"}
            onClick={() => { setMode("adjust"); setValue("0"); }}
            className={`rounded-[var(--radius-sm)] px-2 py-1 font-medium cursor-pointer ${mode === "adjust" ? "bg-surface text-fg shadow-xs" : "text-muted hover:text-fg"}`}
          >
            Adjust by
          </button>
          <button
            type="button"
            aria-pressed={mode === "set"}
            onClick={() => { setMode("set"); setValue(String(current)); }}
            className={`rounded-[var(--radius-sm)] px-2 py-1 font-medium cursor-pointer ${mode === "set" ? "bg-surface text-fg shadow-xs" : "text-muted hover:text-fg"}`}
          >
            Set to
          </button>
        </div>
        <label className="block space-y-1 text-muted">
          <span>{mode === "adjust" ? "Quantity change (+/-)" : "New quantity"}</span>
          <input
            type="number"
            step={1}
            min={mode === "set" ? minValue : undefined}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            className={`${input} w-full text-right tabular-nums`}
          />
        </label>
        <p className="text-[11px] text-muted tabular-nums">
          Now {current} &rarr; {resulting < minValue ? <span className="text-danger">{resulting} (min {minValue})</span> : <strong className="text-fg">{resulting}</strong>}
        </p>
        <label className="block space-y-1 text-muted">
          <span>Reason</span>
          <SimpleSelect ariaLabel="Reason" value={reason} onValueChange={setReason} options={ADJUST_REASON_OPTIONS} />
        </label>
        <div className="flex justify-end gap-1.5 pt-1">
          <Button type="button" size="sm" variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>
          <Button
            type="button"
            size="sm"
            disabled={!valid}
            onClick={() => {
              onApply(resulting, reason);
              setOpen(false);
            }}
          >
            Apply
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Choose a location to edit availability, move units between states or set a low stock alert.
 * The save bar applies one reason to all availability edits. All locations shows read-only totals.
 */
export function LevelsTable({ items, locationId, locationName, emptyText, summary, children }: { children?: React.ReactNode; summary?: boolean; items: InventoryItem[]; locationId: string | null; locationName: string | null; emptyText: string }) {
  const singleProduct = new Set(items.map(item => item.productId)).size === 1;
  // A refresh can return the old level. Retire its receipt once a newer version arrives.
  const [confirmed, setConfirmed] = useState<Record<string, Adjustment & { version: number }>>({});
  const rows: Row[] = items.map(item => {
    const level = locationId ? item.levels[0] : null;
    if (!level) return { item, counts: item.totals, level: null };
    const receipt = confirmed[item.inventoryItemId];
    const available = receipt?.locationId === level.locationId && receipt.version === level.version
      ? receipt.quantityAfterChange : level.available;
    const counts = { ...level, available, onHand: level.onHand + available - level.available };
    return { item, counts, level: counts };
  });
  const editable = locationId !== null;
  const { run, busy, notice, setNotice } = useInvWrite();
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [reason, setReason] = useState<string>("correction");
  const [moving, setMoving] = useState<LevelTarget | null>(null);
  const [alerting, setAlerting] = useState<LevelTarget | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [showSelectedOnly, setShowSelectedOnly] = useState(false);

  const invalid = Object.values(edits).some(value => !value.trim() || !Number.isInteger(Number(value)) || Number(value) < 0);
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
    onHand: level.onHand,
    unavailable: level.unavailable,
    lowStockThreshold: level.lowStockThreshold,
  });

  async function save() {
    const res = await run<{ inventoryAdjustmentGroup: { changes: Adjustment[] } | null }>(
      "/inventory/adjustments",
      { method: "POST", body: { reason, name: "available", changes: changed.map((c) => ({ delta: c.delta, inventoryItemId: c.item.inventoryItemId, locationId: c.locationId })) } },
      changed.length === 1 ? "Quantity updated." : `${changed.length} quantities updated.`,
    );
    if (res.kind === "ok") {
      const changes = res.data.inventoryAdjustmentGroup?.changes ?? [];
      const versions = new Map(rows.map(({ item, level }) => [item.inventoryItemId, level?.version]));
      setConfirmed(prev => {
        const next = { ...prev };
        for (const change of changes) {
          const version = versions.get(change.inventoryItemId);
          if (version !== undefined) next[change.inventoryItemId] = { ...change, version };
        }
        return next;
      });
      setEdits({});
    }
  }

  if (rows.length === 0) return <p className="px-4 py-10 text-center text-sm text-muted">{emptyText}</p>;

  const allSelected = rows.length > 0 && selected.size === rows.length;
  const someSelected = selected.size > 0 && !allSelected;
  const visibleRows = showSelectedOnly && selected.size > 0 ? rows.filter((r) => selected.has(r.item.inventoryItemId)) : rows;
  const selectedParam = rows
    .filter((r) => selected.has(r.item.inventoryItemId))
    .map((r) => encodeURIComponent(r.item.inventoryItemId))
    .join(",");

  return (
    <div>
      <SaveBar saveLabel="Adjust stock" dirty={changed.length > 0 || invalid} disabled={invalid} action="cm.inventory.adjust" saving={busy}
        onDiscard={() => { setEdits({}); setNotice(null); }} onSave={save} />
      {invalid && <p role="alert" className="p-3 text-danger">Enter whole quantities of zero or more.</p>}
      {changed.length > 0 && (
        <div className="flex flex-wrap items-center gap-3 p-3 text-sm">
          <span>{changed.length} {changed.length === 1 ? "change" : "changes"} at {locationName}</span>
          <SimpleSelect ariaLabel="Reason" className="w-auto" value={reason} onValueChange={setReason} options={ADJUST_REASON_OPTIONS} />
        </div>
      )}
      {notice && (
        <div className="p-3">
          <NoticeBanner notice={notice} />
        </div>
      )}
      {rows.length > 0 && (summary || singleProduct) && <div className="mb-4"><MetricStrip label="Stock on this page" items={[
        { label: "Ready to sell", value: rows.reduce((sum, row) => sum + row.counts.available, 0), caption: locationName ? `${singleProduct ? items[0]?.productTitle : "Items on this page"} at ${locationName}` : "On this page" },
        { label: "In stock", value: rows.reduce((sum, row) => sum + row.counts.onHand, 0) },
        { label: "On the way", value: rows.reduce((sum, row) => sum + row.counts.incoming, 0) },
      ]} /></div>}
      <section className={card}>
      {!editable && <p className="border-b border-line px-4 py-2 text-xs text-muted">Showing totals for all locations. Choose a location to change quantities.</p>}
      <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
        <table aria-label="Inventory" className="w-full whitespace-nowrap [&_tbody_tr]:h-14 border-collapse text-left text-sm">
          <thead>
            {selected.size > 0 ? (
              <tr className="border-b border-line bg-surface-strong">
                <th className="w-9 px-2 sm:px-3 py-1.5">
                  <SharedCheckbox
                    aria-label="Select all inventory items on page"
                    checked={someSelected ? "indeterminate" : allSelected}

                    onCheckedChange={() => {
                      if (allSelected) {
                        setSelected(new Set());
                        setShowSelectedOnly(false);
                      } else {
                        setSelected(new Set(rows.map((r) => r.item.inventoryItemId)));
                      }
                    }}
                  />
                </th>
                <th colSpan={editable ? 9 : 8} className="px-2 sm:px-3 py-1.5 font-normal">
                  <div role="toolbar" aria-label="Inventory bulk actions" className="flex flex-wrap items-center gap-2">
                    <span className="text-[13px] font-medium" aria-live="polite">{selected.size} selected</span>
                    <Link
                      href={`/inventory/transfers/new?items=${selectedParam}`}
                      className={btn.secondary}
                    >
                      Create transfer
                    </Link>
                    <Link
                      href={`/inventory/purchase-orders/new?items=${selectedParam}`}
                      className={btn.secondary}
                    >
                      Create purchase order
                    </Link>
                    <button
                      type="button"
                      aria-pressed={showSelectedOnly}
                      onClick={() => setShowSelectedOnly((prev) => !prev)}
                      className="ml-auto text-xs text-muted underline cursor-pointer hover:text-fg"
                    >
                      {showSelectedOnly ? "Show all rows" : "Show all selected"}
                    </button>
                    <button
                      type="button"
                      onClick={() => { setSelected(new Set()); setShowSelectedOnly(false); }}
                      className="text-xs text-muted underline cursor-pointer hover:text-fg"
                    >
                      Clear selection
                    </button>
                  </div>
                </th>
              </tr>
            ) : (
              <tr className="border-b border-line text-xs text-muted [&_th]:font-normal">
                <th scope="col" className="w-9 px-2 sm:px-3 py-2">
                  <SharedCheckbox
                    className="pointer-fine:opacity-0 hover:opacity-100 focus-visible:opacity-100"
                    aria-label="Select all inventory items on page"
                    checked={someSelected ? "indeterminate" : allSelected}

                    onCheckedChange={() => setSelected(allSelected ? new Set() : new Set(rows.map((r) => r.item.inventoryItemId)))}
                  />
                </th>
                <th scope="col" className="px-2 sm:px-3 py-2">Product</th>
                <th scope="col" className="hidden px-2 sm:px-3 py-2 md:table-cell">SKU</th>
                <th scope="col" className="px-2 sm:px-3 py-2 text-right">Set aside</th>
                <th scope="col" className="px-2 sm:px-3 py-2 text-right">For orders</th>
                <th scope="col" className="px-2 sm:px-3 py-2 text-right">At checkout</th>
                <th scope="col" className="px-2 sm:px-3 py-2 text-right">Ready to sell</th>
                <th scope="col" className="px-2 sm:px-3 py-2 text-right">In stock</th>
                <th scope="col" className="hidden px-2 sm:px-3 py-2 text-right sm:table-cell">On the way</th>
                {editable && <th scope="col" className="px-2 sm:px-3 py-2 text-right">Low stock alert</th>}
                </tr>
            )}
          </thead>
          <tbody className="divide-y divide-line">
            {visibleRows.map(({ item, counts, level }) => {
              const variant = hasRealVariant(item.variantTitle) ? item.variantTitle : null;
              const dirty = edits[item.inventoryItemId] !== undefined && changed.some((c) => c.item.inventoryItemId === item.inventoryItemId);
              const parts = unavailableParts(counts.unavailable);
              const full = `${item.productTitle}${variant ? `, ${variant}` : ""}`;
              const checked = selected.has(item.inventoryItemId);
              const currentAvailable = edits[item.inventoryItemId] !== undefined && Number.isInteger(Number(edits[item.inventoryItemId]))
                ? Number(edits[item.inventoryItemId])
                : counts.available;
              const currentOnHand = counts.onHand + (currentAvailable - counts.available);
              const lowStock = (level ? [level] : item.levels).some(l =>
                (!locationId || l.locationId === locationId) && l.lowStockThreshold != null && l.available <= l.lowStockThreshold);
              const minOnHand = counts.unavailable.total + counts.committed + counts.reserved;
              return (
                <tr key={item.inventoryItemId} data-selected={checked} className={`group ${dirty ? "bg-warning/5" : checked ? "bg-surface-strong" : "hover:bg-hover/60"}`}>
                  <td className="px-2 sm:px-3 py-1.5">
                    <SharedCheckbox
                      aria-label={`Select ${full}`}
                      checked={checked}
                      onCheckedChange={() => {
                        const next = new Set(selected);
                        if (next.has(item.inventoryItemId)) next.delete(item.inventoryItemId);
                        else next.add(item.inventoryItemId);
                        setSelected(next);
                        if (next.size === 0) setShowSelectedOnly(false);
                      }}
                    />
                  </td>
                  <td className="px-2 sm:px-3 py-1.5">
                    <div className="flex min-w-0 items-center gap-3">
                      <span className="hidden sm:inline-flex">
                        <ProductThumb url={item.imageUrl} />
                      </span>
                      <div className="max-w-56 truncate" title={full}>
                        <Link href={`/inventory/items/${item.inventoryItemId}`} className="font-medium text-fg hover:underline">
                          {item.productTitle}
                        </Link>
                        {variant && <span className="block text-[13px] text-muted">{variant}</span>}
                        <span className="block text-[13px] tabular-nums sm:hidden">
                          {lowStock && <span className="text-warning" role="img" aria-label="Low stock">● </span>}
                          {dirty ? "Saved ready to sell" : "Ready to sell"} · {counts.available}
                        </span>
                      </div>
                      {editable && level && <button type="button" onClick={() => setMoving(target(item, level))}
                        aria-label={`Move quantity, ${full}`} className="ml-auto text-xs text-muted pointer-fine:opacity-0 group-hover:opacity-100 focus-visible:opacity-100">Move</button>}
                    </div>
                  </td>
                  <td className="hidden px-2 sm:px-3 py-1.5 text-muted md:table-cell">{item.sku ?? "No SKU"}</td>
                  <td className="px-2 sm:px-3 py-1.5 text-right tabular-nums">
                    <Popover>
                      <PopoverTrigger asChild>
                        <button
                          type="button"
                          aria-label={`Set aside breakdown, ${full}`}
                          className="inline-flex items-center gap-1 rounded-[var(--radius-sm)] px-1.5 py-0.5 hover:bg-hover cursor-pointer"
                        >
                          {counts.unavailable.total}

                        </button>
                      </PopoverTrigger>
                      <PopoverContent align="end" className="w-56 space-y-2 p-3 text-left text-xs">
                        <p className="font-semibold text-fg">Set aside</p>
                        <dl className="space-y-1">
                          {parts.map((p) => (
                            <div key={p.label} className="flex items-center justify-between gap-2">
                              <dt className="text-muted">{p.label}</dt>
                              <dd className="tabular-nums text-fg">{p.quantity}</dd>
                            </div>
                          ))}
                        </dl>
                        {editable && level && (
                          <div className="border-t border-line pt-2">
                            <button type="button" onClick={() => setMoving(target(item, level))} className="text-xs font-medium text-fg underline cursor-pointer">
                              Move quantity
                            </button>
                          </div>
                        )}
                      </PopoverContent>
                    </Popover>
                  </td>
                  <td className="px-2 sm:px-3 py-1.5 text-right tabular-nums">
                    <Popover>
                      <PopoverTrigger asChild>
                        <button
                          type="button"
                          aria-label={`For orders details, ${full}`}
                          className="inline-flex items-center gap-1 rounded-[var(--radius-sm)] px-1.5 py-0.5 hover:bg-hover cursor-pointer"
                        >
                          {counts.committed}
                        </button>
                      </PopoverTrigger>
                      <PopoverContent align="end" className="w-56 space-y-1.5 p-3 text-left text-xs">
                        <p className="font-semibold text-fg">For orders: {counts.committed}</p>
                        {counts.reserved > 0 && (
                          <p className="text-muted">Held at checkout: {counts.reserved}</p>
                        )}
                        <p className="text-muted">
                          {counts.committed > 0
                            ? "For open orders awaiting fulfillment."
                            : "No units for open orders."}
                        </p>
                        <Link href={`/inventory/items/${item.inventoryItemId}`} className="inline-block font-medium text-fg underline">
                          View item history
                        </Link>
                      </PopoverContent>
                    </Popover>
                  </td>
                  <td className="px-2 sm:px-3 py-1.5 text-right tabular-nums">{counts.reserved}</td>
                  <td className="px-2 sm:px-3 py-1.5 text-right tabular-nums">
                    {lowStock &&
                      <span className="text-warning" role="img" aria-label="Low stock">●</span>}
                    {editable && level ? (
                      <span className="inline-flex items-center justify-end">
                        <input
                          type="number"
                          min={0}
                          step={1}
                          aria-label={`Ready to sell, ${full}`}
                          value={edits[item.inventoryItemId] ?? String(counts.available)}
                          onChange={(e) => setEdits((cur) => ({ ...cur, [item.inventoryItemId]: e.target.value }))}
                          className={`${input} min-w-6! w-auto! max-w-20! [field-sizing:content] px-1! text-right tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none ${dirty ? "" : "border-transparent! bg-transparent! shadow-none! hover:border-line-strong! focus:border-line-strong!"}`}
                        />
                        <QuantityAdjustPopover
                          label={`Adjust or set Ready to sell, ${full}`}
                          current={currentAvailable}
                          minValue={0}
                          initialReason={reason}
                          onApply={(nextAvailable, nextReason) => {
                            setReason(nextReason);
                            setEdits((cur) => ({ ...cur, [item.inventoryItemId]: String(nextAvailable) }));
                          }}
                        />
                      </span>
                    ) : (
                      counts.available
                    )}
                  </td>
                  <td className="px-2 sm:px-3 py-1.5 text-right tabular-nums">
                    {editable && level ? (
                      <span className="inline-flex items-center justify-end">
                        <span>{currentOnHand}</span>
                        <QuantityAdjustPopover
                          label={`Adjust or set In stock, ${full}`}
                          current={currentOnHand}
                          minValue={minOnHand}
                          initialReason={reason}
                          onApply={(nextOnHand, nextReason) => {
                            const nextAvailable = Math.max(0, nextOnHand - minOnHand);
                            setReason(nextReason);
                            setEdits((cur) => ({ ...cur, [item.inventoryItemId]: String(nextAvailable) }));
                          }}
                        />
                      </span>
                    ) : (
                      counts.onHand
                    )}
                  </td>
                  <td className="hidden px-2 sm:px-3 py-1.5 text-right tabular-nums sm:table-cell">{counts.incoming}</td>
                  {editable && (
                    <td className="px-2 sm:px-3 py-1.5 text-right tabular-nums">
                      {level && (
                        <button
                          type="button"
                          aria-label={`Low stock alert, ${full}`}
                          onClick={() => setAlerting(target(item, level))}
                          className="inline-flex items-center py-1 hover:bg-hover"
                        >
                          {level.lowStockThreshold === null ? <span className="text-dim">None</span> : level.lowStockThreshold}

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
      {children}
      </section>
      {locationName && <p className="sr-only">Quantities at {locationName}</p>}
      <MoveQuantityDialog target={moving} onClose={() => setMoving(null)} onSaved={(message) => setNotice({ kind: "ok", message })} />
      <ThresholdDialog target={alerting} onClose={() => setAlerting(null)} onSaved={(message) => setNotice({ kind: "ok", message })} />
    </div>
  );
}
