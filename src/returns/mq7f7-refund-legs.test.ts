// FENCE1: a test marked skip sets up an exchange, or an item refund or return on an edited order (or an edit after one), which orders/fence.ts now refuses (409).
// They stay for the ledger lanes (B3 edits, B4 exchanges), which lift the fence. The refusals are tested in src/orders/fence.test.ts and fence-sequences.test.ts.
// A return refund that Stripe pays back from two payments counts for the whole of its amount. The first Stripe leg's row has the
// request's id and each later leg's row is named in the plan's allocation; the books counted only the first, so the rest of the return could be asked for
// again. Orders are made by the default checkout path; every step goes through the admin routes.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import { writeCart } from "../cart/cart.ts";
import { deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { codeHash, issueGiftCard } from "../giftcards/store.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { returnRefundClaims } from "../orders/return-refund-balance.ts";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

describe("a return refund paid from two payments is counted whole", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("f7legs", { stockA: 20 }); });
  after(async () => { await w.done(); });

  const detail = async (id: string) => (await w.ok("GET", `/returns/${id}`, undefined)) as Json;
  async function receiveAll(ret: Json) {
    const r = ((await detail(ret.id)).return ?? (await detail(ret.id))) as Json;
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: r.version, returnLineItems: r.returnLineItems.map((l: Json) => ({ returnLineItemId: l.id, quantity: l.quantity })) });
  }
  const lineOf = async (orderId: string, variantId: string) => (await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2 and variant_id = $3 and added_by_return_id is null and added_by_edit_id is null", [w.shop.orgId, orderId, variantId])).rows[0].id as string;
  const counted = async (order: Json) => (await returnRefundClaims(w.db, w.shop.orgId, order.id)).reduce((sum, c) => sum + c.amountMinor, 0n);
  const refundRows = async (order: Json) => (await w.t.pool.query("select amount_minor::int as amount, status from base.cm__refunds where order_id = $1 order by created_at, id", [order.id])).rows as { amount: number; status: string }[];
  const money = async (order: Json) => (await w.t.pool.query("select captured_minor::int as captured, refunded_minor::int as refunded from base.cm__orders where id = $1", [order.id])).rows[0] as { captured: number; refunded: number };
  const violations = async (order: Json) => formatViolations((await checkInvariants(w.t.pool)).filter((v) => v.ref === `#${order.number}`));
  test.skip("three B come back; an edit's payment link paid for an A: the refund is paid from two payments and the return has nothing left to ask", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 3 }]);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    // An edit adds an A, collected by payment link: a second payment on the order.
    const session = ((await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" }, 201)).calculatedOrder) as Json;
    await w.ok("POST", `/edit-sessions/${session.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    const committed = await w.ok("POST", `/edit-sessions/${session.id}/commit`, { collectBalance: "payment_link", by: "mike" }, 201);
    const link = [...w.stripe.sessions.entries()].find(([, s]) => (s.params.metadata as Json | undefined)?.order_edit_id === committed.orderEdit.id)!;
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", {
      id: link[0], object: "checkout.session", metadata: link[1].params.metadata, payment_status: "paid", status: "complete", amount_total: 2000, currency: "cad", payment_intent: "pi_f7legs_edit",
    }))).status, 200);
    assert.deepEqual(await money(order), { captured: 5500, refunded: 0 });

    const back = (await w.ok("POST", `/orders/${order.number}/returns/create`, { returnLineItems: [{ lineItemId: await lineOf(order.id, w.shop.B.id), quantity: 3, returnReason: "OTHER" }] }, 201)).return as Json;
    await receiveAll(back);
    const first = await w.admin("POST", `/returns/${back.id}/refund`, {});
    assert.equal(first.status, 201, JSON.stringify(first.json));
    assert.equal(first.json.refund.amountMinor, 3000);
    assert.ok((await refundRows(order)).length >= 2, "paid from the edit's payment and the order's own");
    assert.equal(await counted(order), 3000n, "every leg counts, not the first alone");

    assert.equal(String((await detail(back.id)).refund.refundableMinor), "0");
    const again = await w.admin("POST", `/returns/${back.id}/refund`, {});
    assert.equal(again.status, 409, JSON.stringify(again.json));
    assert.equal(await violations(order), "");
  });

  test.skip("an exchange balance paid, then a plain return of the other item: its refund is paid from two payments and counts whole", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }]);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const upgrade = (await w.ok("POST", `/orders/${order.number}/returns/create`, {
      returnLineItems: [{ lineItemId: await lineOf(order.id, w.shop.B.id), quantity: 1, returnReason: "OTHER" }], exchangeLineItems: [{ variantId: w.shop.A.id, quantity: 1 }],
    }, 201)).return as Json;
    const s = (await w.ok("POST", `/returns/${upgrade.id}/settle`, { mode: "payment_link" }, 201)).settlement as Json;
    assert.equal(s.amountMinor, "1000");
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", {
      id: s.stripeCheckoutSessionId, object: "checkout.session", payment_status: "paid", amount_total: 1000, currency: "cad", payment_intent: "pi_f7legs_exch",
      metadata: { org_id: w.shop.orgId, order_id: order.id, return_id: upgrade.id, return_settlement_id: s.id },
    }))).status, 200);
    await receiveAll(upgrade);
    const plain = (await w.ok("POST", `/orders/${order.number}/returns/create`, { returnLineItems: [{ lineItemId: await lineOf(order.id, w.shop.A.id), quantity: 1, returnReason: "OTHER" }] }, 201)).return as Json;
    // The placed A is the only line of that variant at this point (the exchange's A has not shipped, so it cannot be returned).
    await receiveAll(plain);
    const res = await w.admin("POST", `/returns/${plain.id}/refund`, {});
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(res.json.refund.amountMinor, 2000);
    assert.equal(await counted(order), 2000n);
    const again = await w.admin("POST", `/returns/${plain.id}/refund`, {});
    assert.equal(again.status, 409, JSON.stringify(again.json));
    assert.ok((await refundRows(order)).reduce((n, r) => n + r.amount, 0) <= 2000);
  });

  test("a gift card and a card paid the order: the refund is the gift share and the card share, and both count", async () => {
    const code = "F7LEGSGIFT000001";
    await w.t.db.transaction((tx) => issueGiftCard(tx, w.shop.orgId, { initialMinor: 500, currency: "CAD", codeSha256: codeHash(code), lastCharacters: "0001", expiresAt: null, note: null }, "test", randomUUID()));
    const { cart } = await writeCart(w.shop.ctx, { kind: "create", input: { lines: [{ merchandiseId: w.shop.A.gid, quantity: 1 }], giftCardCodes: [code] } });
    assert.ok(cart);
    assert.ok([200, 303].includes((await w.app.request(`/checkout/${cart.credentials.token}?key=${cart.credentials.key}`)).status));
    const { rows: [checkout] } = await w.t.pool.query("select id, stripe_session_id, total_minor::int as total, gift_card_minor::int as gift from base.cm__checkouts where org_id = $1 and cart_id = $2", [w.shop.orgId, cart.cart.id]);
    assert.equal(checkout.gift, 500);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: checkout.id, orgId: w.shop.orgId, sessionId: checkout.stripe_session_id, amountTotal: checkout.total - checkout.gift, paymentIntent: "pi_f7legs_gift",
    })))).status, 200);
    const { rows: [order] } = await w.t.pool.query("select id, number from base.cm__orders where org_id = $1 and stripe_payment_intent_id = 'pi_f7legs_gift'", [w.shop.orgId]);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const back = (await w.ok("POST", `/orders/${order.number}/returns/create`, { returnLineItems: [{ lineItemId: await lineOf(order.id, w.shop.A.id), quantity: 1, returnReason: "OTHER" }] }, 201)).return as Json;
    await receiveAll(back);
    const res = await w.admin("POST", `/returns/${back.id}/refund`, {});
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(res.json.refund.amountMinor, 2000);
    assert.equal(await counted(order), 2000n, "the gift card's 5.00 and the card's 15.00");
    assert.equal((await w.admin("POST", `/returns/${back.id}/refund`, {})).status, 409);
  });
});
