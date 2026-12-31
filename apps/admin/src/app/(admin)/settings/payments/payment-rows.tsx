"use client";

import { useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../../components/ui/dialog.tsx";
import { BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { SummaryRow } from "../../../../components/settings-patterns.tsx";
import { Pill } from "../../../../components/settings-screen.tsx";
import type { PaymentsView } from "../../../../lib/settings-types.ts";

/** The "Payment methods" summary row. It opens a read-only list: the engine decides which methods checkout offers, so there is nothing to save here. */
export function PaymentMethodsRow({ methods }: { methods: PaymentsView["methods"] }) {
  const [open, setOpen] = useState(false);
  const checkout = methods.filter((m) => m.id !== "manual");
  const active = checkout.filter((m) => m.enabled).map((m) => (m.id === "stripe" ? "Cards and wallets" : m.name));
  return (
    <>
      <SummaryRow label="Payment methods" value={checkout.some(m => m.enabled == null) ? [...active, "Some methods not known"].join(", ") : active.length ? active.join(", ") : "No payment method is active"} onClick={() => setOpen(true)} />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-lg" aria-describedby="payment-methods-help">
          <DialogHeader>
            <DialogTitle>Payment methods</DialogTitle>
            <DialogDescription id="payment-methods-help">The methods customers can use at checkout.</DialogDescription>
          </DialogHeader>
          <ul className="divide-y divide-line px-4 py-2">
            {checkout.map((m) => (
              <li key={m.id} className="flex flex-col gap-1 py-2.5 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-fg">{m.name}</p>
                  <p className="text-xs text-muted">{m.detail}</p>
                </div>
                <span className="shrink-0"><Pill tone={m.enabled ? "success" : "neutral"}>{m.enabled == null ? "Not known" : m.enabled ? "Active" : "Inactive"}</Pill></span>
              </li>
            ))}
          </ul>
          <DialogFooter>
            <button type="button" onClick={() => setOpen(false)} className={BUTTON_SECONDARY}>Close</button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
