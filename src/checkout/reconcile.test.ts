import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcile } from "./reconcile.ts";

const order = {
  number: 1, stripeSessionId: "cs_order", paymentIntent: "pi_order", currency: "CAD",
  totalMinor: 1200n, stripeAmountTotalMinor: 1000n, capturedMinor: 700n,
  giftCaptured: 200n, refundedMinor: 0n, attentionReason: null,
};
const charge = {
  id: "ch_order", paymentIntent: "pi_order", amount: 1000, amountCaptured: 500, amountRefunded: 0, currency: "cad",
};

test("charge reconciliation uses the captured Stripe share and its currency", () => {
  const compare = (changes: Partial<typeof charge>) =>
    reconcile({ sessions: [], orders: [order], charges: [{ ...charge, ...changes }] }).filter((d) => d.ref.includes(charge.id));
  assert.deepEqual(compare({}), []);
  assert.deepEqual(compare({ amountCaptured: 499, currency: "usd" }).map((d) => d.kind), ["captured", "currency"]);
});

test("prior-day provider records can be matched without reporting them as current sales", () => {
  const old = { ...order, inWindow: false, attentionReason: "prior-day issue" };
  const oldSession = {
    id: order.stripeSessionId, status: "complete", paymentStatus: "paid",
    amountTotal: 1000, currency: "cad", paymentIntent: order.paymentIntent, inWindow: false,
  };
  const currentCharge = { ...charge, id: "ch_missing", paymentIntent: "pi_missing" };
  const differences = reconcile({
    sessions: [oldSession, { ...oldSession, id: "cs_prior_without_order" }],
    orders: [old], charges: [{ ...charge, inWindow: false }, currentCharge],
  });
  assert.deepEqual(differences.map(({ kind, ref }) => [kind, ref]), [["missing_order", "ch_missing"]]);
});

test("renewals use the invoice ID while initial checkout orders still require a session", () => {
  const renewal = {
    ...order, invoiceId: "in_renewal", stripeSessionId: "invoice:in_renewal", giftCaptured: 0n,
    capturedMinor: 1200n, stripeAmountTotalMinor: 1200n,
  };
  const invoice = { id: "in_renewal", currency: "cad", amountPaid: 1200, status: "paid" };
  const compare = (invoices: typeof invoice[]) => {
    const input = { sessions: [], charges: [], orders: [renewal], invoices };
    return reconcile(input).map((d) => d.kind);
  };
  assert.deepEqual(compare([invoice]), []);
  assert.deepEqual(compare([]), ["missing_stripe_invoice"]);
  assert.deepEqual(compare([{ ...invoice, amountPaid: 1100 }]), ["captured"]);
  const initial = { ...renewal, stripeSessionId: "cs_initial" };
  assert.deepEqual(reconcile({ sessions: [], charges: [], orders: [initial] }).map((d) => d.kind), ["missing_stripe_session"]);
});

test("MQ6: an order edit's payment link has its own session, charge and refunds, and none of it is a difference", () => {
  // Placed for 1000 through Stripe; an edit then collected 400 by payment link (pi_edit), and 150 of that was refunded to the edit's payment.
  const edited = {
    ...order, giftCaptured: 0n, totalMinor: 1000n, capturedMinor: 1400n, refundedMinor: 150n,
    editPaidMinor: 400n, editPayments: [{ paymentIntent: "pi_edit", paidMinor: 400n }],
    refunds: [{ stripeRefundId: "re_edit", amountMinor: 150n, status: "succeeded" as const, paymentIntent: "pi_edit" }],
  };
  const sessions = [
    { id: "cs_order", status: "complete", paymentStatus: "paid", amountTotal: 1000, currency: "cad", paymentIntent: "pi_order" },
    { id: "cs_edit", status: "complete", paymentStatus: "paid", amountTotal: 400, currency: "cad", paymentIntent: "pi_edit", orderEditId: "edit-1" },
  ];
  const charges = [
    { ...charge, amountCaptured: 1000, refunds: [] },
    { id: "ch_edit", paymentIntent: "pi_edit", amount: 400, amountCaptured: 400, amountRefunded: 150, currency: "cad", refunds: [{ id: "re_edit", amount: 150, status: "succeeded" }] },
  ];
  const disputes = [{ id: "dp_edit", paymentIntent: "pi_edit", amount: 400, status: "needs_response" }];
  const withDispute = { ...edited, disputes: [{ stripeDisputeId: "dp_edit", status: "needs_response", outcome: null, amountMinor: 400n }] };
  assert.deepEqual(reconcile({ sessions, charges, orders: [withDispute], disputes }), []);

  // A real difference on the edit's payment is still found, on the edit's charge.
  const short = reconcile({ sessions, charges: [charges[0], { ...charges[1], amountCaptured: 300 }], orders: [edited] });
  assert.deepEqual(short.map((d) => [d.kind, d.ref]), [["captured", "order #1 / ch_edit"]]);
  // A paid edit link that no order recorded is reported; an unpaid one moved no money.
  const lost = reconcile({ sessions: [sessions[1]], charges: [], orders: [] });
  assert.deepEqual(lost.map((d) => d.kind), ["missing_order"]);
  assert.deepEqual(reconcile({ sessions: [{ ...sessions[1], paymentStatus: "unpaid" }], charges: [], orders: [] }), []);
});

test("MQ6: an order edit paid in the window is compared even when its order was placed before the window", () => {
  // The order was placed last week (outside the window). The edit's payment link was paid today (inside it): its own charge and session are today's records.
  const edited = {
    ...order, inWindow: false, giftCaptured: 0n, totalMinor: 1000n, capturedMinor: 1400n, refundedMinor: 0n,
    editPaidMinor: 400n, editPayments: [{ paymentIntent: "pi_edit", paidMinor: 400n }],
  };
  const session = { id: "cs_edit", status: "complete", paymentStatus: "paid", amountTotal: 400, currency: "cad", paymentIntent: "pi_edit", orderEditId: "edit-1", inWindow: true };
  const editCharge = { id: "ch_edit", paymentIntent: "pi_edit", amount: 400, amountCaptured: 400, amountRefunded: 0, currency: "cad", refunds: [], inWindow: true };
  assert.deepEqual(reconcile({ sessions: [session], charges: [editCharge], orders: [edited] }), []);
  // Stripe captured 300 where the edit recorded 400: reported, on the charge and on the session.
  const short = reconcile({ sessions: [{ ...session, amountTotal: 300 }], charges: [{ ...editCharge, amountCaptured: 300 }], orders: [edited] });
  assert.deepEqual(short.map((d) => [d.kind, d.ref]), [["captured", "order #1 / cs_edit"], ["captured", "order #1 / ch_edit"]]);
  // An edit's records that are themselves before the window (only in the look-back) are compared in their own window.
  const old = reconcile({ sessions: [{ ...session, amountTotal: 300, inWindow: false }], charges: [{ ...editCharge, amountCaptured: 300, inWindow: false }], orders: [edited] });
  assert.deepEqual(old, []);
});
