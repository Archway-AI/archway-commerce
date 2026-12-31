"use client";

import { TitleSlot } from "../../../../../components/frame-page.tsx";
import { DataTable, SelectField } from "@archwayai/ui/ui";
import { useState } from "react";
import { NoticeBanner, type Notice } from "../../../../../components/inv-ui/notices.tsx";
import { AdjustQuantityDialog, MoveQuantityDialog, ThresholdDialog, type LevelTarget } from "../../../../../components/inv-ui/inventory-dialogs.tsx";
import { btn } from "../../../../../components/inv-ui/styles.ts";
import { unavailableParts } from "../../../../../lib/inv/labels.ts";
import type { Unavailable } from "../../../../../lib/inv/types.ts";

type Level = { locationId: string; locationName: string; available: number; committed: number; reserved: number; onHand: number; incoming: number; unavailable: Unavailable; lowStockThreshold: number | null };

/** The item's quantity at each location, with Adjust, Move and Low stock alert per location. */
export function ItemLevels({ item, levels, canAdjust }: { canAdjust: boolean; item: { inventoryItemId: string; title: string; variant: string | null }; levels: Level[] }) {
  const [adjusting, setAdjusting] = useState<LevelTarget | null>(null);
  const [moving, setMoving] = useState<LevelTarget | null>(null);
  const [alerting, setAlerting] = useState<LevelTarget | null>(null);
  const [flash, setFlash] = useState<Notice | null>(null);
  const saved = (message: string) => setFlash({ kind: "ok", message });
  const target = (l: Level): LevelTarget => ({ ...item, locationId: l.locationId, locationName: l.locationName, available: l.available, onHand: l.onHand, unavailable: l.unavailable, lowStockThreshold: l.lowStockThreshold });

  if (levels.length === 0) return <p className="px-4 py-8 text-center text-sm text-muted">This item is not stocked at any location yet.</p>;
  return (
    <>
      {canAdjust && <TitleSlot>
        {levels.length === 1 && levels[0] ? (
          <button type="button" className={btn.primary} onClick={() => setAdjusting(target(levels[0]!))}>Adjust stock</button>
        ) : (
          <SelectField aria-label="Adjust stock" className={btn.primary} value="" placeholder="Adjust stock"
            options={levels.map(l => ({ value: l.locationId, label: l.locationName }))}
            onValueChange={id => {
              const level = levels.find(l => l.locationId === id);
              if (level) setAdjusting(target(level));
            }} />
        )}
      </TitleSlot>}
      {flash && (
        <div className="p-3">
          <NoticeBanner notice={flash} />
        </div>
      )}
      <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size] [&_col:last-child]:w-52!">
        <DataTable label="Quantities by location" rows={levels} rowId={l => l.locationId}
          columns={[
            { id: "place", label: "Location", width: "17%", phone: "primary", cell: l => l.locationName,
              detail: l => unavailableParts(l.unavailable).filter(p => p.quantity > 0).map(p => `${p.label} ${p.quantity}`).join(" · ") },
            { id: "aside", label: "Set aside", align: "right", cell: l => l.unavailable.total },
            { id: "orders", label: "For orders", align: "right", cell: l => l.committed },
            { id: "holds", label: "At checkout", align: "right", cell: l => l.reserved },
            { id: "sell", label: "Ready to sell", align: "right", phone: "value", cell: l => <><span className="stock-phone">Ready to sell </span>{l.available}</> },
            { id: "stock", label: "In stock", align: "right", phone: "state", cell: l => <><span className="stock-phone">In stock </span>{l.onHand}</> },
            { id: "incoming", label: "On the way", align: "right", cell: l => l.incoming },
            { id: "threshold", label: "Low stock alert", align: "right", phone: "secondary", cell: l => <>
              <span className="stock-phone">For orders {l.committed} · Held at checkout {l.reserved} · Set aside {l.unavailable.total} · On the way {l.incoming} · Alert </span>
              {l.lowStockThreshold ?? "None"}</> },
          ]}
          rowActions={l => <div className="flex whitespace-nowrap max-sm:flex-col">
            <button type="button" className="px-2 py-1 text-[13px] font-medium text-muted hover:text-fg" aria-label={`Adjust stock at ${l.locationName}`} onClick={() => setAdjusting(target(l))}>
              Adjust
            </button>
            <button type="button" className="px-2 py-1 text-[13px] font-medium text-muted hover:text-fg" aria-label={`Move quantity at ${l.locationName}`} onClick={() => setMoving(target(l))}>
              Move
            </button>
            <button type="button" className="px-2 py-1 text-[13px] font-medium text-muted hover:text-fg" aria-label={`Low stock alert at ${l.locationName}`} onClick={() => setAlerting(target(l))}>
              Alert
            </button>
          </div>} />
      </div>
      <AdjustQuantityDialog target={adjusting} onClose={() => setAdjusting(null)} onSaved={saved} />
      <MoveQuantityDialog target={moving} onClose={() => setMoving(null)} onSaved={saved} />
      <ThresholdDialog target={alerting} onClose={() => setAlerting(null)} onSaved={saved} />
    </>
  );
}
