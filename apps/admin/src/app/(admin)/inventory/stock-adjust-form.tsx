"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../components/governed-notice.tsx";
import { BUTTON_PRIMARY } from "../../../components/page.tsx";
import { Combobox } from "../../../components/ui/combobox.tsx";
import { Input } from "../../../components/ui/input.tsx";
import { SimpleSelect } from "../../../components/ui/select.tsx";

export type StockOption = { id: string; label: string; version: number };

/** Sets a variant's on-hand quantity (Shopify's on_hand: available + committed + unavailable). The version the engine needs travels with the option, out of sight. */
export function StockAdjustForm({ defaultVariantId = "", options }: { defaultVariantId?: string | undefined; options: StockOption[] }) {
  const router = useRouter();
  const [variantId, setVariantId] = useState(defaultVariantId);
  const [onHand, setOnHand] = useState("10");
  const [reason, setReason] = useState<"correction" | "received">("correction");
  const [versions, setVersions] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setFeedback(null);
    const option = options.find((o) => o.id === variantId);
    const count = Number(onHand);
    if (!option) return setFeedback({ kind: "error", message: "Choose a product to adjust." });
    if (!Number.isSafeInteger(count) || count < 0) return setFeedback({ kind: "error", message: "Quantity must be a whole number, 0 or more." });
    setBusy(true);
    try {
      const res = await callAdminApi<{ version: number; onHand: number }>(`/variants/${option.id}/stock`, {
        method: "PUT",
        body: { onHand: count, reason, expectedVersion: versions[option.id] ?? option.version },
      });
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (res.status === 409) setFeedback({ kind: "error", message: "This item changed since you opened it. Reload the page and try again." });
      else if (!res.ok || !res.data) setFeedback({ kind: "error", message: res.error ?? "We couldn't update the quantity." });
      else {
        setVersions((v) => ({ ...v, [option.id]: res.data!.version }));
        setFeedback({ kind: "ok", message: `Inventory updated to ${res.data.onHand} on hand` });
        router.refresh();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <GovernedFeedback feedback={feedback} />
      <div className="grid gap-3 sm:grid-cols-[2fr_1fr_1fr_auto] sm:items-end">
        <div className="text-xs font-medium text-muted">
          <span className="mb-1 block">Product</span>
          <Combobox
            ariaLabel="Product to adjust"
            value={variantId}
            onChange={setVariantId}
            options={options.map((o) => ({ value: o.id, label: o.label }))}
            placeholder="Select product..."
            searchPlaceholder="Search products..."
          />
        </div>
        <label className="text-xs font-medium text-muted">On-hand quantity
          <Input aria-label="On-hand quantity" className="mt-1" inputMode="numeric" value={onHand} onChange={(e) => setOnHand(e.target.value)} />
        </label>
        <div className="text-xs font-medium text-muted">
          <span className="mb-1 block">Reason</span>
          <SimpleSelect
            ariaLabel="Reason"
            value={reason}
            onValueChange={(v) => setReason(v as "correction" | "received")}
            options={[{ value: "correction", label: "Correction" }, { value: "received", label: "Received" }]}
          />
        </div>
        <button type="submit" disabled={busy} data-archway-action="cm.inventory.set" className={BUTTON_PRIMARY}>Set on-hand stock</button>
      </div>
      <p className="mt-2 text-xs text-muted">On hand counts every unit at the location, unavailable ones included. Damaged and other unavailable units stay as they are; the rest are available to sell.</p>
    </form>
  );
}
