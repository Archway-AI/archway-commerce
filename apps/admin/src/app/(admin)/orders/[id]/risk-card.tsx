"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Check, CircleAlert, Info } from "lucide-react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { StatusBadge, type BadgeTone } from "../../../../components/ui.tsx";
import type { OrderRisk } from "../../../../lib/engine-types.ts";

const LABEL = { LOW: "Low risk", MEDIUM: "Medium risk", HIGH: "High risk" } as const;
const TONE: Record<OrderRisk["riskLevel"], BadgeTone> = { LOW: "success", MEDIUM: "warning", HIGH: "danger" };

/** The "Order risk" card of the order sidebar: the level, then each fact with the side it speaks for. */
export function RiskCard({ orderId, risk }: { orderId: string; risk: OrderRisk | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  async function reassess() {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await callAdminApi(`/orders/${orderId}/risk/assess`, { method: "POST", body: {}, idempotencyKey: `ui-risk-${orderId}-${Date.now()}` });
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok) setFeedback({ kind: "error", message: res.error ?? "Could not check the order again." });
      else router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 text-sm">
      {risk ? (
        <>
          <div className="flex items-center justify-between">
            {risk.riskLevel === "LOW" ? (
              <span className="inline-flex items-center gap-2"><Check className="size-4 text-success" aria-hidden />Low</span>
            ) : <StatusBadge label={LABEL[risk.riskLevel]} tone={TONE[risk.riskLevel]} />}
          </div>
          <ul className="space-y-2">
            {risk.facts.map((f) => (
              <li key={f.signal} className="flex gap-2 text-xs">
                {f.sentiment === "NEGATIVE" ? <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-danger" aria-label="Against this order" />
                  : f.sentiment === "POSITIVE" ? <Check className="mt-0.5 size-3.5 shrink-0 text-success" aria-label="For this order" />
                  : <Info className="mt-0.5 size-3.5 shrink-0 text-muted" aria-label="Note" />}
                <span className="text-fg">{f.description}</span>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="text-xs text-muted">This order has not been checked yet.</p>
      )}
      <button
        type="button" onClick={reassess} disabled={busy}
        className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-xs font-medium text-fg hover:bg-hover disabled:opacity-50"
      >
        {busy ? "Checking…" : "Check again"}
      </button>
      <GovernedFeedback feedback={feedback} />
    </div>
  );
}
