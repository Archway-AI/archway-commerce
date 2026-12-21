"use client";

// Both actions create the order first. Mark as paid records a manual payment in a second call.
// Send payment link gives the customer a Stripe link. If payment fails, show the unpaid order and link to it.
import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { GovernedFeedback, callAdminApi } from "../../../../components/governed-notice.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { useGovernedAction } from "../../../../components/use-governed-action.ts";
import { alreadyCompleted, draftCompletedSummary, markPaidFailed, markPaidUnconfirmed, markPaidUnconfirmedNow, namedVariants, nothingDue, paymentLinkReady } from "../../../../lib/draft-messages.ts";

type Completed = { order?: { id: string; number: number; financialStatus?: string }; paymentUrl?: string | null };

/** The order a completed draft became, as the engine now reports it. */
export type DraftOrder = { id: string; number: number; financialStatus: string; manualPayment: boolean };
/** The order exists but the second call (Mark as paid) did not end in "paid". `unconfirmed`: its answer never came, so the page re-read the order to say what is true. */
type Waiting = { id: string; number: number; detail: string; unconfirmed: boolean };

export function DraftPayment({ draftId, version, email, completed, orderId, order, paymentUrl, totalLabel, variantTitles = {} }: {
  draftId: string; version: number; email: string | null; completed: boolean; orderId: string | null; order: DraftOrder | null; paymentUrl: string | null; totalLabel: string;
  /** Each line's product name by variant id, so a refusal names the product, not its id. */
  variantTitles?: Readonly<Record<string, string>>;
}) {
  const router = useRouter();
  const { feedback, setFeedback, busy, run } = useGovernedAction();
  const [link, setLink] = useState<string | null>(paymentUrl);
  const [copied, setCopied] = useState(false);
  // Which button was pressed, to word its busy label; `busy` (the hook's) is what disables both.
  const [pressed, setPressed] = useState<"link" | "paid" | null>(null);
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const [already, setAlready] = useState<{ id: string; number: number; created: boolean } | null>(null);
  const [customerEmail, setCustomerEmail] = useState("");
  // The page re-reads the draft after every write, so the version always comes from the page: a copy kept here went stale once the email was added.
  const currentVersion = version;
  const summary = completed ? (order ? draftCompletedSummary({ number: order.number, financialStatus: order.financialStatus, manualPayment: order.manualPayment, paymentUrl: link }) : draftCompletedSummary({ number: 0, financialStatus: null, manualPayment: false, paymentUrl: link })) : null;
  // What the order says now, once the page has re-read it: "waiting" is only true while the order is still pending (a lost answer may have been a payment that was recorded).
  const stillWaiting = waiting !== null && (order === null || order.financialStatus === "pending");

  async function addEmail() {
    setWaiting(null);
    const body = { email: customerEmail.trim(), expectedVersion: currentVersion };
    const result = await run({
      keyPrefix: `ui-draft-email-${draftId}`, fingerprint: JSON.stringify(body), subject: "adding the customer", noun: "draft", durable: false,
      call: (key) => callAdminApi(`/draft-orders/${draftId}`, { method: "PATCH", body, idempotencyKey: key }),
      ok: null,
    });
    if (result?.outcome.kind === "done") router.refresh();
  }

  async function complete(manual: boolean) {
    setPressed(manual ? "paid" : "link");
    try {
      await completeDraft(manual);
    } finally {
      setPressed(null);
    }
  }

  async function completeDraft(manual: boolean) {
    setFeedback(null);
    setWaiting(null);
    setAlready(null);
    const body = { expectedVersion: currentVersion, ...(manual ? { paymentPending: true } : {}) };
    // The order is made first, then (for Mark as paid) recorded as paid: two calls, each with its own key that survives a lost answer.
    const made = await run({
      keyPrefix: `ui-draft-complete-${draftId}-${manual ? "paid" : "link"}`, fingerprint: JSON.stringify(body), subject: "making the order", noun: "draft", durable: false,
      call: (key) => callAdminApi<Completed>(`/draft-orders/${draftId}/complete`, { method: "POST", body, idempotencyKey: key }),
      ok: null, rereadOnRefusal: true,
    });
    if (!made || made.outcome.kind !== "done") return;
    const data = made.answer?.data as Completed | null;
    const order = data?.order;
    if (!order) return setFeedback({ kind: "error", message: "The order could not be created." });
    const placed = { id: order.id, number: order.number };
    // This tab made the order when the engine's request is the order's own id; any other request found a draft completed already.
    const ownRequest = made.answer?.requestId === order.id;
    if (!manual) {
      // The engine answers a draft another tab already completed with that draft's own link, which is none when it was completed as paid by hand.
      const url = data?.paymentUrl ?? null;
      if (url) { setLink(url); setFeedback({ kind: "ok", message: paymentLinkReady(order.number) }); }
      else setAlready({ ...placed, created: ownRequest && order.financialStatus !== "pending" });
      router.refresh();
      return;
    }
    if (order.financialStatus && order.financialStatus !== "pending") {
      setAlready({ ...placed, created: ownRequest });
      router.refresh();
      return;
    }
    const paid = await run({
      keyPrefix: `ui-draft-paid-${draftId}`, subject: "the payment", noun: "order", durable: false, ok: null, feedback: false, rereadOnRefusal: true,
      call: (key) => callAdminApi(`/orders/${order.id}/mark-as-paid`, { method: "POST", body: {}, idempotencyKey: key }),
    });
    if (!paid) return;
    switch (paid.outcome.kind) {
      case "done":
        router.push(`/orders/${order.id}`);
        router.refresh();
        return;
      case "pending":
        setFeedback({ kind: "pending", ...paid.outcome.pending });
        setWaiting({ ...placed, detail: "Marking it as paid needs approval first.", unconfirmed: false });
        router.refresh();
        return;
      case "unknown":
        setWaiting({ ...placed, detail: markPaidUnconfirmed(), unconfirmed: true });
        return;
      case "stale":
        setWaiting({ ...placed, detail: markPaidFailed(order.number, "the order changed since this page was read").detail, unconfirmed: false });
        router.refresh();
        return;
      case "refused":
        setWaiting({ ...placed, detail: markPaidFailed(order.number, paid.outcome.message).detail, unconfirmed: false });
        return;
    }
  }

  async function copy() {
    if (!link) return;
    await navigator.clipboard.writeText(link).catch(() => {});
    setCopied(true);
  }

  return (
    <div className="space-y-3 border-t border-line px-3 py-3">
      <GovernedFeedback feedback={feedback?.kind === "error" ? { ...feedback, message: namedVariants(feedback.message, variantTitles) } : feedback} />
      {waiting && stillWaiting && (
        <div role="alert" className="banner banner-err space-y-1" data-testid="draft-order-waiting">
          <p className="font-medium">{`Order #${waiting.number} was created and is waiting for payment.`}</p>
          <p className="text-xs">{waiting.detail}</p>
          <Link href={`/orders/${waiting.id}`} className="inline-block text-xs font-medium underline underline-offset-4">Open order #{waiting.number}</Link>
        </div>
      )}
      {waiting?.unconfirmed && order && order.financialStatus !== "pending" && (
        <div role="status" className="banner banner-warn" data-testid="draft-payment-unconfirmed">
          <p className="font-medium text-fg">{markPaidUnconfirmedNow(order.number, order.financialStatus)}</p>
        </div>
      )}
      {already && (
        <div role="status" className="banner banner-warn space-y-1" data-testid={already.created ? "draft-order-created" : "draft-already-completed"}>
          <p className="font-medium">{already.created ? nothingDue(already.number) : alreadyCompleted(already.number)}</p>
          <Link href={`/orders/${already.id}`} className="inline-block text-xs font-medium underline underline-offset-4">Open order #{already.number}</Link>
        </div>
      )}
      {completed ? (
        <div className="space-y-2 text-[13px]" data-testid="draft-completed">
          {summary && <p className="text-fg">{summary.headline}</p>}
          <p className="text-xs text-muted">{orderId ? <Link href={`/orders/${orderId}`} className="font-medium text-fg underline underline-offset-4">{order ? `View order #${order.number}` : "View the order"}</Link> : null}</p>
          {summary?.offerLink && link ? (
            <div className="flex flex-wrap items-center gap-2">
              <input readOnly aria-label="Payment link" value={link} className="min-w-0 flex-1 rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-xs text-fg" onFocus={(e) => e.currentTarget.select()} />
              <button type="button" className={BUTTON_SECONDARY} onClick={copy}>{copied ? "Copied" : "Copy payment link"}</button>
            </div>
          ) : null}
        </div>
      ) : (
        <>
          {!email && (
            <div className="flex flex-wrap items-end gap-2">
              <label className="min-w-0 flex-1 text-xs font-medium text-muted">Customer email, needed to make the order
                <input aria-label="Customer email for this draft" type="email" className="mt-1 w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg" value={customerEmail} onChange={(e) => setCustomerEmail(e.target.value)} />
              </label>
              <button type="button" className={BUTTON_SECONDARY} disabled={busy || !customerEmail.includes("@")} onClick={addEmail}>Add customer</button>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <button type="button" className={BUTTON_SECONDARY} disabled={busy || !email} onClick={() => complete(true)} data-archway-action="cm.draft_order.complete">
              {pressed === "paid" ? "Marking as paid…" : "Mark as paid"}
            </button>
            <button type="button" className={BUTTON_PRIMARY} disabled={busy || !email} onClick={() => complete(false)} data-archway-action="cm.draft_order.complete">
              {pressed === "link" ? "Creating the order…" : "Send payment link"}
            </button>
          </div>
          <p className="text-xs text-muted">{totalLabel} is due. <strong>Mark as paid</strong> records the money as taken another way; <strong>Send payment link</strong> makes the order and a Stripe link the customer pays through.</p>
        </>
      )}
    </div>
  );
}
