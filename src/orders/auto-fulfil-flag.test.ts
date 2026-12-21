// The order's attention flag tells the truth for as long as it is shown. "Automatic fulfilment did not run" is written when a fulfilment order refuses
// the automatic fulfilment (on hold, no stock) and goes the moment that fulfilment order is fulfilled by anyone (a person, the admin, a rerun) or the order is cancelled.
// Each test reads what a person reads: the admin order list, the reconciliation report and the shopper's status page, through the real routes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { reconcile } from "../checkout/reconcile.ts";
import { orderStatusLink } from "../customer/crypto.ts";
import { orderStatusRoutes } from "../customer/status.ts";
import { withSegment } from "./attention.ts";
import { orderWorld } from "./test-support.ts";
import type { OrderWorld } from "./test-support.ts";

const SECRET = "mq7b13-status-secret-not-a-secret";
const ROOT = "Automatic fulfilment did not run";

describe("withSegment: one helper for the segments of an attention flag", () => {
  test("replaces the segment a prefix names, never appends a second, and drops it for null", () => {
    const a = withSegment(null, "Dispute 1 ", "Dispute 1 open");
    assert.equal(a, "Dispute 1 open");
    assert.equal(withSegment(a, "Dispute 2 ", "Dispute 2 open"), "Dispute 1 open; Dispute 2 open");
    assert.equal(withSegment("Dispute 1 open; Dispute 2 open", "Dispute 1 ", "Dispute 1 lost"), "Dispute 1 lost; Dispute 2 open");
    assert.equal(withSegment("Dispute 1 open; Dispute 2 open", "Dispute 1 ", null), "Dispute 2 open");
    assert.equal(withSegment("Dispute 1 open", "Dispute 1 ", null), null);
  });
});

describe("the flag of an automatic fulfilment that did not run goes when it stops being true", () => {
  let w: OrderWorld;
  let second: string;
  before(async () => {
    w = await orderWorld("afflag");
    second = randomUUID();
    await w.t.pool.query("insert into base.cm__locations (org_id, id, name, is_default) values ($1, $2, 'Second warehouse', false)", [w.shop.orgId, second]);
  });
  after(async () => { await w.done(); });

  async function stock(first: number, other: number) {
    const q = (sql: string, args: unknown[]) => w.t.pool.query(sql, args);
    await q("insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand) values ($1, $2, $3, 0) on conflict do nothing", [w.shop.orgId, w.shop.A.id, second]);
    const rows = (await q("select location_id, on_hand, committed from base.cm__inventory_levels where org_id = $1 and variant_id = $2", [w.shop.orgId, w.shop.A.id])).rows;
    for (const row of rows) {
      const want = row.location_id === second ? other : first;
      await q("update base.cm__inventory_levels set on_hand = $4, committed = 0, reserved = 0 where org_id = $1 and variant_id = $2 and location_id = $3", [w.shop.orgId, w.shop.A.id, row.location_id, want]);
      if (want !== row.on_hand || row.committed !== 0) {
        await q("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, committed_delta, reason) values ($1, gen_random_uuid(), $2, $3, $4, $5, 'correction')",
          [w.shop.orgId, w.shop.A.id, row.location_id, want - row.on_hand, -row.committed]);
      }
    }
  }
  const fos = async (number: number) => ((await w.admin("GET", `/orders/${number}/fulfillment-orders`)).json.fulfillmentOrders as { id: string; locationId: string }[])
    .sort((a, b) => Number(b.locationId !== second) - Number(a.locationId !== second));
  const auto = async (autoFulfill: "ALL" | "NONE") => { await w.ok("PUT", "/order-risk-settings", { holdHighRiskOrders: false }); const cur = (await w.admin("GET", "/checkout-settings")).json; return w.admin("PATCH", "/checkout-settings", { autoFulfill, expectedVersion: cur.version }); };
  const row = async (id: string) => (await w.t.pool.query("select fulfillment_status, attention_reason, version from base.cm__orders where id = $1", [id])).rows[0] as { fulfillment_status: string; attention_reason: string | null; version: number };
  const segments = (reason: string | null) => (reason ? reason.split("; ") : []).filter((s) => s.startsWith(ROOT));

  /** What the three readers of the flag say about an order: the admin list, the reconciliation report, the shopper's page. */
  async function readers(id: string) {
    const list = (await w.admin("GET", "/orders")).json;
    const listed = (list.orders ?? list).find((o: { id: string }) => o.id === id);
    const [o] = (await w.t.pool.query("select org_id, legacy_id, status_link_epoch, attention_reason, number, currency, stripe_checkout_session_id, stripe_amount_total_minor, captured_minor, refunded_minor, financial_status, total_minor from base.cm__orders where id = $1", [id])).rows;
    const diffs = reconcile({ sessions: [], charges: [], orders: [{ number: o.number, currency: o.currency, stripeCheckoutSessionId: o.stripe_checkout_session_id, stripeAmountTotalMinor: BigInt(o.stripe_amount_total_minor ?? 0), capturedMinor: BigInt(o.captured_minor ?? 0), refundedMinor: BigInt(o.refunded_minor ?? 0), attentionReason: o.attention_reason, financialStatus: o.financial_status, totalMinor: BigInt(o.total_minor) } as never] })
      .filter((d) => d.kind === "attention");
    const now = new Date(w.c.clock.now);
    const app = orderStatusRoutes(w.db, { now: () => now, secret: SECRET, storefrontUrl: "https://shop.example" } as never);
    const page = await (await app.fetch(new Request(orderStatusLink("http://status.test", SECRET, { orgId: o.org_id, legacyId: o.legacy_id, statusLinkEpoch: o.status_link_epoch }, now)))).text();
    return { listed: listed?.attentionReason ?? null, reconcile: diffs.map((d) => d.detail), reviewing: page.includes("We are reviewing this order"), page };
  }

  /** An unpaid order of two units split over two locations, with the given fulfilment orders on hold, then paid with automatic fulfilment ALL. */
  async function heldOrder(heldAt: ("default" | "second")[]) {
    await stock(1, 1);
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }], { paid: false });
    const [atDefault, atSecond] = await fos(order.number);
    for (const fo of [heldAt.includes("default") ? atDefault : null, heldAt.includes("second") ? atSecond : null]) if (fo) await w.ok("POST", `/fulfillment-orders/${fo.id}/hold`, { reason: "other" }, 200);
    await auto("ALL");
    const [started] = (await w.t.pool.query("select stripe_checkout_session_id sid, stripe_payment_intent_id pi, checkout_id, total_minor from base.cm__orders where id = $1", [order.id])).rows;
    const settled = stripeEvent("checkout.session.async_payment_succeeded", sessionObject({ checkoutId: started.checkout_id, orgId: w.shop.orgId, sessionId: started.sid, amountTotal: Number(started.total_minor), paymentIntent: started.pi }));
    assert.equal((await deliver(w.app, w.shop.orgId, settled)).status, 200);
    return { order, atDefault, atSecond, settled };
  }

  test("a refused fulfilment order, fulfilled by hand later, takes its flag with it: admin list, reconciliation and the shopper's page", async () => {
    const { order, atSecond } = await heldOrder(["second"]);
    try {
      const flagged = await row(order.id);
      assert.equal(flagged.fulfillment_status, "partial");
      assert.equal(segments(flagged.attention_reason).length, 1, "the refusal is on the flag");
      const before = await readers(order.id);
      assert.match(before.listed ?? "", /Automatic fulfilment did not run/);
      assert.equal(before.reconcile.length, 1);
      // Staff release the hold with automatic fulfilment off (so a person ships it), then ship it.
      await auto("NONE");
      await w.ok("POST", `/fulfillment-orders/${atSecond.id}/release-hold`, {}, 200);
      assert.equal(segments((await row(order.id)).attention_reason).length, 1, "released, not yet fulfilled: still true");
      await w.ok("POST", `/orders/${order.number}/fulfillments`, { fulfillmentOrderId: atSecond.id }, 201);
      const done = await row(order.id);
      assert.equal(done.fulfillment_status, "fulfilled");
      assert.equal(done.attention_reason, null, "fulfilled: nothing needs attention");
      const { page: _page, ...after } = await readers(order.id);
      assert.deepEqual(after, { listed: null, reconcile: [], reviewing: false }, "the admin list, the reconciliation report and the shopper's page all agree");
      assert.deepEqual(await w.violations(), []);
    } finally { await auto("NONE"); }
  });

  test("the shopper's page does not say why, and a refusal alone does not put the order under review", async () => {
    const { order, settled } = await heldOrder(["second"]);
    try {
      const before = await readers(order.id);
      assert.equal(segments((await row(order.id)).attention_reason).length, 1);
      assert.equal(before.reviewing, false, "the refusal alone does not put the shopper's order under review: the reason is the staff's");
      assert.equal(before.page.includes(ROOT) || before.page.includes("on hold"), false, "and the page does not say it");
      // Another reason beside it does: the shopper is told it is being looked at, still without the reason.
      await w.t.pool.query("update base.cm__orders set attention_reason = attention_reason || '; Payment review' where id = $1", [order.id]);
      const beside = await readers(order.id);
      assert.equal(beside.reviewing, true);
      assert.equal(beside.page.includes(ROOT) || beside.page.includes("Payment review"), false);
      await w.t.pool.query("update base.cm__orders set attention_reason = split_part(attention_reason, '; Payment review', 1) where id = $1", [order.id]);
      // The same paid event again changes nothing: one segment.
      assert.equal((await deliver(w.app, w.shop.orgId, settled)).status, 200);
      assert.equal(segments((await row(order.id)).attention_reason).length, 1);
    } finally { await auto("NONE"); }
  });

  test("two refused fulfilment orders: shipping one takes only its own segment", async () => {
    const { order, atDefault, atSecond } = await heldOrder(["default", "second"]);
    try {
      const flagged = await row(order.id);
      assert.equal(flagged.fulfillment_status, "unfulfilled");
      assert.equal(segments(flagged.attention_reason).length, 2, "one segment per refused fulfilment order");
      await auto("NONE");
      await w.ok("POST", `/fulfillment-orders/${atDefault.id}/release-hold`, {}, 200);
      await w.ok("POST", `/orders/${order.number}/fulfillments`, { fulfillmentOrderId: atDefault.id }, 201);
      const mid = await row(order.id);
      assert.equal(mid.fulfillment_status, "partial");
      assert.equal(segments(mid.attention_reason).length, 1, "the other fulfilment order is still on hold: its segment stays");
      await w.ok("POST", `/fulfillment-orders/${atSecond.id}/release-hold`, {}, 200);
      await w.ok("POST", `/orders/${order.number}/fulfillments`, { fulfillmentOrderId: atSecond.id }, 201);
      assert.equal((await row(order.id)).attention_reason, null);
    } finally { await auto("NONE"); }
  });

  /** The order's own hold (a risk hold), set as a risk assessment would; ending it runs automatic fulfilment again, as it does for staff. */
  const holdOrder = async (id: string) => { await w.t.pool.query("update base.cm__orders set hold_reason = 'Payment review' where id = $1", [id]); };
  const endHold = (number: number) => w.ok("POST", `/orders/${number}/hold`, { resolution: "released", by: "mike", note: "checked" }, 200);

  test("automatic fulfilment run again replaces the segment of a fulfilment order that refuses for another reason, never a second one", async () => {
    const { order, atSecond } = await heldOrder(["second"]);
    try {
      const first = segments((await row(order.id)).attention_reason);
      assert.equal(first.length, 1);
      assert.match(first[0], /on hold/);
      // The hold ends but the fulfilment order is scheduled for tomorrow: the rerun refuses again, for a different reason.
      await w.t.pool.query("update base.cm__fulfillment_orders set fulfill_at = now() + interval '1 day' where id = $1", [atSecond.id]);
      await w.ok("POST", `/fulfillment-orders/${atSecond.id}/release-hold`, {}, 200);
      await holdOrder(order.id);
      await endHold(order.number);
      const again = await row(order.id);
      assert.equal(segments(again.attention_reason).length, 1, "one segment, not two");
      assert.match(again.attention_reason ?? "", /scheduled for/, "and it says the new reason");
      assert.doesNotMatch(again.attention_reason ?? "", /on hold/, "not the old one");
    } finally { await auto("NONE"); }
  });

  test("automatic fulfilment run again ships the fulfilment order whose hold ended, and the flag goes", async () => {
    const { order, atSecond } = await heldOrder(["second"]);
    try {
      assert.equal(segments((await row(order.id)).attention_reason).length, 1);
      await holdOrder(order.id);
      await w.ok("POST", `/fulfillment-orders/${atSecond.id}/release-hold`, {}, 200);
      await endHold(order.number);
      const done = await row(order.id);
      assert.equal(done.fulfillment_status, "fulfilled");
      assert.equal(done.attention_reason, null);
    } finally { await auto("NONE"); }
  });

  test("a fulfilment order whose hold staff release is shipped by the automatic fulfilment at once, and the flag goes", async () => {
    const { order, atSecond } = await heldOrder(["second"]);
    try {
      assert.equal(segments((await row(order.id)).attention_reason).length, 1);
      // Automatic fulfilment is still on: ending the hold runs it again for that fulfilment order, as ending the order's own hold does.
      await w.ok("POST", `/fulfillment-orders/${atSecond.id}/release-hold`, {}, 200);
      const done = await row(order.id);
      assert.equal(done.fulfillment_status, "fulfilled");
      assert.equal(done.attention_reason, null);
      const { page: _page, ...after } = await readers(order.id);
      assert.deepEqual(after, { listed: null, reconcile: [], reviewing: false });
    } finally { await auto("NONE"); }
  });

  test("the release does not ship an order that still waits for Stripe's risk outcome", async () => {
    const { order, atSecond } = await heldOrder(["second"]);
    try {
      // The shop holds high-risk orders and Stripe has not yet reported the charge: the payment itself would not have shipped yet, so neither does ending a fulfilment order's hold.
      await w.ok("PUT", "/order-risk-settings", { holdHighRiskOrders: true });
      await w.ok("POST", `/fulfillment-orders/${atSecond.id}/release-hold`, {}, 200);
      const waiting = await row(order.id);
      assert.equal(waiting.fulfillment_status, "partial", "the held fulfilment order is not shipped");
      assert.equal((await w.t.pool.query("select hold_reason from base.cm__orders where id = $1", [order.id])).rows[0].hold_reason, null);
    } finally { await auto("NONE"); }
  });

  test("an order ended by a hold that was refunded, which cancels it another way, says nothing about it either", async () => {
    const { order } = await heldOrder(["default", "second"]);
    try {
      assert.equal(segments((await row(order.id)).attention_reason).length, 2);
      await holdOrder(order.id);
      await w.t.pool.query("update base.cm__orders set refunded_minor = captured_minor where id = $1", [order.id]); // the money is back (the refund itself is Stripe's)
      await w.ok("POST", `/orders/${order.number}/hold`, { resolution: "refunded", by: "mike", note: "refunded in Stripe" }, 200);
      const gone = await row(order.id);
      assert.equal((await w.t.pool.query("select status from base.cm__orders where id = $1", [order.id])).rows[0].status, "cancelled");
      assert.equal(segments(gone.attention_reason).length, 0, "cancelled: it will not run");
    } finally { await auto("NONE"); }
  });

  test("an order cancelled with a refused fulfilment order says nothing about it", async () => {
    const { order } = await heldOrder(["default", "second"]);
    try {
      assert.equal(segments((await row(order.id)).attention_reason).length, 2);
      await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike" });
      const gone = await row(order.id);
      assert.equal(segments(gone.attention_reason).length, 0, "cancelled: it will not run");
      assert.deepEqual((await readers(order.id)).reconcile.filter((d) => d.includes(ROOT)), []);
    } finally { await auto("NONE"); }
  });
});
