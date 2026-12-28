"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../components/governed-notice.tsx";
import { BUTTON_PRIMARY } from "../../../components/page.tsx";
import { Combobox } from "../../../components/ui/combobox.tsx";
import { Input } from "../../../components/ui/input.tsx";
import { SimpleSelect } from "../../../components/ui/select.tsx";

export type StockOption = { id: string; label: string; onHand?: number | null; version: number };

/** Sets a variant's on-hand quantity (Shopify's on_hand: available + committed + unavailable). The version the engine needs travels with the option, out of sight. */
export function StockAdjustForm({ defaultVariantId = "", options }: { defaultVariantId?: string | undefined; options: StockOption[] }) {
  const router = useRouter();
  const [variantId, setVariantId] = useState(defaultVariantId);
  const [onHand, setOnHand] = useState(String(options.find(o => o.id === defaultVariantId)?.onHand ?? ""));
  const [reason, setReason] = useState<"correction" | "received">("correction");
  const [versions, setVersions] = useState<Record<string, number>>({});
  const [conflict, setConflict] = useState(false);
  const current = options.find(o => o.id === variantId)?.onHand;
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (conflict) return;
    setFeedback(null);
    const option = options.find((o) => o.id === variantId);
    const count = Number(onHand);
    if (!option) return setFeedback({ kind: "error", message: "Choose a product to adjust." });
    if (!onHand.trim() || !Number.isSafeInteger(count) || count < 0) return setFeedback({ kind: "error", message: "Quantity must be a whole number, 0 or more." });
    setBusy(true);
    try {
      const res = await callAdminApi<{ version: number; onHand: number }>(`/variants/${option.id}/stock`, {
        method: "PUT",
        body: { onHand: count, reason, expectedVersion: versions[option.id] ?? option.version },
      });
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (res.status === 409) { setConflict(true); setFeedback({ kind: "error", message: "This item changed since you opened it. Reload the page and try again." }); }
      else if (!res.ok || !res.data || !Number.isInteger(res.data.onHand) || !Number.isInteger(res.data.version)) setFeedback({ kind: "error", message: res.error ?? "We couldn't update the quantity." });
      else {
        setVersions((v) => ({ ...v, [option.id]: res.data!.version }));
        setFeedback({ kind: "ok", message: `Inventory updated to ${res.data.onHand} in stock` });
        router.refresh();
      }
    } catch {
      setFeedback({ kind: "error", message: "Could not confirm the change. Reload and check stock before retrying." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <GovernedFeedback feedback={feedback} />
      <p className="text-sm">In stock now {current ?? "unknown"} · New total {onHand.trim() && Number.isSafeInteger(Number(onHand)) && Number(onHand) >= 0 ? onHand : "—"} (0 or more)</p>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end">
        <div className="min-w-0 text-xs font-medium text-muted">
          <span className="mb-1 block">Product</span>
          <Combobox
            ariaLabel="Product to adjust"
            value={variantId}
            onChange={id => {
              setVariantId(id);
              setOnHand(String(options.find(o => o.id === id)?.onHand ?? ""));
              setConflict(false);
              setFeedback(null);
            }}
            options={options.map((o) => ({ value: o.id, label: o.label }))}
            placeholder="Select product..."
            searchPlaceholder="Search products..."
          />
        </div>
        <label className="min-w-0 text-xs font-medium text-muted">In stock
          <Input aria-label="In stock" className="mt-1" inputMode="numeric" value={onHand} onChange={(e) => setOnHand(e.target.value)} />
        </label>
        <div className="min-w-0 text-xs font-medium text-muted">
          <span className="mb-1 block">Reason</span>
          <SimpleSelect
            ariaLabel="Reason"
            value={reason}
            onValueChange={(v) => setReason(v as "correction" | "received")}
            options={[{ value: "correction", label: "Correction" }, { value: "received", label: "Received" }]}
          />
        </div>
        {conflict ? <button type="button" className={BUTTON_PRIMARY} onClick={() => window.location.reload()}>Reload stock</button> :
        <button type="submit" disabled={busy} data-archway-action="cm.inventory.set" className={BUTTON_PRIMARY}>Set stock</button>}
      </div>
      <p className="mt-2 text-xs text-muted">In stock includes Ready to sell, For orders, Held at checkout and Set aside. Changing the total leaves units set aside unchanged. On the way is counted separately.</p>
    </form>
  );
}
