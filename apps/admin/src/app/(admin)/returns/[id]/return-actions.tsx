"use client";

import { useState, type FormEvent } from "react";
import { callAdminApi, GovernedFeedback } from "../../../../components/governed-notice.tsx";
import { useGovernedAction } from "../../../../components/use-governed-action.ts";
import { ReplacementCardDialog } from "../../../../components/replacement-card-dialog.tsx";
import { Button } from "../../../../components/ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../../components/ui/dialog.tsx";
import { Input } from "../../../../components/ui/input.tsx";
import { SimpleSelect } from "../../../../components/ui/select.tsx";
import type { ReturnView } from "../../../../lib/engine-types.ts";
import { formatMoney } from "../../../../lib/format.ts";
import { extractReplacementGiftCard, type OnceValue } from "../../../../lib/shown-once.ts";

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

export function ReturnActions({
  returnData,
  canCancel,
  balanceDueMinor,
  refundableMinor,
}: {
  returnData: ReturnView;
  canCancel: boolean;
  balanceDueMinor: string;
  refundableMinor: string;
}) {
  const id = returnData.id;
  const actions = {
    approve: { keyPrefix: `ui-return-approve-${id}`, subject: "the approval" },
    decline: { keyPrefix: `ui-return-decline-${id}`, subject: "the decline" },
    receive: { keyPrefix: `ui-return-receive-${id}`, subject: "the receipt" },
    restock: { keyPrefix: `ui-return-restock-${id}`, subject: "the restock" },
    settle: { keyPrefix: `ui-return-settle-${id}`, subject: "the payment" },
    refund: { keyPrefix: `ui-return-refund-${id}`, subject: "the refund" },
    close: { keyPrefix: `ui-return-close-${id}`, subject: "closing the return", outcomeShown: () => returnData.status !== "OPEN" },
    reopen: { keyPrefix: `ui-return-reopen-${id}`, subject: "reopening the return", outcomeShown: () => returnData.status !== "CLOSED" },
    cancel: { keyPrefix: `ui-return-cancel-${id}`, subject: "the cancellation", outcomeShown: () => returnData.status === "CANCELED" },
  };
  const { feedback, busy, run, startOver } = useGovernedAction(Object.values(actions));
  const [showCancel, setShowCancel] = useState(false);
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

  function post(path: keyof typeof actions, body: Record<string, unknown>, ok: string) {
    return run({
      ...actions[path],
      fingerprint: JSON.stringify(body),
      noun: "return",
      ok,
      call: async (key) => {
        const res = await callAdminApi(`/returns/${id}/${path}`, { method: "POST", body, idempotencyKey: key });
        // A gift card code is returned once, including on a 409 when another refund leg failed.
        if (path === "refund") setCode(extractReplacementGiftCard(res.data));
        return res;
      },
    });
  }

  async function decline(e: FormEvent) {
    e.preventDefault();
    setShowDecline(false);
    await post("decline", { declineReason, ...(declineNote.trim() ? { declineNote: declineNote.trim() } : {}) }, "Return request declined.");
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
          {canCancel && (
            <Button type="button" variant="destructive-outline" disabled={busy} data-archway-action="cm.return.cancel" onClick={() => setShowCancel(true)}>
              Cancel return
            </Button>
          )}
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
          <Button type="button" variant="secondary" disabled={busy} data-archway-action="cm.return.close" onClick={() => post("close", { expectedVersion: returnData.version }, "Return closed.")}>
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
            <Button type="button" disabled={busy} data-archway-action="cm.return.refund" onClick={() => post("refund", {}, `Refund of ${formatMoney(refundable, cur)} submitted.`)}>
              Refund {formatMoney(refundable, cur)}
            </Button>
          )}
        </>
      )}

      {returnData.status === "CLOSED" && (
        <Button type="button" disabled={busy} data-archway-action="cm.return.reopen" onClick={() => post("reopen", { expectedVersion: returnData.version }, "Return reopened.")}>
          Reopen return
        </Button>
      )}

      {feedback && <div className="basis-full text-left"><GovernedFeedback feedback={feedback} onStartOver={startOver} /></div>}
      {code && <ReplacementCardDialog card={{ code }} onDone={() => setCode(null)} />}

      <Dialog open={showCancel && canCancel} onOpenChange={setShowCancel}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Cancel return {returnData.name}?</DialogTitle>
            <DialogDescription>The items will stay fulfilled. You can start another return later, but you can’t reopen this one.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setShowCancel(false)}>Keep return open</Button>
            <Button type="button" variant="destructive" disabled={busy} onClick={() => {
              setShowCancel(false);
              void post("cancel", { expectedVersion: returnData.version }, "Return canceled.");
            }}>Cancel return</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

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
