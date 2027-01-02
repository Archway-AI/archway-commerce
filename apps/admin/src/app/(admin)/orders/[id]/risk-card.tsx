"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Check, CircleAlert, Info } from "lucide-react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { StatusBadge, type BadgeTone } from "../../../../components/ui.tsx";
import { Badge } from "../../../../components/ui/badge.tsx";
import type { OrderRisk } from "../../../../lib/engine-types.ts";

const LABEL = { LOW: "Low risk", MEDIUM: "Medium risk", HIGH: "High risk" } as const;
const PRELIMINARY_LABEL = { MEDIUM: "Preliminary: Medium risk", HIGH: "Preliminary: High risk" } as const;
const TONE: Record<OrderRisk["riskLevel"], BadgeTone> = { LOW: "success", MEDIUM: "warning", HIGH: "danger" };

type RiskAssessmentState = "complete" | "not_applicable" | "pending_provider";

export function riskAssessmentState(risk: OrderRisk): RiskAssessmentState {
  if (risk.assessmentState === "pending" || risk.assessmentState === "pending_provider") {
    return "pending_provider";
  }
  if (risk.assessmentState === "not_applicable") {
    return "not_applicable";
  }
  if (risk.assessmentState === "complete") {
    return "complete";
  }
  const chargeFact = risk.facts.find((f) => f.signal === "charge" || f.signal === "charge_not_applicable");
  if (!chargeFact) return "complete";
  if (chargeFact.signal === "charge_not_applicable" || /do not apply/i.test(chargeFact.description)) {
    return "not_applicable";
  }
  return "pending_provider";
}

const STATE_META: Record<RiskAssessmentState, { label: string; variant: "neutral" | "warning" }> = {
  complete: { label: "Assessment complete", variant: "neutral" },
  not_applicable: { label: "Card checks not applicable", variant: "neutral" },
  pending_provider: { label: "Pending provider report", variant: "warning" },
};

export function RiskCard({ orderId, risk }: { orderId: string; risk: OrderRisk | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const state = risk ? riskAssessmentState(risk) : null;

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
    <div className="space-y-3 text-sm" data-risk-state={state ?? "unchecked"}>
      {risk && state ? (
        <>
          {state === "pending_provider" ? (
            <div className="space-y-1.5" data-testid="risk-pending-primary">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <StatusBadge label="Assessment pending" tone="warning" />
                {risk.riskLevel !== "LOW" ? (
                  <Badge variant={risk.riskLevel === "HIGH" ? "critical" : "warning"}>
                    {PRELIMINARY_LABEL[risk.riskLevel]}
                  </Badge>
                ) : (
                  <Badge variant={STATE_META[state].variant}>{STATE_META[state].label}</Badge>
                )}
              </div>
              <p className="text-xs text-muted">
                {risk.riskLevel === "LOW"
                  ? "Final risk level is withheld until payment provider checks arrive."
                  : "Provider card checks are still pending; early risk signals already warrant review."}
              </p>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <StatusBadge label={LABEL[risk.riskLevel]} tone={TONE[risk.riskLevel]} />
              <Badge variant={STATE_META[state].variant}>{STATE_META[state].label}</Badge>
            </div>
          )}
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
        className="rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-xs font-medium text-fg hover:bg-hover disabled:opacity-50"
      >
        {busy ? "Checking…" : "Check again"}
      </button>
      <GovernedFeedback feedback={feedback} />
    </div>
  );
}
