"use client";

import { useState } from "react";
import { NoticeBanner, type Notice } from "../../../../../components/inv-ui/notices.tsx";
import { AdjustQuantityDialog, MoveQuantityDialog, ThresholdDialog, type LevelTarget } from "../../../../../components/inv-ui/inventory-dialogs.tsx";
import { btn } from "../../../../../components/inv-ui/styles.ts";
import { unavailableParts } from "../../../../../lib/inv/labels.ts";
import type { Unavailable } from "../../../../../lib/inv/types.ts";

type Level = { locationId: string; locationName: string; available: number; committed: number; onHand: number; incoming: number; unavailable: Unavailable; lowStockThreshold: number | null };

/** The item's quantity at each location, with Adjust, Move and Low stock alert per location. */
export function ItemLevels({ item, levels }: { item: { inventoryItemId: string; title: string; variant: string | null }; levels: Level[] }) {
  const [adjusting, setAdjusting] = useState<LevelTarget | null>(null);
  const [moving, setMoving] = useState<LevelTarget | null>(null);
  const [alerting, setAlerting] = useState<LevelTarget | null>(null);
  const [flash, setFlash] = useState<Notice | null>(null);
  const saved = (message: string) => setFlash({ kind: "ok", message });
  const target = (l: Level): LevelTarget => ({ ...item, locationId: l.locationId, locationName: l.locationName, available: l.available, unavailable: l.unavailable, lowStockThreshold: l.lowStockThreshold });

  if (levels.length === 0) return <p className="px-4 py-8 text-center text-sm text-muted">This item is not stocked at any location yet.</p>;
  return (
    <>
      {flash && (
        <div className="p-3">
          <NoticeBanner notice={flash} />
        </div>
      )}
      <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
        <table aria-label="Quantities by location" className="w-full border-collapse text-left text-sm">
          <thead>
            <tr className="border-b border-line bg-surface-strong/50 text-xs font-medium text-muted">
              <th className="px-3 py-2">Location</th>
              <th className="px-3 py-2 text-right">Unavailable</th>
              <th className="px-3 py-2 text-right">Committed</th>
              <th className="px-3 py-2 text-right">Available</th>
              <th className="px-3 py-2 text-right">On hand</th>
              <th className="px-3 py-2 text-right">Incoming</th>
              <th className="px-3 py-2 text-right">Low stock alert</th>
              <th className="px-3 py-2">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {levels.map((l) => {
              const parts = unavailableParts(l.unavailable).filter((p) => p.quantity > 0);
              return (
                <tr key={l.locationId}>
                  <td className="px-3 py-2">
                    <p className="font-medium text-fg">{l.locationName}</p>
                    {parts.length > 0 && <p className="text-xs text-muted">{parts.map((p) => `${p.label} ${p.quantity}`).join(" · ")}</p>}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{l.unavailable.total}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{l.committed}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{l.available}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{l.onHand}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{l.incoming}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{l.lowStockThreshold ?? <span className="text-dim">None</span>}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right">
                    <button type="button" className={btn.plain} aria-label={`Adjust available at ${l.locationName}`} onClick={() => setAdjusting(target(l))}>
                      Adjust
                    </button>
                    <button type="button" className={btn.plain} aria-label={`Move quantity at ${l.locationName}`} onClick={() => setMoving(target(l))}>
                      Move
                    </button>
                    <button type="button" className={btn.plain} aria-label={`Low stock alert at ${l.locationName}`} onClick={() => setAlerting(target(l))}>
                      Alert
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <AdjustQuantityDialog target={adjusting} onClose={() => setAdjusting(null)} onSaved={saved} />
      <MoveQuantityDialog target={moving} onClose={() => setMoving(null)} onSaved={saved} />
      <ThresholdDialog target={alerting} onClose={() => setAlerting(null)} onSaved={saved} />
    </>
  );
}
