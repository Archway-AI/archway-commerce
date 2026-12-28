"use client";

import { useEffect, useState } from "react";
import { PlainBadge } from "../../../../components/badges.tsx";
import { ModalDialog } from "../../../../components/modal-dialog.tsx";
import { DialogFooter } from "@archwayai/ui/ui";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { formatDateTime } from "../../../../lib/format.ts";
import { activityRow, type ProductActivityEvent } from "../../../../lib/product-activity.ts";

type Load =
  | { state: "loading" }
  | { state: "failed"; message: string }
  | { state: "loaded"; events: ProductActivityEvent[] };

/** Reads the product's activity. Null when the read was aborted (the dialog closed): nothing to show. */
async function readActivity(productId: string, signal?: AbortSignal): Promise<Load | null> {
  try {
    const res = await fetch(`/api/admin/products/${encodeURIComponent(productId)}/activity`, { cache: "no-store", ...(signal ? { signal } : {}) });
    const body = (await res.json().catch(() => null)) as { events?: ProductActivityEvent[]; error?: string } | null;
    if (!res.ok || !body?.events) {
      return { state: "failed", message: res.status === 403 ? "Activity is shown to staff and owners. An agent key cannot read it." : body?.error ?? `Activity could not be loaded (${res.status}).` };
    }
    return { state: "loaded", events: body.events };
  } catch (error) {
    if ((error as { name?: string }).name === "AbortError") return null;
    return { state: "failed", message: "Activity could not be loaded. Check your connection and try again." };
  }
}

/**
 * Show governed edits to the product and its variants, newest first.
 * A dialog over the editor, so closing it returns to the same editor state (unsaved edits included) and focus to Show activity.
 * The opener gives it a new key on each open, so every open starts from loading and reads the ledger again.
 */
export function ProductActivityDialog({ productId, currency, open, onClose }: { productId: string; currency: string; open: boolean; onClose: () => void }) {
  const [load, setLoad] = useState<Load>({ state: "loading" });

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void readActivity(productId, controller.signal).then((next) => { if (next) setLoad(next); });
    return () => controller.abort();
  }, [open, productId]);

  const retry = () => {
    setLoad({ state: "loading" });
    void readActivity(productId).then((next) => { if (next) setLoad(next); });
  };

  return (
    <ModalDialog open={open} onClose={onClose} title={load.state === "failed" ? "Activity could not load" : "Product activity"} size={load.state === "failed" ? "default" : "wide"}>
      {load.state !== "failed" && <p className="text-xs text-muted">Saved, failed and pending changes, newest first.</p>}
      <div className="mt-3" aria-live="polite" aria-busy={load.state === "loading"}>
        {load.state === "loading" && <p className="py-6 text-center text-sm text-muted">Loading activity…</p>}
        {load.state === "failed" && (
          <p role="alert" className="text-sm text-muted">{load.message} Product changes and saves are still available.</p>
        )}
        {load.state === "loaded" && load.events.length === 0 && <p className="py-6 text-center text-sm text-muted">No activity recorded for this product yet.</p>}
        {load.state === "loaded" && load.events.length > 0 && (
          <div className="overflow-x-auto rounded-[var(--radius-md)] border border-line">
            <table className="w-full min-w-[44rem] text-left text-[13px]" data-testid="product-activity-table">
              <thead className="bg-surface-strong text-xs text-muted">
                <tr>
                  <th scope="col" className="px-2.5 py-1.5 font-medium">Date</th>
                  <th scope="col" className="px-2.5 py-1.5 font-medium">Actor</th>
                  <th scope="col" className="px-2.5 py-1.5 font-medium">Actor type</th>
                  <th scope="col" className="px-2.5 py-1.5 font-medium">Action</th>
                  <th scope="col" className="px-2.5 py-1.5 font-medium">Resource</th>
                  <th scope="col" className="px-2.5 py-1.5 font-medium">Changes</th>
                  <th scope="col" className="px-2.5 py-1.5 font-medium">Outcome</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {load.events.map((e) => {
                  const r = activityRow(e, currency);
                  return (
                    <tr key={r.id} className="align-top">
                      <td className="whitespace-nowrap px-2.5 py-1.5 text-muted">{formatDateTime(r.at)}</td>
                      <td className="px-2.5 py-1.5">{r.who}</td>
                      <td className="px-2.5 py-1.5 text-muted">{r.actorType}</td>
                      <td className="px-2.5 py-1.5">{r.what}</td>
                      <td className="px-2.5 py-1.5">{r.resource}</td>
                      <td className="px-2.5 py-1.5">{r.changes}{r.note && <span className="mt-0.5 block text-xs text-muted">{r.note}</span>}</td>
                      <td className="px-2.5 py-1.5"><PlainBadge label={r.outcome.label} tone={r.outcome.tone} /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <DialogFooter className="[--aui-dialog-pad:1.25rem]">
        <button type="button" className={BUTTON_SECONDARY} onClick={onClose}>Close</button>
        {load.state === "failed" && <button type="button" className={BUTTON_PRIMARY} onClick={retry}>Try again</button>}
      </DialogFooter>
    </ModalDialog>
  );
}
