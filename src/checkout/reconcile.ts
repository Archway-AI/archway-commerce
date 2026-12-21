// Compares Stripe's records with the order tables. The comparison is pure; scripts/reconcile-stripe.ts and src/reconcile/run.ts feed it.
// Each difference says what it found twice: `detail` is a technical line for logs and the script, `finding` is the figures that
// src/reconcile/store.ts keeps and the Payments check shows (src/reconcile/findings.ts).
import { figures, upper } from "../reconcile/findings.ts";
import type { FindingFigures } from "../reconcile/findings.ts";
/** `orderEditId`: the order edit a payment link session collects for (its metadata names one); such a session has no order of its own. */
export type StripeSessionRecord = { id: string; status: string | null; paymentStatus: string; amountTotal: number; currency: string; paymentIntent: string | null; inWindow?: boolean; orderEditId?: string | null };
/** One refund of a charge as Stripe lists it. `status` is Stripe's own: pending, requires_action, succeeded, failed or canceled. */
export type StripeRefundRecord = { id: string; amount: number; status: string | null };
/** `refunds` is the charge's refund list when the caller fetched it. Without it only the charge's running total can be compared. */
export type StripeChargeRecord = { id: string; paymentIntent: string | null; amount: number; amountCaptured: number; amountRefunded: number; currency: string; refunds?: StripeRefundRecord[]; inWindow?: boolean };
/** One dispute of a charge as Stripe lists it. */
export type StripeDisputeRecord = { id: string; paymentIntent: string | null; amount: number; status: string };
/** One cm__disputes row of an order. */
export type OrderDisputeRecord = { stripeDisputeId: string; status: string; outcome: "won" | "lost" | "closed" | null; amountMinor: bigint };
/** One cm__refunds row of an order. */
/** `paymentIntent`: the payment the refund returned money to when it is not the order's own (an order edit's); null or absent: the order's own. */
export type OrderRefundRecord = { stripeRefundId: string | null; amountMinor: bigint; status: "pending" | "succeeded" | "failed"; paymentIntent?: string | null };
/** Money an order edit collected through Stripe, with a payment intent of its own (orders/payment-intents.ts). */
export type EditPaymentRecord = { paymentIntent: string; paidMinor: bigint };
export type StripeInvoiceRecord = { id: string; status: string | null; amountPaid: number; currency: string };
export type OrderRecord = {
  inWindow?: boolean; invoiceId?: string | null;
  /** The order was not made by a Stripe checkout or invoice (an order edit took a Stripe payment for it): Stripe has no session of it to find. Set by the Payments check only. */
  noCheckout?: boolean;
  number: number; stripeSessionId: string | null; paymentIntent: string | null; currency: string; totalMinor: bigint; stripeAmountTotalMinor: bigint;
  giftApplied?: bigint; giftCaptured?: bigint;
  capturedMinor: bigint; refundedMinor: bigint; attentionReason: string | null;
  /** The order's refund rows. `refundedMinor` counts the succeeded ones only; a pending one is money Stripe may already count as refunded. */
  refunds?: OrderRefundRecord[];
  /** The order's dispute rows, and the sum of its succeeded `dispute` payment transactions (the money a lost dispute took back). */
  disputes?: OrderDisputeRecord[];
  disputeLossMinor?: bigint;
  /**
   * What the order's edits collected after it was placed, by any means (the sum of cm__order_edits.paid_minor). It is in `capturedMinor`, and the
   * order's own session and charge never held it. `editPayments` is the part paid through Stripe, one entry per payment intent, each with its own charge.
   */
  editPaidMinor?: bigint;
  editPayments?: EditPaymentRecord[];
};

export type Difference = {
  kind: "missing_order" | "missing_stripe_session" | "missing_stripe_invoice" | "amount" | "captured" | "refunded" | "currency" | "attention" | "dispute" | "tax"; ref: string; detail: string;
  /** Absent for `attention`, which is the order's own flag and not a difference between the two sides. */
  finding?: FindingFigures;
};

export function reconcile(input: { sessions: StripeSessionRecord[]; charges: StripeChargeRecord[]; invoices?: StripeInvoiceRecord[]; orders: OrderRecord[]; disputes?: StripeDisputeRecord[] }): Difference[] {
  const differences: Difference[] = [];
  const orderBySession = new Map(input.orders.map((o) => [o.stripeSessionId, o]));
  const editByIntent = editPaymentsByIntent(input.orders);
  const sessionIds = new Set(input.sessions.map((s) => s.id));
  const invoices = new Map(input.invoices?.map((i) => [i.id, i]));

  for (const session of input.sessions) {
    if (session.status !== "complete") continue; // open and expired sessions never become orders
    if (session.orderEditId) { differences.push(...compareEditSession(session, editByIntent)); continue; }
    const order = orderBySession.get(session.id);
    if (!order) {
      if (session.inWindow === false) continue;
      differences.push({ kind: "missing_order", ref: session.id, detail: `session is complete (${session.paymentStatus}, ${session.amountTotal} ${session.currency}) but has no order`,
        finding: figures(undefined, { kind: "payment_without_order", subjectRef: session.id, paymentIntent: session.paymentIntent, stripeMinor: BigInt(session.amountTotal), currency: session.currency }) });
      continue;
    }
    if (order.inWindow === false) continue;
    const label = `order #${order.number} / ${session.id}`;
    if (order.currency.toLowerCase() !== session.currency.toLowerCase()) differences.push({ kind: "currency", ref: label, detail: `order ${order.currency}, Stripe ${session.currency}`,
      finding: figures(order, { kind: "currency_differs", subjectRef: session.id, commerceStatus: upper(order.currency), stripeStatus: upper(session.currency) }) });
    if (BigInt(session.amountTotal) !== order.stripeAmountTotalMinor) differences.push({ kind: "amount", ref: label, detail: `order records Stripe amount ${order.stripeAmountTotalMinor}, Stripe says ${session.amountTotal}`,
      finding: figures(order, { kind: "order_amount_differs", subjectRef: session.id, commerceMinor: order.stripeAmountTotalMinor, stripeMinor: BigInt(session.amountTotal) }) });
    const paid = BigInt(session.amountTotal) + (order.giftApplied ?? 0n);
    if (paid !== order.totalMinor) differences.push({ kind: "amount", ref: label, detail: `order total ${order.totalMinor}, Stripe charged ${session.amountTotal}`,
      finding: figures(order, { kind: "order_total_differs", subjectRef: session.id, commerceMinor: order.totalMinor, stripeMinor: paid }) });
    const expectedCaptured = session.paymentStatus === "paid" ? BigInt(session.amountTotal) : 0n;
    const edits = order.editPaidMinor ?? 0n;
    const expected = expectedCaptured + (order.giftCaptured ?? 0n) + edits;
    if (order.capturedMinor !== expected) differences.push({ kind: "captured", ref: label, detail: `payment_status ${session.paymentStatus}: expected captured ${expectedCaptured}${edits ? ` and ${edits} collected by order edits` : ""}, order has ${order.capturedMinor}`,
      finding: figures(order, { kind: "captured_differs", subjectRef: session.id, commerceMinor: order.capturedMinor, stripeMinor: expected }) });
  }

  for (const order of input.orders) {
    if (order.inWindow === false) continue;
    if (order.invoiceId && order.stripeSessionId === `invoice:${order.invoiceId}`) {
      const invoice = invoices.get(order.invoiceId);
      const label = `order #${order.number} / ${order.invoiceId}`;
      if (!invoice) differences.push({ kind: "missing_stripe_invoice", ref: label, detail: `Stripe has no invoice ${order.invoiceId}`, finding: figures(order, { kind: "order_without_stripe_payment", subjectRef: order.invoiceId }) });
      else {
        if (invoice.currency.toLowerCase() !== order.currency.toLowerCase()) differences.push({ kind: "currency", ref: label, detail: `order ${order.currency}, Stripe ${invoice.currency}`,
          finding: figures(order, { kind: "currency_differs", subjectRef: order.invoiceId, commerceStatus: upper(order.currency), stripeStatus: upper(invoice.currency) }) });
        const stripeCaptured = order.capturedMinor - (order.giftCaptured ?? 0n) - (order.editPaidMinor ?? 0n);
        if (BigInt(invoice.amountPaid) !== stripeCaptured || invoice.status !== "paid") {
          differences.push({ kind: "captured", ref: label, detail: `order records Stripe capture ${stripeCaptured}, invoice is ${invoice.status} with ${invoice.amountPaid} paid`,
            finding: figures(order, { kind: "captured_differs", subjectRef: order.invoiceId, commerceMinor: stripeCaptured, stripeMinor: invoice.status === "paid" ? BigInt(invoice.amountPaid) : 0n }) });
        }
      }
    } else if (order.stripeSessionId && !order.noCheckout && !sessionIds.has(order.stripeSessionId)) {
      differences.push({ kind: "missing_stripe_session", ref: `order #${order.number}`, detail: `Stripe has no session ${order.stripeSessionId}`, finding: figures(order, { kind: "order_without_stripe_payment", subjectRef: order.stripeSessionId }) });
    }
    if (order.attentionReason) differences.push({ kind: "attention", ref: `order #${order.number}`, detail: order.attentionReason });
  }

  const orderByIntent = new Map(input.orders.flatMap((o) => (o.paymentIntent ? [[o.paymentIntent, o] as const] : [])));
  for (const charge of input.charges) {
    const order = charge.paymentIntent ? orderByIntent.get(charge.paymentIntent) : undefined;
    const edit = !order && charge.paymentIntent ? editByIntent.get(charge.paymentIntent) : undefined;
    if (edit) {
      // The charge of an order edit's payment link: it holds that payment only, and the refunds made against it.
      if (charge.inWindow === false) continue; // the payment's own window, not its order's: an edit is paid days after the order was placed
      const label = `order #${edit.order.number} / ${charge.id}`;
      if (BigInt(charge.amountCaptured) !== edit.payment.paidMinor) differences.push({ kind: "captured", ref: label, detail: `the order edit's payment records ${edit.payment.paidMinor}, Stripe captured ${charge.amountCaptured}`,
        finding: figures(edit.order, { kind: "captured_differs", subjectRef: charge.id, commerceMinor: edit.payment.paidMinor, stripeMinor: BigInt(charge.amountCaptured) }) });
      if (charge.currency.toLowerCase() !== edit.order.currency.toLowerCase()) differences.push({ kind: "currency", ref: label, detail: `order ${edit.order.currency}, Stripe ${charge.currency}`,
        finding: figures(edit.order, { kind: "currency_differs", subjectRef: charge.id, commerceStatus: upper(edit.order.currency), stripeStatus: upper(charge.currency) }) });
      differences.push(...compareRefunds(edit.order, charge, edit.payment.paymentIntent));
      continue;
    }
    if (!order) {
      if (charge.inWindow === false) continue;
      differences.push({ kind: "missing_order", ref: charge.id, detail: `charge of ${charge.amount} ${charge.currency} (payment intent ${charge.paymentIntent ?? "none"}) has no order`,
        finding: figures(undefined, { kind: "payment_without_order", subjectRef: charge.id, paymentIntent: charge.paymentIntent, stripeMinor: BigInt(charge.amountCaptured), currency: charge.currency }) });
      continue;
    }
    if (order.inWindow === false) continue;
    const label = `order #${order.number} / ${charge.id}`;
    const stripeCaptured = order.capturedMinor - (order.giftCaptured ?? 0n) - (order.editPaidMinor ?? 0n);
    if (BigInt(charge.amountCaptured) !== stripeCaptured) differences.push({ kind: "captured", ref: label, detail: `order records Stripe capture ${stripeCaptured}, Stripe captured ${charge.amountCaptured}`,
      finding: figures(order, { kind: "captured_differs", subjectRef: charge.id, commerceMinor: stripeCaptured, stripeMinor: BigInt(charge.amountCaptured) }) });
    if (charge.currency.toLowerCase() !== order.currency.toLowerCase()) differences.push({ kind: "currency", ref: label, detail: `order ${order.currency}, Stripe ${charge.currency}`,
      finding: figures(order, { kind: "currency_differs", subjectRef: charge.id, commerceStatus: upper(order.currency), stripeStatus: upper(charge.currency) }) });
    differences.push(...compareRefunds(order, charge, null));
  }
  if (input.disputes) differences.push(...compareDisputes(input.disputes, input.orders));
  return differences;
}

/**
 * Disputes against the order rows. Each Stripe dispute must have a row with the same status; the money a lost dispute took back must be booked
 * once (the order's `dispute` transactions equal its lost disputes), and a dispute that was not lost must have booked nothing.
 */
function compareDisputes(stripe: StripeDisputeRecord[], orders: OrderRecord[]): Difference[] {
  const found: Difference[] = [];
  const byIntent = new Map(orders.flatMap((o) => (o.paymentIntent ? [[o.paymentIntent, o] as const] : [])));
  for (const [intent, edit] of editPaymentsByIntent(orders)) if (!byIntent.has(intent)) byIntent.set(intent, edit.order);
  const seen = new Set<string>();
  for (const d of stripe) {
    const order = d.paymentIntent ? byIntent.get(d.paymentIntent) : undefined;
    if (!order) { found.push({ kind: "dispute", ref: d.id, detail: `dispute ${d.id} of ${d.amount} (payment intent ${d.paymentIntent ?? "none"}) has no order`,
      finding: figures(undefined, { kind: "dispute_not_in_commerce", subjectRef: d.id, stripeMinor: BigInt(d.amount), stripeStatus: d.status }) }); continue; }
    seen.add(d.id);
    const label = `order #${order.number} / ${d.id}`;
    const row = order.disputes?.find((r) => r.stripeDisputeId === d.id);
    if (!row) found.push({ kind: "dispute", ref: label, detail: `Stripe has dispute ${d.id} (${d.status}, ${d.amount}) and the order has no dispute row for it`,
      finding: figures(order, { kind: "dispute_not_in_commerce", subjectRef: d.id, stripeMinor: BigInt(d.amount), stripeStatus: d.status }) });
    else if (row.status !== d.status || row.amountMinor !== BigInt(d.amount)) {
      // One finding per dispute: the status and the amount it differs in are both on it.
      found.push({ kind: "dispute", ref: label, detail: row.status !== d.status ? `the order has the dispute as ${row.status}, Stripe says ${d.status}` : `the order has the dispute at ${row.amountMinor}, Stripe says ${d.amount}`,
        finding: figures(order, { kind: "dispute_differs", subjectRef: d.id, commerceMinor: row.amountMinor, stripeMinor: BigInt(d.amount), commerceStatus: row.status, stripeStatus: d.status }) });
    }
  }
  for (const order of orders) {
    if (order.inWindow === false) continue; // pulled in by a look-back session or charge: its disputes are compared in its own window
    const lost = (order.disputes ?? []).filter((r) => r.outcome === "lost").reduce((sum, r) => sum + r.amountMinor, 0n);
    if ((order.disputeLossMinor ?? 0n) !== lost) found.push({ kind: "dispute", ref: `order #${order.number}`, detail: `lost disputes add up to ${lost}, dispute transactions booked ${order.disputeLossMinor ?? 0n}${lost > 0n ? " (a lost dispute has no dispute transaction)" : ""}`,
      finding: figures(order, { kind: "dispute_loss_unbooked", subjectRef: "", commerceMinor: lost, stripeMinor: order.disputeLossMinor ?? 0n }) });
    for (const r of order.disputes ?? []) if (!seen.has(r.stripeDisputeId) && stripe) found.push({ kind: "dispute", ref: `order #${order.number} / ${r.stripeDisputeId}`, detail: `the order has dispute ${r.stripeDisputeId}, and Stripe does not list it`,
      finding: figures(order, { kind: "dispute_not_at_stripe", subjectRef: r.stripeDisputeId, commerceMinor: r.amountMinor, commerceStatus: r.status }) });
  }
  return found;
}

/** Each order edit's Stripe payment intent, with the order and the payment. */
function editPaymentsByIntent(orders: OrderRecord[]): Map<string, { order: OrderRecord; payment: EditPaymentRecord }> {
  return new Map(orders.flatMap((order) => (order.editPayments ?? []).map((payment) => [payment.paymentIntent, { order, payment }] as const)));
}

/**
 * A completed payment link session of an order edit. It has no order of its own: once paid, its payment intent must be one of an order's edit
 * payments, for the same amount. One that is not paid yet has moved no money.
 */
function compareEditSession(session: StripeSessionRecord, editByIntent: ReturnType<typeof editPaymentsByIntent>): Difference[] {
  if (session.paymentStatus !== "paid") return [];
  const edit = session.paymentIntent ? editByIntent.get(session.paymentIntent) : undefined;
  if (!edit) {
    if (session.inWindow === false) return [];
    return [{ kind: "missing_order", ref: session.id, detail: `order edit ${session.orderEditId}'s payment link was paid (${session.amountTotal} ${session.currency}) but no order recorded the payment`,
      finding: figures(undefined, { kind: "payment_without_order", subjectRef: session.id, paymentIntent: session.paymentIntent, stripeMinor: BigInt(session.amountTotal), currency: session.currency }) }];
  }
  if (session.inWindow === false) return []; // the payment's own window, not its order's
  const label = `order #${edit.order.number} / ${session.id}`;
  return BigInt(session.amountTotal) === edit.payment.paidMinor ? []
    : [{ kind: "captured", ref: label, detail: `the order edit's payment records ${edit.payment.paidMinor}, its payment link session took ${session.amountTotal}`,
      finding: figures(edit.order, { kind: "captured_differs", subjectRef: session.id, commerceMinor: edit.payment.paidMinor, stripeMinor: BigInt(session.amountTotal) }) }];
}

/** The same mapping the webhook applies: requires_action is not money moved, canceled is failed, and a refund with no status counts as succeeded. */
const normalize = (status: string | null | undefined): "pending" | "succeeded" | "failed" =>
  status === "failed" || status === "canceled" ? "failed" : status === "pending" || status === "requires_action" ? "pending" : "succeeded";

/**
 * Refunds of one charge against the order that owns it. A refund that is still pending is not refunded yet (the order does not count it)
 * and a failed or canceled one never will be, so neither is held against the running total as if it were succeeded.
 *
 * With the charge's refund list: each Stripe refund is matched to the order's row by id, and a refund Stripe lists that the order does not
 * know, one the order has under a different status, or a succeeded row Stripe does not list, is a difference of its own, naming the refund.
 * The order's refunded total must also equal the sum of Stripe's succeeded refunds. Without the list, Stripe's total has to equal the order's succeeded refunds, or those plus its pending ones: Stripe may count a pending refund
 * in the charge's total before it settles, so both are consistent; anything else is a difference.
 */
function compareRefunds(order: OrderRecord, charge: StripeChargeRecord, editIntent: string | null): Difference[] {
  const label = `order #${order.number} / ${charge.id}`;
  // A refund goes back to the payment that holds the money (orders/refund.ts makes one leg per payment intent), so a charge is compared with the
  // refunds made against its own payment intent only. `editIntent` null: the order's own charge.
  const own = (r: OrderRefundRecord) => !r.paymentIntent || r.paymentIntent === order.paymentIntent;
  const onCharge = (r: OrderRefundRecord) => (editIntent === null ? own(r) : r.paymentIntent === editIntent);
  const all = order.refunds ?? [];
  const rows = all.filter(onCharge);
  const succeededOf = (list: OrderRefundRecord[]) => list.filter((r) => r.status === "succeeded").reduce((sum, r) => sum + r.amountMinor, 0n);
  const refundedMinor = editIntent === null ? order.refundedMinor - succeededOf(all.filter((r) => !own(r))) : succeededOf(rows);
  const pending = rows.filter((r) => r.status === "pending").reduce((sum, r) => sum + r.amountMinor, 0n);
  const found: Difference[] = [];
  if (charge.refunds) {
    const byId = new Map(rows.flatMap((r) => (r.stripeRefundId ? [[r.stripeRefundId, r] as const] : [])));
    const listed = new Set<string>();
    for (const refund of charge.refunds) {
      listed.add(refund.id);
      const status = normalize(refund.status);
      const row = byId.get(refund.id);
      if (!row) {
        if (status !== "failed") found.push({ kind: "refunded", ref: label, detail: `Stripe refund ${refund.id} of ${refund.amount} is ${refund.status ?? "succeeded"} but the order has no row for it`,
          finding: figures(order, { kind: "refund_not_in_commerce", subjectRef: refund.id, stripeMinor: BigInt(refund.amount), stripeStatus: refund.status ?? "succeeded" }) });
      } else if (row.status !== status) {
        found.push({ kind: "refunded", ref: label, detail: `Stripe refund ${refund.id} of ${refund.amount} is ${refund.status ?? "succeeded"}, the order has it as ${row.status}`,
          finding: figures(order, { kind: "refund_status_differs", subjectRef: refund.id, commerceMinor: row.amountMinor, stripeMinor: BigInt(refund.amount), commerceStatus: row.status, stripeStatus: status }) });
      } else if (row.amountMinor !== BigInt(refund.amount)) {
        found.push({ kind: "refunded", ref: label, detail: `Stripe refund ${refund.id} is ${refund.amount}, the order has ${row.amountMinor}`,
          finding: figures(order, { kind: "refund_amount_differs", subjectRef: refund.id, commerceMinor: row.amountMinor, stripeMinor: BigInt(refund.amount), commerceStatus: row.status, stripeStatus: status }) });
      }
    }
    for (const row of rows) {
      if (row.status === "failed" || !row.stripeRefundId || listed.has(row.stripeRefundId)) continue;
      found.push({ kind: "refunded", ref: label, detail: `the order has refund ${row.stripeRefundId} of ${row.amountMinor} as ${row.status}, and Stripe does not list it`,
        finding: figures(order, { kind: "refund_not_at_stripe", subjectRef: row.stripeRefundId, commerceMinor: row.amountMinor, commerceStatus: row.status }) });
    }
    const succeeded = charge.refunds.filter((r) => normalize(r.status) === "succeeded").reduce((sum, r) => sum + BigInt(r.amount), 0n);
    if (succeeded !== refundedMinor) found.push({ kind: "refunded", ref: label, detail: `Stripe's succeeded refunds add up to ${succeeded}, order records ${refundedMinor} refunded`,
      finding: figures(order, { kind: "refunded_total_differs", subjectRef: charge.id, commerceMinor: refundedMinor, stripeMinor: succeeded }) });
    return found;
  }
  const stripeTotal = BigInt(charge.amountRefunded);
  if (stripeTotal !== refundedMinor && stripeTotal !== refundedMinor + pending) {
    found.push({
      kind: "refunded", ref: label,
      detail: `Stripe refunded ${charge.amountRefunded}, order records ${refundedMinor} succeeded${pending ? ` and ${pending} pending` : ""}`,
      finding: figures(order, { kind: "refunded_total_differs", subjectRef: charge.id, commerceMinor: refundedMinor, stripeMinor: stripeTotal }),
    });
  }
  return found;
}
