"use client";

import Link from "next/link";
import { BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../../components/ui/dropdown-menu.tsx";
import { useRef, useState, type FormEvent } from "react";
import { useGovernedAction } from "../../../../components/use-governed-action.ts";
import { callAdminApi, GovernedFeedback } from "../../../../components/governed-notice.tsx";
import { ReplacementCardDialog } from "../../../../components/replacement-card-dialog.tsx";
import { Button } from "../../../../components/ui/button.tsx";
import { Dialog, DialogContent, DialogTitle, DialogDescription, DialogFooter, Textarea } from "@archwayai/ui/ui";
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

  const cancelTrigger = useRef<HTMLButtonElement>(null);
  const declineTrigger = useRef<HTMLButtonElement>(null);
  const [decision, setDecision] = useState<"receive" | "restock" | "refund" | "settle" | "cancel" | null>(null);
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

  const questions = {
    cancel: { title: `Cancel return ${returnData.name}?`, action: "Cancel return", detail: "The items will stay fulfilled. You can start another return later, but you can’t undo this cancellation.", run: () => post("cancel", { expectedVersion: returnData.version }, "Return canceled.") },
    receive: { title: "Mark return received?", action: "Mark received", detail: `Confirm the item received for return ${returnData.name}. Restock and refund separately.`, run: () => post("receive", { expectedVersion: returnData.version, returnLineItems: unreceived }, "Returned items marked as received.") },
    restock: { title: "Restock items?", action: "Restock items", detail: "This returns received items to inventory. It does not refund the customer.", run: () => post("restock", { expectedVersion: returnData.version, returnLineItems: unrestocked }, "Received items restocked to inventory.") },
    refund: { title: "Refund customer?", action: `Refund ${formatMoney(refundable, cur)}`, detail: "This submits a refund for the remaining refundable balance.", run: () => post("refund", {}, `Refund of ${formatMoney(refundable, cur)} submitted.`) },
    settle: { title: "Collect the exchange balance?", action: `Collect ${formatMoney(balanceDue, cur)}`, detail: `Collection method · ${SETTLE_MODES.find(m => m.value === settleMode)?.label}`, run: () => post("settle", { mode: settleMode }, "Exchange balance settlement initiated.") },
  };
  const question = decision && questions[decision];

  async function decline(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setShowDecline(false);
    await post("decline", { declineReason, ...(declineNote.trim() ? { declineNote: declineNote.trim() } : {}) }, "Return request declined. Email delivery is not confirmed.");
  }

  return (
    <>
      {returnData.status === "REQUESTED" && (
        <>
          <Button type="button" ref={declineTrigger} variant="secondary" disabled={busy} onClick={() => setShowDecline(true)} data-archway-action="cm.return.decline">Decline</Button>
          <Button
            type="button"
            disabled={busy}
            variant={showDecline ? "secondary" : "default"} data-archway-action="cm.return.approve"
            onClick={() => post("approve", {}, returnData.isExchange ? "Exchange approved. Stock reserved and fulfillment created." : "Return request approved.")}
          >
            {busy ? "Working..." : returnData.isExchange ? "Approve exchange" : "Approve return"}
          </Button>
        </>
      )}

      {returnData.status === "OPEN" && (
        <>
          {balanceDue > 0n ? (
            <>
              <DropdownMenu>
                <DropdownMenuTrigger asChild><Button type="button" disabled={busy} variant="secondary">More</Button></DropdownMenuTrigger>
                <DropdownMenuContent>
                  {unreceived.length > 0 && <DropdownMenuItem data-archway-action="cm.return.receive" onSelect={() => setDecision("receive")}>Mark received</DropdownMenuItem>}
                  {unrestocked.length > 0 && <DropdownMenuItem data-archway-action="cm.return.restock" onSelect={() => setDecision("restock")}>Restock items</DropdownMenuItem>}
                  {canCancel && <DropdownMenuItem data-archway-action="cm.return.cancel" onSelect={() => setDecision("cancel")}>Cancel return</DropdownMenuItem>}
                  <DropdownMenuItem data-archway-action="cm.return.close" onSelect={() => post("close", { expectedVersion: returnData.version }, "Return closed.")}>Close return</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Link href={`/orders/${returnData.order.number}`} className={BUTTON_SECONDARY}>Open order</Link>
              <Button type="button" disabled={busy} data-archway-action="cm.return.settle" onClick={() => setDecision("settle")}>Collect balance</Button>
            </>
          ) : <>
          {unreceived.length > 0 && (
            <Button type="button" variant="secondary" disabled={busy} data-archway-action="cm.return.receive" onClick={() => setDecision("receive")}>
              Mark received
            </Button>
          )}
          {unrestocked.length > 0 && (
            <Button type="button" variant="secondary" disabled={busy} data-archway-action="cm.return.restock" onClick={() => setDecision("restock")}>
              Restock items
            </Button>
          )}
          {unreceived.length > 0 && canCancel ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild><Button type="button" ref={cancelTrigger} disabled={busy} variant="secondary">More</Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem data-archway-action="cm.return.close" onSelect={() => post("close", { expectedVersion: returnData.version }, "Return closed.")}>Close return</DropdownMenuItem>
                <DropdownMenuItem data-archway-action="cm.return.cancel" onSelect={() => setDecision("cancel")}>Cancel return</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <>
              {canCancel && <Button type="button" ref={cancelTrigger} variant="destructive-outline" disabled={busy} data-archway-action="cm.return.cancel" onClick={() => setDecision("cancel")}>Cancel return</Button>}
              <Button type="button" variant="secondary" disabled={busy} data-archway-action="cm.return.close" onClick={() => post("close", { expectedVersion: returnData.version }, "Return closed.")}>
                Close return
              </Button>
            </>
          )}
          </>}
          {refundable > 0n && (
            <Button type="button" disabled={busy} data-archway-action="cm.return.refund" onClick={() => setDecision("refund")}>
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

      {question && (decision !== "cancel" || canCancel) && <Dialog open onOpenChange={open => { if (!open) setDecision(null); }}>
        <DialogContent onCloseAutoFocus={event => {
          if (decision === "cancel" && cancelTrigger.current) {
            event.preventDefault();
            cancelTrigger.current.focus();
          }
        }}>
          <DialogTitle>{question.title}</DialogTitle>
          <DialogDescription>{decision !== "receive" && `${returnData.name} · `}{question.detail}</DialogDescription>
          {decision === "settle" && <SimpleSelect ariaLabel="Collection method" value={settleMode} onValueChange={setSettleMode} options={SETTLE_MODES} />}
          {(decision === "receive" || decision === "restock") && <ul className="divide-y divide-line text-sm">
            {(decision === "receive" ? unreceived : unrestocked).map(item => {
              const line = returnData.returnLineItems.find(l => l.id === item.returnLineItemId)?.lineItem;
              if (decision === "receive") return <li key={item.returnLineItemId}>
                <dl className="grid grid-cols-2 gap-2 py-2 px-4 [&_dt]:text-[13px] [&_dt]:text-muted [&_dd]:text-right">
                  <dt>Item</dt><dd>{[line?.title, line?.variantTitle].filter(Boolean).join(" · ") || "Order item"}</dd>
                  <dt>Expected</dt><dd>{item.quantity}</dd>
                  <dt>Received</dt><dd>{item.quantity}</dd>
                </dl>
              </li>;
              return <li key={item.returnLineItemId} className="flex justify-between gap-3 py-2">
                <span>{[line?.title, line?.variantTitle].filter(Boolean).join(" · ") || "Order item"}</span>
                <span>× {item.quantity}</span>
              </li>;
            })}
          </ul>}
          <DialogFooter>
            <Button variant="secondary" disabled={busy} onClick={() => setDecision(null)}>{decision === "cancel" ? "Keep return open" : "Cancel"}</Button>
            <Button variant={decision === "refund" || decision === "cancel" ? "destructive" : "default"} disabled={busy} onClick={() => {
              setDecision(null);
              question.run();
            }}>{question.action}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>}
      {feedback && !showDecline && <div className="basis-full text-left"><GovernedFeedback feedback={feedback} onStartOver={startOver} /></div>}
      {code && <ReplacementCardDialog card={{ code }} onDone={() => setCode(null)} />}

      <Dialog open={showDecline} onOpenChange={open => { if (!busy) setShowDecline(open); }}>
        <DialogContent onCloseAutoFocus={event => {
          if (declineTrigger.current) {
            event.preventDefault();
            declineTrigger.current.focus();
          }
        }}>
          <DialogTitle>Decline return request</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            Decline {returnData.name} for order {returnData.order?.name}. The reason and optional message may appear in the customer email.
          </DialogDescription>
          <form onSubmit={decline} className="mt-3 space-y-3 text-[13px]">
            <div className="text-[13px] font-medium text-fg">
              {feedback && <GovernedFeedback feedback={feedback} onStartOver={startOver} />}
              <span className="mb-1 block">Reason</span>
              <SimpleSelect ariaLabel="Decline reason" value={declineReason} onValueChange={setDeclineReason} options={DECLINE_REASONS} />
            </div>
            <label className="block text-[13px] font-medium text-fg">Message to customer (optional, up to 1,000 characters)
              <Textarea rows={3} maxLength={1000} className="mt-1 font-normal" value={declineNote} placeholder="Say why this return cannot be accepted" onChange={(e) => setDeclineNote(e.target.value)} />
            </label>
            <DialogFooter>
              <Button type="button" variant="secondary" disabled={busy} onClick={() => setShowDecline(false)}>Cancel</Button>
              <Button type="submit" variant="destructive" disabled={busy}>{busy ? "Declining..." : "Decline request"}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
