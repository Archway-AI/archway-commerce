// Fixtures for the cross-row invariant tests: an order placed through the real checkout, and rows planted the way a writer that fills the
// refund-line and tax columns would leave them. Not imported by production code.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Hono } from "hono";
import { shops } from "../db/schema.ts";
import type { Json, OrderWorld } from "../orders/test-support.ts";
import { beginCheckout, deliver, sessionObject, stripeEvent } from "./test-support.ts";
import { checkInvariants, type Violation } from "./invariants.ts";

export type Placed = { id: string; number: number; legacyId: bigint; taxMinor: bigint; lines: { id: string; variantId: string; quantity: number; unit: bigint; discount: bigint; tax: bigint }[] };
let seq = 0;

/**
 * An order made by the real checkout: Stripe's `completed` event, with the discount codes and the tax Stripe Tax quoted. `lineTax` is Stripe's tax of each cart line,
 * by variant id (the session's line list); only a schema that takes it onto the order lines (lane mq7f2) stores it there. `shippingTax` is the part of `tax` that
 * Stripe put on the shipping (the session's shipping_cost.amount_tax): the order keeps it in shipping_tax_minor.
 */
export async function placeOrder(w: OrderWorld, lines: { variant: { id: string; gid: string; title: string }; quantity: number }[], o: { codes?: string[]; tax?: number; lineTax?: Record<string, number>; shippingTax?: number } = {}): Promise<Placed> {
  const i = ++seq;
  const tax = o.tax ?? 0;
  if (tax) { await w.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId)); w.stripe.taxAmount = tax; }
  const email = `inv1buyer${i}@example.com`;
  const c = await beginCheckout(w.app as unknown as Hono, w.shop, w.stripe, lines, o.codes ?? [], email);
  const cartLines = c.checkout.lines as { lineId: string; variantId: string }[];
  const event = stripeEvent("checkout.session.completed", {
    ...sessionObject({
      checkoutId: c.checkout.id, orgId: w.shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor) + tax,
      email, paymentIntent: `pi_inv1_${i}`, ...(tax ? { tax: { amount: tax } } : {}),
    }),
    ...(o.shippingTax !== undefined ? { shipping_cost: { amount_subtotal: Number(c.checkout.shippingMinor), amount_tax: o.shippingTax } } : {}),
    ...(o.lineTax ? { line_items: { has_more: false, data: cartLines.map((l) => ({ metadata: { cart_line_id: l.lineId }, amount_tax: o.lineTax![l.variantId] ?? 0 })) } } : {}),
  });
  assert.equal((await deliver(w.app as unknown as Hono, w.shop.orgId, event)).status, 200);
  if (tax) { await w.db.update(shops).set({ taxMode: "none" }).where(eq(shops.orgId, w.shop.orgId)); w.stripe.taxAmount = 0; }
  const { rows: [order] } = await w.t.pool.query("select id, number, legacy_id, tax_minor from base.cm__orders where org_id = $1 and stripe_payment_intent_id = $2", [w.shop.orgId, `pi_inv1_${i}`]);
  const { rows } = await w.t.pool.query("select id, variant_id, quantity, unit_price_minor, discount_minor, tax_minor from base.cm__order_lines where org_id = $1 and order_id = $2 order by unit_price_minor desc, id", [w.shop.orgId, order.id]);
  return {
    id: order.id, number: order.number, legacyId: BigInt(order.legacy_id), taxMinor: BigInt(order.tax_minor),
    lines: rows.map((r) => ({ id: r.id, variantId: r.variant_id, quantity: r.quantity, unit: BigInt(r.unit_price_minor), discount: BigInt(r.discount_minor), tax: BigInt(r.tax_minor) })),
  };
}

/**
 * A refund row as a writer of line refunds would leave it. Its lines: [order line id, units, amount before tax, tax reversed on the line (needs db/0710)].
 * Planted by SQL: no write path of m1/v1 fills cm__refund_lines or cm__refunds.tax_minor.
 */
export async function plantRefund(w: OrderWorld, order: Placed, o: { status?: "succeeded" | "pending" | "failed"; amount?: bigint; tax?: bigint; lines?: [string, number, bigint, bigint?][] }) {
  const id = randomUUIDv7();
  const lines = o.lines ?? [];
  await w.t.pool.query("insert into base.cm__refunds (org_id, id, order_id, amount_minor, tax_minor, status) values ($1, $2, $3, $4, $5, $6)",
    [w.shop.orgId, id, order.id, String(o.amount ?? lines.reduce((n, l) => n + l[2] + (l[3] ?? 0n), 0n) + (o.tax ?? 0n)), String(o.tax ?? 0n), o.status ?? "succeeded"]);
  for (const [lineId, quantity, amount, lineTax] of lines) {
    if (lineTax === undefined) {
      await w.t.pool.query("insert into base.cm__refund_lines (org_id, refund_id, order_id, order_line_id, quantity, amount_minor) values ($1, $2, $3, $4, $5, $6)", [w.shop.orgId, id, order.id, lineId, quantity, String(amount)]);
    } else {
      await w.t.pool.query("insert into base.cm__refund_lines (org_id, refund_id, order_id, order_line_id, quantity, amount_minor, tax_minor) values ($1, $2, $3, $4, $5, $6, $7)", [w.shop.orgId, id, order.id, lineId, quantity, String(amount), String(lineTax)]);
    }
  }
  return id;
}

/** What one rule says about one order. */
export async function namedFor(w: OrderWorld, rule: string, order: { number: number }, sql?: string) {
  const rows = sql ? (await w.t.pool.query(sql)).rows as Violation[] : await checkInvariants(w.t.pool);
  return violationsFor(rows, rule, order);
}

export function violationsFor(rows: Violation[], rule: string, order: { number: number }) {
  return rows.filter((v) => v.invariant === rule && (v.ref === `#${order.number}` || v.ref.startsWith(`#${order.number} `)));
}

/** A return of `units` of an order line through the real routes: asked, approved, `receive` units received (default: all), and refunded through the return's own refund (`refund`: the amount, or true for all of it). */
export async function returnOf(w: OrderWorld, order: Placed, lineId: string, units: number, o: { receive?: number; refund?: boolean | number; decline?: boolean } = {}) {
  const asked: Json = (await w.ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: lineId, quantity: units, returnReason: "SIZE_TOO_LARGE" }] }, 201)).return;
  if (o.decline) { await w.ok("POST", `/returns/${asked.id}/decline`, { declineReason: "FINAL_SALE" }); return asked; }
  const approved: Json = (await w.ok("POST", `/returns/${asked.id}/approve`, {})).return;
  const receive = o.receive ?? units;
  if (receive) await w.ok("POST", `/returns/${asked.id}/receive`, { expectedVersion: approved.version, returnLineItems: [{ returnLineItemId: approved.returnLineItems[0].id, quantity: receive }] });
  if (o.refund) await w.ok("POST", `/returns/${asked.id}/refund`, typeof o.refund === "number" ? { amountMinor: o.refund } : {}, 201);
  return approved;
}

/** What Stripe does when a refund fails (the bank returned it): the webhook that marks the return's refund row failed, so the order has its money back. */
export async function failRefund(w: OrderWorld, refundRowId: string) {
  const { rows: [r] } = await w.t.pool.query("select r.stripe_refund_id, r.amount_minor, o.stripe_payment_intent_id as pi from base.cm__refunds r join base.cm__orders o on o.org_id = r.org_id and o.id = r.order_id where r.org_id = $1 and r.id = $2", [w.shop.orgId, refundRowId]);
  assert.ok(r?.stripe_refund_id, "the refund row has its Stripe refund");
  const event = stripeEvent("refund.failed", { id: r.stripe_refund_id, object: "refund", status: "failed", payment_intent: r.pi, amount: Number(r.amount_minor), currency: "cad", metadata: {} });
  assert.equal((await deliver(w.app as unknown as Hono, w.shop.orgId, event)).status, 200);
  const { rows: [after] } = await w.t.pool.query("select status from base.cm__refunds where org_id = $1 and id = $2", [w.shop.orgId, refundRowId]);
  assert.equal(after.status, "failed", "the webhook marked the refund failed");
}

/** An order edit through the real routes: one line to `quantity` units, the balance left to a person. Returns what the commit answered. */
export async function editQuantity(w: OrderWorld, order: Placed, lineId: string, quantity: number) {
  const started: Json = await w.ok("POST", `/orders/${order.number}/edit-sessions`, {}, 201);
  const session = started.calculatedOrder.id as string;
  await w.ok("PUT", `/edit-sessions/${session}/line-items/${lineId}/quantity`, { quantity });
  return (await w.ok("POST", `/edit-sessions/${session}/commit`, { collectBalance: "payment_link" }, 201)) as Json;
}

/** The older order edit, `POST orders/:order/edits` (cm.order.edit): one line to `quantity` units. */
export async function editByRoute(w: OrderWorld, order: Placed, lineId: string, quantity: number) {
  return (await w.ok("POST", `/orders/${order.number}/edits`, { by: "inv3", changes: [{ op: "set_quantity", lineId, quantity }] }, 201)) as Json;
}

/** The customer's payment of what an order edit left owed, through its payment link and Stripe's `completed` event: the order then holds the money a raised line's extra units cost (a refund goes back to where the money came from, so a payment taken by hand cannot be refunded here). `editId` is the commit's `orderEdit.id`, or the older route's `edit.id`. */
export async function payEdit(w: OrderWorld, editId: string) {
  type Fake = { params: { metadata?: Record<string, string>; line_items?: { price_data: { unit_amount: number } }[] } };
  const find = () => [...w.stripe.sessions.entries()].find(([, s]) => (s as unknown as Fake).params.metadata?.order_edit_id === editId) as [string, Fake] | undefined;
  if (!find()) { const made = await w.admin("POST", `/order-edits/${editId}/payment-link`, {}); assert.ok(made.status < 300, JSON.stringify(made.json)); }
  const [sessionId, session] = find()!;
  const event = stripeEvent("checkout.session.completed", {
    id: sessionId, object: "checkout.session", metadata: session.params.metadata, payment_status: "paid", status: "complete",
    amount_total: session.params.line_items![0].price_data.unit_amount, currency: "cad", payment_intent: `pi_inv3_edit_${++seq}`,
  });
  assert.equal((await deliver(w.app as unknown as Hono, w.shop.orgId, event)).status, 200);
}

/** The refund row (and request) of a return's own refund: the first Stripe leg has the request's id (src/orders/refund.ts). */
export async function ownRefundOf(w: OrderWorld, returnId: string) {
  const { rows: [request] } = await w.t.pool.query("select id from base.cm__gov_requests where org_id = $1 and action = 'cm.payment.refund' and params ->> 'returnId' = $2", [w.shop.orgId, returnId]);
  assert.ok(request, "the return's refund request exists");
  const { rows: [own] } = await w.t.pool.query("select id from base.cm__refunds where org_id = $1 and id = $2", [w.shop.orgId, request.id]);
  assert.ok(own, "the request's refund row exists");
  return { requestId: request.id as string, refundId: own.id as string };
}

/** A refund by amount through the real route (no lines): what a person does with the balance an edit left refundable. */
export const refundByAmount = (w: OrderWorld, order: Placed, amountMinor: number) => w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor, reason: "inv2" });
/** A refund by lines through the real route (the lane that writes refund lines, mq7f2): units of order lines, not restocked. */
export const refundByLines = (w: OrderWorld, order: Placed, items: [lineId: string, quantity: number][]) =>
  w.admin("POST", `/orders/${order.number}/refunds`, { refundLineItems: items.map(([lineItemId, quantity]) => ({ lineItemId, quantity, restockType: "NO_RESTOCK" })), reason: "inv2" });
