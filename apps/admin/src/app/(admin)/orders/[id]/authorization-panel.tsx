"use client";

import { useState } from "react";
import { callAdminApi, GovernedFeedback } from "../../../../components/governed-notice.tsx";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../../components/ui/dialog.tsx";
import { Button } from "../../../../components/ui/button.tsx";
import { useGovernedAction } from "../../../../components/use-governed-action.ts";

type Props = { orderNumber?: number; orderId: string; amount: string | null; expiresAt: string | null; onFulfill: boolean; readOnly: boolean; held: boolean };

export function AuthorizationPanel({ orderNumber, orderId, amount, expiresAt, onFulfill, readOnly, held }: Props) {
  const [confirm, setConfirm] = useState<"capture" | "void" | null>(null);
  const operations = {
    capture: { keyPrefix: `ui-capture-${orderId}`, subject: "the capture", ok: "Payment captured." },
    void: { keyPrefix: `ui-void-${orderId}`, subject: "the void", ok: "Authorization voided and order cancelled." },
  };
  const { busy, feedback, run, startOver } = useGovernedAction(Object.values(operations));
  return (
    <div className="space-y-2 border-t border-line px-3 py-2.5 text-sm">
      <div className="flex justify-between"><span>Authorized</span><strong>{amount}</strong></div>
      {expiresAt && <p>Expires <time dateTime={expiresAt}>{new Date(expiresAt).toUTCString()}</time></p>}
      {onFulfill && <p>The first fulfillment captures the full payment.</p>}
      {!readOnly && (
        <div className="flex flex-wrap items-center gap-2">
            <Button disabled={busy || held} onClick={() => setConfirm("capture")}>Capture payment</Button>
            <Button variant="destructive-outline" disabled={busy} onClick={() => setConfirm("void")}>Void authorization</Button>
          {confirm && <Dialog open onOpenChange={open => { if (!open && !busy) setConfirm(null); }}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>{confirm === "capture" ? "Capture payment?" : "Void authorization?"}</DialogTitle>
                <DialogDescription>{confirm === "capture" ? `Capture ${amount ? `the ${amount} authorization` : "the eligible authorization"}${orderNumber ? ` for order ${orderNumber}` : ""}.` : "Void this authorization, cancel the order and return the stock?"}</DialogDescription>
              </DialogHeader>
              <DialogFooter>
              <Button variant="secondary" disabled={busy} onClick={() => setConfirm(null)}>Back</Button>
              <Button variant={confirm === "void" ? "destructive" : "default"} disabled={busy || (confirm === "capture" && held)} data-archway-action={`cm.orders.${confirm}`} onClick={() => {
                void run({ ...operations[confirm], noun: "order", rereadOnRefusal: true,
                  call: key => callAdminApi(`/orders/${orderId}/${confirm}`, { method: "POST", body: {}, idempotencyKey: key }),
                }).then(() => setConfirm(null));
              }}>{confirm === "capture" ? "Capture payment" : "Confirm void"}</Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>}
        </div>
      )}
      <GovernedFeedback feedback={feedback} onStartOver={startOver} />
    </div>
  );
}
