// MONEYFIX1 regression for VOUT1 scenario 5 (wave3/probes/vout1/s5.m1.test.ts): a shop could be set to a currency the checkout does not take, and then a
// draft order, an edit payment link or a refund sent Stripe the stored minor amount unchanged (ISK and UGX 1/100 of the price, MGA 100 times, while
// the order was marked paid). The scenario now stops at its first step: the settings write is refused, so the shop stays in its currency and the
// amount a merchant types reaches Stripe in that currency, as the same number of minor units.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { orderWorld, type Json, type OrderWorld } from "./test-support.ts";

describe("MONEYFIX1 (VOUT1 S5): a shop cannot be moved to a currency the checkout does not take", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("moneyfix1s5", { stockA: 10 }); });
  after(async () => { await w.done(); });

  // The price a merchant types in the admin, as the stored minor amount for that currency (Commerce's exponent: ISK/UGX 0, MGA 2, KWD 2 by default).
  const cases = [
    { code: "ISK", priceMinor: 5000 },
    { code: "UGX", priceMinor: 5000 },
    { code: "MGA", priceMinor: 500000 },
    { code: "KWD", priceMinor: 1000 },
  ];
  for (const c of cases) {
    test(`${c.code}: the settings write is refused, and a draft order's payment link is still in the shop's own currency`, async () => {
      const set = await w.admin("PATCH", "/settings", { commerce: { currency: c.code } });
      assert.equal(set.status, 422, JSON.stringify(set.json));
      assert.equal(set.json.userErrors[0].code, "UNSUPPORTED_CURRENCY");
      const shop = (await w.t.pool.query("select currency from base.cm__shops where org_id = $1", [w.shop.orgId])).rows[0];
      assert.equal(shop.currency.trim(), "CAD");

      const made = await w.admin("POST", "/draft-orders", { email: "buyer@example.com", lines: [{ title: "Custom item", quantity: 1, priceMinor: c.priceMinor, requiresShipping: false }] });
      assert.equal(made.status, 201, JSON.stringify(made.json));
      assert.equal(made.json.draftOrder.currency.trim(), "CAD");
      const d = made.json.draftOrder as Json;
      const before = w.stripe.sessions.size;
      const done = await w.admin("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version });
      assert.equal(done.status, 201, JSON.stringify(done.json));
      const session = [...w.stripe.sessions.entries()].slice(before).find(([, s]) => (s.params.metadata as Json | undefined)?.draft_order_id === d.id);
      assert.ok(session, "the draft order's payment link was made");
      const items = (session[1].params.line_items as Json[]).map((l) => ({ currency: l.price_data.currency, unit_amount: l.price_data.unit_amount, quantity: l.quantity }));
      assert.deepEqual(items, [{ currency: "cad", unit_amount: c.priceMinor, quantity: 1 }]);
    });
  }
});

describe("Stripe payment links for existing currencies", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("legacycurrency"); });
  after(async () => { await w.done(); });

  async function makeDraft(currency: string, priceMinor: number, discountMinor = 0) {
    await w.t.pool.query("update base.cm__shops set currency = $1 where org_id = $2", [currency, w.shop.orgId]);
    const { draftOrder } = await w.ok("POST", "/draft-orders", {
      email: "buyer@example.com",
      lines: [{ title: "Custom item", quantity: 1, priceMinor, requiresShipping: false }],
      discountMinor,
    }, 201);
    assert.equal(draftOrder.currency.trim(), currency);
    return draftOrder;
  }

  async function stageEdit(currency: string, priceMinor: number) {
    const draft = await makeDraft(currency, priceMinor);
    const { order, paymentUrl } = await w.ok("POST", `/draft-orders/${draft.id}/complete`, { expectedVersion: draft.version, paymentPending: true }, 201);
    assert.equal(paymentUrl, null);
    const { calculatedOrder } = await w.ok("POST", `/orders/${order.number}/edit-sessions`, {}, 201);
    const path = `/edit-sessions/${calculatedOrder.id}`;
    await w.ok("PUT", `${path}/line-items/${calculatedOrder.lines[0].id}/quantity`, { quantity: 2 });
    return path;
  }

  for (const { currency, priceMinor } of [
    { currency: "ISK", priceMinor: 5000 },
    { currency: "UGX", priceMinor: 5000 },
    { currency: "MGA", priceMinor: 500000 },
    { currency: "CAD", priceMinor: 5000 },
  ]) {
    function assertLink(res: { status: number; json: Json }, sessionsBefore: number, amount: number) {
      if (currency === "CAD") {
        assert.equal(res.status, 201);
        assert.equal(w.stripe.sessions.size, sessionsBefore + 1);
        const items = w.stripe.last().params.line_items as Json[];
        assert.deepEqual(items.map(({ price_data }) => [price_data.currency, price_data.unit_amount]), [["cad", amount]]);
      } else {
        assert.deepEqual({ status: res.status, sessionsCreated: w.stripe.sessions.size - sessionsBefore }, { status: 409, sessionsCreated: 0 });
        assert.match(res.json.error, new RegExp(`\\b${currency}\\b`));
      }
    }

    test(`${currency}: complete a draft with a Stripe link`, async () => {
      const draft = await makeDraft(currency, priceMinor, 100);
      const sessionsBefore = w.stripe.sessions.size;
      const couponsBefore = w.stripe.coupons.length;
      const res = await w.admin("POST", `/draft-orders/${draft.id}/complete`, { expectedVersion: draft.version });
      assertLink(res, sessionsBefore, priceMinor);
      if (currency !== "CAD") {
        assert.equal(w.stripe.coupons.length, couponsBefore);
        assert.equal((await w.ok("GET", `/draft-orders/${draft.id}`, undefined)).draftOrder.status, "open");
      }
    });

    test(`${currency}: send a payment link for a committed edit`, async () => {
      const path = await stageEdit(currency, priceMinor);
      const { orderEdit } = await w.ok("POST", `${path}/commit`, { collectBalance: "later" }, 201);
      const sessionsBefore = w.stripe.sessions.size;
      const res = await w.admin("POST", `/order-edits/${orderEdit.id}/payment-link`, {});
      assertLink(res, sessionsBefore, 2 * priceMinor);
    });

    test(`${currency}: commit an edit and request a payment link`, async () => {
      const path = await stageEdit(currency, priceMinor);
      const sessionsBefore = w.stripe.sessions.size;
      const res = await w.admin("POST", `${path}/commit`, { collectBalance: "payment_link" });
      assertLink(res, sessionsBefore, 2 * priceMinor);
      if (currency !== "CAD") {
        const later = await w.ok("POST", `${path}/commit`, { collectBalance: "later" }, 201);
        assert.equal(later.paymentUrl, null);
      }
    });
  }
});
