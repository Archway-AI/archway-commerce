"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle, DialogTrigger, Textarea } from "@archwayai/ui/ui";
import { BUTTON_QUIET } from "../../../components/page.tsx";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../components/governed-notice.tsx";

/** An owner's "Dismiss": the governed action cm.reconcile.dismiss. It asks for a reason, which the finding keeps with the owner's name. */
export function DismissFinding({ id, orderNumber, difference }: { id: string; orderNumber: number | null; difference: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  async function dismiss() {
    if (busy || pending || !reason.trim()) return;
    setBusy(true);
    setFeedback(null);
    const res = await callAdminApi(`/payments-check/findings/${id}/dismiss`, { method: "POST", body: { reason: reason.trim() }, idempotencyKey: crypto.randomUUID() }).catch(() => null);
    setBusy(false);
    if (!res || res.status >= 500 || res.status === 408 || (res.ok && !res.data)) {
      setFeedback({ kind: "error", message: "Dismissal could not be confirmed. Check the list before trying again." });
    } else if (res.pending) setFeedback({ kind: "pending", requestId: res.pending.requestId, reason: res.pending.reason, ...(res.pending.level === undefined ? {} : { level: res.pending.level }) });
    else if (!res.ok) setFeedback({ kind: "error", message: res.error ?? "The finding could not be dismissed." });
    else start(() => router.refresh());
  }

  return (
    <Dialog open={open} onOpenChange={next => { if (!busy && !pending) setOpen(next); }}>
      <DialogTrigger asChild>
        <button type="button" className={`${BUTTON_QUIET} text-muted!`}>Dismiss</button>
      </DialogTrigger>
      <DialogContent className="max-w-[30rem]">
        <DialogTitle>Dismiss discrepancy?</DialogTitle>
        <DialogDescription className="mt-2 wrap-anywhere text-sm">
          {orderNumber != null && !difference.includes(`order ${orderNumber}`) && `Order ${orderNumber} · `}
          {difference} Dismissal is final. We record your name and reason.
        </DialogDescription>
        <label className="mt-3 grid gap-1.5 text-[13px] font-medium">
          <span className="flex justify-between gap-2">Reason <span className="text-[13px] font-normal text-muted">1 to 500 characters</span></span>
          <Textarea rows={3} value={reason} maxLength={500} disabled={busy || pending} onChange={e => setReason(e.target.value)} />
        </label>
        <GovernedFeedback feedback={feedback} />
        <DialogFooter>
          <Button variant="secondary" disabled={busy || pending} onClick={() => setOpen(false)}>Cancel</Button>
          <Button variant="primary" onClick={dismiss} disabled={busy || pending || !reason.trim() || feedback?.kind === "pending"} data-archway-action="cm.reconcile.dismiss">
            {busy ? "Dismissing…" : "Dismiss"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
