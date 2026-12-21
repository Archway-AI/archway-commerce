"use client";

import { useState, type FormEvent } from "react";
import { callAdminApi } from "../../../../components/governed-notice.tsx";
import { ReplacementCardDialog } from "../../../../components/replacement-card-dialog.tsx";
import { Button } from "../../../../components/ui/button.tsx";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../../../../components/ui/dialog.tsx";
import { Input } from "../../../../components/ui/input.tsx";
import { SimpleSelect } from "../../../../components/ui/select.tsx";
import type { ReturnView } from "../../../../lib/engine-types.ts";
import { formatMoney } from "../../../../lib/format.ts";
import { extractReplacementGiftCard, type OnceValue } from "../../../../lib/shown-once.ts";
import { Result, useAction } from "../../orders/[id]/order-panels.tsx";

const DECLINE_REASONS = [
  { value: "FINAL_SALE", label: "Final sale item" },
  { value: "RETURN_PERIOD_ENDED", label: "Return window ended" },
  { value: "OTHER", label: "Other reason" },
] as const;

const SETTLE_MODES = [
  { value: "auto", label: "Auto (card or link)" },
  { value: "saved_payment_method", label: "Saved card" },
  { value: "payment_link", label: "Payment link" },
] as const;

/** The return's header actions: approve, decline, receive, restock, collect the exchange balance, refund and close. */
export function ReturnActions({
  returnData,
  balanceDueMinor,
  refundableMinor,
}: {
  returnData: ReturnView;
  balanceDueMinor: string;
  refundableMinor: string;
}) {
  const { feedback, busy, run } = useAction();
  const [showDecline, setShowDecline] = useState(false);
  const [declineReason, setDeclineReason] = useState<string>("OTHER");
  const [declineNote, setDeclineNote] = useState("");
  const [settleMode, setSettleMode] = useState<string>("auto");
  const [code, setCode] = useState<OnceValue | null>(null);

  const unreceived = returnData.returnLineItems
    .filter((l) => l.unprocessedQuantity > 0)
    .map((l) => ({ returnLineItemId: l.id, quantity: l.unprocessedQuantity }));
  const unrestocked = returnData.returnLineItems
    .filter((l) => l.processedQuantity > l.restockedQuantity)
    .map((l) => ({ returnLineItemId: l.id, quantity: l.processedQuantity - l.restockedQuantity }));

  const balanceDue = BigInt(balanceDueMinor);
  const refundable = BigInt(refundableMinor);
  const cur = returnData.financialSummary.currency;
  const id = returnData.id;

  const post = (path: string, body: Record<string, unknown>, ok: string) => void run(() => callAdminApi(`/returns/${id}/${path}`, { method: "POST", body }), { ok });
  // A refund that funded a replacement gift card answers with its code once (201, or 409 when another leg failed).
  const refund = (ok: string) => void run(async () => {
    const res = await callAdminApi(`/returns/${id}/refund`, { method: "POST", body: {} });
    setCode(extractReplacementGiftCard(res.data));
    return res;
  }, { ok });

  async function decline(e: FormEvent) {
    e.preventDefault();
    const done = await run(
      () => callAdminApi(`/returns/${id}/decline`, { method: "POST", body: { declineReason, ...(declineNote.trim() ? { declineNote: declineNote.trim() } : {}) } }),
      { ok: "Return request declined." },
    );
    if (done) setShowDecline(false);
  }

  return (
    <>
      {returnData.status === "REQUESTED" && (
        <>
          <Button type="button" variant="secondary" disabled={busy} onClick={() => setShowDecline(true)} data-archway-action="cm.return.decline">Decline</Button>
          <Button
            type="button"
            disabled={busy}
            data-archway-action="cm.return.approve"
            onClick={() => post("approve", {}, returnData.isExchange ? "Exchange approved. Stock reserved and fulfillment created." : "Return request approved.")}
          >
            {busy ? "Working..." : returnData.isExchange ? "Approve exchange" : "Approve return"}
          </Button>
        </>
      )}

      {returnData.status === "OPEN" && (
        <>
          {unreceived.length > 0 && (
            <Button type="button" variant="secondary" disabled={busy} data-archway-action="cm.return.receive" onClick={() => post("receive", { expectedVersion: returnData.version, returnLineItems: unreceived }, "Returned items marked as received.")}>
              Mark received
            </Button>
          )}
          {unrestocked.length > 0 && (
            <Button type="button" variant="secondary" disabled={busy} data-archway-action="cm.return.restock" onClick={() => post("restock", { expectedVersion: returnData.version, returnLineItems: unrestocked }, "Received items restocked to inventory.")}>
              Restock items
            </Button>
          )}
          <Button type="button" variant="secondary" disabled={busy} data-archway-action="cm.return.close" onClick={() => post("close", {}, "Return closed.")}>
            Close return
          </Button>
          {balanceDue > 0n && (
            <span className="inline-flex items-center gap-1.5">
              <span className="w-44">
                <SimpleSelect ariaLabel="Collection method" value={settleMode} onValueChange={setSettleMode} options={SETTLE_MODES} />
              </span>
              <Button type="button" disabled={busy} data-archway-action="cm.return.settle" onClick={() => post("settle", { mode: settleMode }, "Exchange balance settlement initiated.")}>
                Collect {formatMoney(balanceDue, cur)}
              </Button>
            </span>
          )}
          {refundable > 0n && (
            <Button type="button" disabled={busy} data-archway-action="cm.return.refund" onClick={() => refund(`Refund of ${formatMoney(refundable, cur)} submitted.`)}>
              Refund {formatMoney(refundable, cur)}
            </Button>
          )}
        </>
      )}

      {feedback && <div className="basis-full text-left"><Result feedback={feedback} /></div>}
      {code && <ReplacementCardDialog card={{ code }} onDone={() => setCode(null)} />}

      <Dialog open={showDecline} onOpenChange={setShowDecline}>
        <DialogContent className="max-w-md p-0">
          <DialogHeader>
            <DialogTitle>Decline return request</DialogTitle>
          </DialogHeader>
          <form onSubmit={decline} className="space-y-3 p-4 text-[13px]">
            <div className="text-xs font-medium text-muted">
              <span className="mb-1 block">Reason</span>
              <SimpleSelect ariaLabel="Decline reason" value={declineReason} onValueChange={setDeclineReason} options={DECLINE_REASONS} />
            </div>
            <label className="block text-xs font-medium text-muted">Message to customer (optional)
              <Input className="mt-1" value={declineNote} placeholder="Say why this return cannot be accepted" onChange={(e) => setDeclineNote(e.target.value)} />
            </label>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => setShowDecline(false)}>Cancel</Button>
              <Button type="submit" variant="destructive" disabled={busy}>{busy ? "Declining..." : "Decline request"}</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
