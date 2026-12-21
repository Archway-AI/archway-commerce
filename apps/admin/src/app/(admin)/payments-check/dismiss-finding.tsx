"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { BUTTON_QUIET, BUTTON_SECONDARY } from "../../../components/page.tsx";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../components/governed-notice.tsx";

/** An owner's "Dismiss": the governed action cm.reconcile.dismiss. It asks for a reason, which the finding keeps with the owner's name. */
export function DismissFinding({ id }: { id: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  async function dismiss() {
    setBusy(true);
    setFeedback(null);
    const res = await callAdminApi(`/payments-check/findings/${id}/dismiss`, { method: "POST", body: { reason: reason.trim() }, idempotencyKey: crypto.randomUUID() });
    setBusy(false);
    if (res.pending) setFeedback({ kind: "pending", requestId: res.pending.requestId, reason: res.pending.reason, ...(res.pending.level === undefined ? {} : { level: res.pending.level }) });
    else if (!res.ok) setFeedback({ kind: "error", message: res.error ?? "The finding could not be dismissed." });
    else start(() => router.refresh());
  }

  if (!open) return <button type="button" onClick={() => setOpen(true)} className={BUTTON_QUIET}>Dismiss</button>;
  return (
    <div className="flex flex-col gap-2">
      <label className="text-xs text-muted" htmlFor={`dismiss-${id}`}>Why does this need no more attention?</label>
      <input id={`dismiss-${id}`} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg" />
      <div className="flex gap-2">
        <button type="button" onClick={dismiss} disabled={busy || pending || !reason.trim()} data-archway-action="cm.reconcile.dismiss" className={BUTTON_SECONDARY}>{busy ? "Dismissing..." : "Dismiss finding"}</button>
        <button type="button" onClick={() => setOpen(false)} className={BUTTON_QUIET}>Cancel</button>
      </div>
      <GovernedFeedback feedback={feedback} />
    </div>
  );
}
