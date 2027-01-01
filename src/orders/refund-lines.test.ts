// Behavior tests for line-item refunds with restock outside returns (Shopify refundCreate / RefundInput)
// and read-only suggestedRefund previews against a real Postgres, checking money and stock invariants after every scenario.
import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { adminRoutes } from "../admin/routes.ts";
import { adminGid, derivedLegacyId } from "../admin-graphql/gids.ts";
import { adminGraphqlRoutes } from "../admin-graphql/routes.ts";
import { writeCart } from "../cart/cart.ts";
import { checkoutRoutes } from "../checkout/routes.ts";
import { beginCheckout, deliver, fakeDeps, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import {
  customers, giftCards, govRequests, inventoryAdjustments, inventoryLevels, locations, orderLines,
  orders, paymentTransactions, refundLines, refundPlans, refunds, shops, variants,
} from "../db/schema.ts";
import { deliverEmails, settleBackgroundEmails } from "../email/deliver.ts";
import { EVENT_CATALOGUE } from "../events/catalogue.ts";
import { problems } from "../events/schema.ts";
import { renderPayload } from "../events/shopify/render.ts";
import { codeHash, disableGiftCard, issueGiftCard, lockCard } from "../giftcards/store.ts";
import { createKey } from "../governance/keys.ts";
import { runtimeFor } from "../governance/runtime.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import { API_VERSION } from "../http/api-version.ts";
import { onServerError } from "../ops/http.ts";
import { ADMIN_TOKEN, assertNumericIds, orderWorld } from "./test-support.ts";
import type { Json, OrderWorld } from "./test-support.ts";

describe("line-item refunds and suggestedRefund", () => {
  let w: OrderWorld;
  let agentKey: string;
  let staff2Key: string;
  let ownerKey: string;
  let secondLocationId: string;
  let inactiveLocationId: string;

  before(async () => {
    w = await orderWorld("reflines", { stockA: 100 });
    const owner = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Olive Owner" });
    const staff = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sam Staff" });
    const staff2 = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sue Staff" });
    const agent = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "Refund Bot", onBehalfOf: staff.id });
    ownerKey = owner.key;
    staff2Key = staff2.key;
    agentKey = agent.key;

    secondLocationId = randomUUIDv7();
    inactiveLocationId = randomUUIDv7();
    await w.t.db.insert(locations).values([
      { orgId: w.shop.orgId, id: secondLocationId, name: "East Warehouse", isDefault: false, active: true },
      { orgId: w.shop.orgId, id: inactiveLocationId, name: "Closed Warehouse", isDefault: false, active: false },
    ]);
  });

  after(async () => { await settleBackgroundEmails(); await w.done(); });

  const call = async (method: string, path: string, body?: unknown, opts: { token?: string; key?: string; headers?: Record<string, string> } = {}) => {
    const auth = opts.token ?? ADMIN_TOKEN;
    const headers: Record<string, string> = {
      authorization: `Bearer ${auth}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(opts.key ? { "idempotency-key": opts.key } : {}),
      ...(opts.headers ?? {}),
    };
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Json, request: res.headers.get("x-governance-request") };
  };

  const detail = async (n: number) => (await w.admin("GET", `/orders/${n}`)).json;
  const lineOf = async (orderId: string, variantId: string) =>
    (await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2 and variant_id = $3 order by id limit 1", [w.shop.orgId, orderId, variantId])).rows[0].id as string;
  const levelAt = async (variantId: string, locationId: string = w.shop.locationId) =>
    (await w.t.pool.query("select on_hand, committed, reserved from base.cm__inventory_levels where org_id = $1 and variant_id = $2 and location_id = $3", [w.shop.orgId, variantId, locationId])).rows[0] as { on_hand: number; committed: number; reserved: number } | undefined;

  let seq = 0;
  async function placeWith(
    lines: { variant: { id: string; gid: string; title: string }; quantity: number }[],
    opts: { codes?: string[]; giftCardCodes?: string[]; taxMinor?: number; shippingTaxMinor?: number; itemTaxes?: Record<string, number>; email?: string } = {},
  ) {
    const i = ++seq;
    const email = opts.email ?? `refline${i}@example.com`;
    if (opts.giftCardCodes?.length) {
      const { cart, userErrors } = await writeCart(w.shop.ctx, {
        kind: "create",
        input: {
          lines: lines.map((l) => ({ merchandiseId: l.variant.gid, quantity: l.quantity })),
          discountCodes: opts.codes ?? [],
          giftCardCodes: opts.giftCardCodes,
          buyerIdentity: { email },
        },
      });
      assert.ok(cart, JSON.stringify(userErrors));
      const start = await w.app.request(`/checkout/${cart.credentials.token}?key=${cart.credentials.key}`);
      assert.ok([200, 303].includes(start.status));
      const session = w.stripe.last();
      const [ck] = (await w.t.pool.query("select id, total_minor, gift_card_minor from base.cm__checkouts where id = $1", [session.key])).rows;
      const due = Number(BigInt(ck.total_minor) - BigInt(ck.gift_card_minor));
      const pi = due > 0 ? `pi_refline_gc_${i}` : null;
      const ev = stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: ck.id, orgId: w.shop.orgId, sessionId: session.id, amountTotal: due,
        paymentIntent: pi, paymentStatus: due > 0 ? "paid" : "no_payment_required", email,
      }));
      assert.equal((await deliver(w.app, w.shop.orgId, ev)).status, 200);
      const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, ck.id)));
      return order;
    }

    if (opts.taxMinor !== undefined) {
      await w.t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    }
    try {
      const started = await beginCheckout(w.app, w.shop, w.stripe, lines, opts.codes ?? [], email);
      const tax = opts.taxMinor ?? 0;
      const sessionObj = {
        ...sessionObject({
          checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId,
          amountTotal: Number(started.checkout.totalMinor) + tax,
          paymentStatus: "paid", email, paymentIntent: `pi_refline_${i}`,
        }),
        ...(opts.itemTaxes ? {
          line_items: { has_more: false, data: started.session.params.line_items!.map((item) => ({
            metadata: item.metadata, amount_tax: opts.itemTaxes![String(item.price_data!.product_data!.metadata!.variant_id)],
          })).reverse() },
        } : {}),
        ...(opts.shippingTaxMinor !== undefined ? { shipping_cost: { amount_subtotal: Number(started.checkout.shippingMinor), amount_tax: opts.shippingTaxMinor } } : {}),
        ...(opts.taxMinor !== undefined ? { total_details: { amount_tax: tax }, automatic_tax: { enabled: true, status: "complete" } } : {}),
      };
      assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", sessionObj))).status, 200);
      const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));
      return order;
    } finally {
      if (opts.taxMinor !== undefined) {
        await w.t.db.update(shops).set({ taxMode: "none" }).where(eq(shops.orgId, w.shop.orgId));
      }
    }
  }

  test("checkout retains charged shipping tax, including zero", async () => {
    for (const shippingTaxMinor of [0, 7]) {
      const order = await placeWith([{ variant: w.shop.B, quantity: 1 }], { taxMinor: 100, shippingTaxMinor });
      const preview = await call("GET", `/orders/${order.number}/refunds/suggest?refundShipping=true`);
      assert.equal(preview.status, 200);
      assert.equal(preview.json.suggestedRefund.shipping.taxMinor, String(shippingTaxMinor));
      const merchandise = await call("POST", `/orders/${order.number}/refunds/suggest`, {
        refundLineItems: [{ lineItemId: await lineOf(order.id, w.shop.B.id), quantity: 1 }],
      });
      assert.equal(merchandise.status, 200);
      assert.equal(merchandise.json.suggestedRefund.totalTaxMinor, String(100 - shippingTaxMinor));
    }
  });

  test("expanded checkout items retain the provider's tax for each merchandise line", async () => {
    const order = await placeWith([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }], {
      taxMinor: 100, itemTaxes: { [w.shop.A.id]: 98, [w.shop.B.id]: 0 },
    });
    for (const [variantId, tax] of [[w.shop.A.id, "98"], [w.shop.B.id, "0"]]) {
      const preview = await call("POST", `/orders/${order.number}/refunds/suggest`, {
        refundLineItems: [{ lineItemId: await lineOf(order.id, variantId), quantity: 1 }],
      });
      assert.equal(preview.status, 200);
      assert.equal(preview.json.suggestedRefund.totalTaxMinor, tax);
    }
    const shipping = await call("GET", `/orders/${order.number}/refunds/suggest?refundShipping=true`);
    assert.equal(shipping.json.suggestedRefund.shipping.taxMinor, "2");
  });

  test("suggestedRefund preview (GET and POST): empty summary, line subtotals, shipping, cumulative rounding, order-level Stripe Tax, and line-level tax", async () => {
    // Order with 3 units of B (10.00 each = 30.00), 10% off SAVE10 => 27.00 + 5.00 shipping = 32.00, plus 1.00 Stripe Tax => 33.00 total.
    const order = await placeWith([{ variant: w.shop.B, quantity: 3 }], { codes: ["SAVE10"], taxMinor: 100, shippingTaxMinor: 16 });
    assert.deepEqual([order.subtotalMinor, order.discountMinor, order.shippingMinor, order.taxMinor, order.totalMinor], [3000n, 300n, 500n, 100n, 3300n]);
    const lineB = await lineOf(order.id, w.shop.B.id);
    const [saleTx] = await w.t.db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, w.shop.orgId), eq(paymentTransactions.orderId, order.id), eq(paymentTransactions.kind, "sale")));

    // Empty GET and empty POST return max refundable summary without touching DB.
    const beforeGov = (await w.t.db.select().from(govRequests).where(eq(govRequests.orgId, w.shop.orgId))).length;
    const emptyGet = await call("GET", `/orders/${order.number}/refunds/suggest`);
    assert.equal(emptyGet.status, 200, JSON.stringify(emptyGet.json));
    assert.deepEqual(emptyGet.json.suggestedRefund, {
      currency: "CAD", amountMinor: "0", subtotalMinor: "0", totalTaxMinor: "0", maximumRefundableMinor: "3300",
      shipping: { amountMinor: "0", taxMinor: "0", maximumRefundableMinor: "500" },
      refundLineItems: [], suggestedTransactions: [],
    });
    const emptyPost = await call("POST", `/orders/${order.number}/refunds/suggest`, {});
    assert.equal(emptyPost.status, 200);
    assert.deepEqual(emptyPost.json, emptyGet.json);

    // GET with shipping query params (full and partial)
    const shipGetFull = await call("GET", `/orders/${order.number}/refunds/suggest?refundShipping=true`);
    assert.equal(shipGetFull.status, 200);
    assert.equal(shipGetFull.json.suggestedRefund.shipping.amountMinor, "500");
    // The provider charged 16 tax on shipping.
    assert.equal(shipGetFull.json.suggestedRefund.shipping.taxMinor, "16");
    assert.equal(shipGetFull.json.suggestedRefund.amountMinor, "516");
    assert.deepEqual(shipGetFull.json.suggestedRefund.suggestedTransactions, [{
      kind: "REFUND", gateway: "stripe", parentTransactionId: saleTx.id, amountMinor: "516", maximumRefundableMinor: "3300",
    }]);

    const shipGetPartial = await call("GET", `/orders/${order.number}/refunds/suggest?shippingAmount=2.50`);
    assert.equal(shipGetPartial.status, 200);
    assert.equal(shipGetPartial.json.suggestedRefund.shipping.amountMinor, "250");

    // POST suggest for 1 unit + shipping: verifies restockable, resolved locationId, tax proration
    const oneUnitSuggest = await call("POST", `/orders/${order.number}/refunds/suggest`, {
      refundLineItems: [{ lineItemId: lineB, quantity: 1, restockType: "CANCEL" }],
      shipping: { amountMinor: 250 },
    });
    assert.equal(oneUnitSuggest.status, 200, JSON.stringify(oneUnitSuggest.json));
    assert.equal(oneUnitSuggest.json.suggestedRefund.subtotalMinor, "900");
    assert.equal(oneUnitSuggest.json.suggestedRefund.refundLineItems[0].restockable, true);
    assert.equal(oneUnitSuggest.json.suggestedRefund.refundLineItems[0].locationId, w.shop.locationId);
    // Read-only: zero governance rows or refund rows created
    assert.equal((await w.t.db.select().from(govRequests).where(eq(govRequests.orgId, w.shop.orgId))).length, beforeGov);
    assert.equal((await w.t.db.select().from(refunds).where(eq(refunds.orderId, order.id))).length, 0);

    // Each of the three units carries 28 merchandise tax. Shipping carries the other 16.
    const r1 = await call("POST", `/orders/${order.number}/refunds`, { refundLineItems: [{ lineItemId: lineB, quantity: 1, restockType: "NO_RESTOCK" }] });
    assert.equal(r1.status, 201, JSON.stringify(r1.json));
    assert.deepEqual([r1.json.refund.amountMinor, r1.json.refund.taxMinor], [928, "28"]);
    const r2 = await call("POST", `/orders/${order.number}/refunds`, { refundLineItems: [{ lineItemId: lineB, quantity: 1, restockType: "NO_RESTOCK" }] });
    assert.equal(r2.status, 201, JSON.stringify(r2.json));
    assert.deepEqual([r2.json.refund.amountMinor, r2.json.refund.taxMinor], [928, "28"]);
    const r3 = await call("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineB, quantity: 1, restockType: "NO_RESTOCK" }],
      shipping: { fullRefund: true },
    });
    assert.equal(r3.status, 201, JSON.stringify(r3.json));
    assert.deepEqual([r3.json.refund.amountMinor, r3.json.refund.shippingMinor, r3.json.refund.taxMinor], [1444, "500", "44"]);
    assert.equal(r1.json.refund.amountMinor + r2.json.refund.amountMinor + r3.json.refund.amountMinor, 3300);
    assert.equal((await detail(order.number)).order.financialStatus, "refunded");

    // Cumulative rounding on non-divisible line net (2900 across 3 units -> 967 + 966 + 967 = 2900) AND line-level tax (100 on line + 50 on shipping = 150 total tax).
    const customerId = randomUUIDv7();
    const orderId = randomUUIDv7();
    const lineId = randomUUIDv7();
    const saleId = randomUUIDv7();
    const [{ num: lineTaxOrderNum }] = (await w.t.pool.query(
      "update base.cm__shop_counters set next_order_number = next_order_number + 1 where org_id = $1 returning next_order_number - 1 as num",
      [w.shop.orgId],
    )).rows as { num: number }[];
    await w.t.db.insert(customers).values({ orgId: w.shop.orgId, id: customerId, legacyId: 9_800_000_001n, email: "linetax@example.com" });
    await w.t.db.insert(orders).values({
      orgId: w.shop.orgId, id: orderId, legacyId: 9_800_000_002n, number: lineTaxOrderNum, checkoutId: null, customerId, email: "linetax@example.com", currency: "CAD",
      subtotalMinor: 3000n, discountMinor: 100n, shippingMinor: 500n, taxMinor: 150n, totalMinor: 3550n,
      stripeAmountTotalMinor: 3550n, capturedMinor: 3550n, financialStatus: "paid",
      stripeCheckoutSessionId: "cs_linetax_1", stripePaymentIntentId: "pi_linetax_1", placedAt: new Date(),
    });
    await w.t.db.insert(orderLines).values({
      orgId: w.shop.orgId, id: lineId, orderId, variantId: null, productId: null, productTitle: "Custom", variantTitle: "Default Title",
      quantity: 3, unitPriceMinor: 1000n, discountMinor: 100n, taxMinor: 100n, requiresShipping: true,
    });
    await w.t.db.insert(paymentTransactions).values({
      orgId: w.shop.orgId, id: saleId, orderId, kind: "sale", status: "succeeded", provider: "stripe",
      amountMinor: 3550n, currency: "CAD", stripeObjectId: "pi_linetax_1", providerEventId: "ev_linetax_1",
    });
    // Also insert the order discount row so order_discounts_add_up invariant holds!
    await w.t.pool.query(
      "insert into base.cm__order_discounts (org_id, id, order_id, code, kind, amount_minor) values ($1, $2, $3, 'ADJ', 'fixed_amount', 100)",
      [w.shop.orgId, randomUUIDv7(), orderId],
    );

    const subs: string[] = [];
    const taxes: string[] = [];
    for (let k = 0; k < 3; k++) {
      const sug = await call("POST", `/orders/${lineTaxOrderNum}/refunds/suggest`, { refundLineItems: [{ lineItemId: lineId, quantity: 1 }] });
      assert.equal(sug.status, 200);
      assert.equal(sug.json.suggestedRefund.refundLineItems[0].restockable, false, "custom line item is not restockable");
      subs.push(sug.json.suggestedRefund.subtotalMinor);
      taxes.push(sug.json.suggestedRefund.totalTaxMinor);
      const ref = await call("POST", `/orders/${lineTaxOrderNum}/refunds`, { refundLineItems: [{ lineItemId: lineId, quantity: 1 }] });
      assert.equal(ref.status, 201, JSON.stringify(ref.json));
    }
    assert.deepEqual(subs, ["967", "966", "967"], "cumulative half-up sums to exact 2900");
    assert.deepEqual(taxes, ["33", "34", "33"], "line tax cumulative half-up sums to exact 100");
    // Remaining order tax (150 - 100 = 50) prorates across shipping: half shipping (250) -> 25 tax, other half -> 25 tax.
    const ship1 = await call("POST", `/orders/${lineTaxOrderNum}/refunds/suggest`, { shipping: { amount: "2.50" } });
    assert.deepEqual([ship1.json.suggestedRefund.shipping.amountMinor, ship1.json.suggestedRefund.shipping.taxMinor, ship1.json.suggestedRefund.amountMinor], ["250", "25", "275"]);
    assert.equal((await call("POST", `/orders/${lineTaxOrderNum}/refunds`, { shipping: { amount: "2.50" } })).status, 201);
    const ship2 = await call("POST", `/orders/${lineTaxOrderNum}/refunds`, { shipping: { fullRefund: true } });
    assert.equal(ship2.status, 201);
    assert.deepEqual([ship2.json.refund.shippingMinor, ship2.json.refund.taxMinor, ship2.json.refund.amountMinor], ["250", "25", 275]);
    assert.equal((await detail(lineTaxOrderNum)).order.financialStatus, "refunded");
    assert.deepEqual(await w.violations(), []);
  });

  test("suggestedRefund suggestedTransactions follow exact tender order (active gift card -> Stripe -> replacement gift card)", async () => {
    // Active gift card (1000) + Stripe (500) on a 1500 order (1x B = 1000 + 500 shipping)
    const gc1 = await withTx(w.t.db, (tx) => issueGiftCard(tx, w.shop.orgId, {
      initialMinor: 1000, currency: "CAD", codeSha256: codeHash("SUGGESTCARD00001"), lastCharacters: "0001", expiresAt: null, note: null,
    }, "test", randomUUIDv7()));
    const order = await placeWith([{ variant: w.shop.B, quantity: 1 }], { giftCardCodes: ["SUGGESTCARD00001"] });
    const lineB = await lineOf(order.id, w.shop.B.id);
    const txs = await w.t.db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, w.shop.orgId), eq(paymentTransactions.orderId, order.id)));
    const gcSale = txs.find((t) => t.provider === "gift_card" && t.kind === "sale")!;
    const stripeSale = txs.find((t) => t.provider === "stripe" && t.kind === "sale")!;

    const fullSug = await call("POST", `/orders/${order.number}/refunds/suggest`, {
      refundLineItems: [{ lineItemId: lineB, quantity: 1 }],
      shipping: { fullRefund: true },
    });
    assert.equal(fullSug.status, 200);
    assert.deepEqual(fullSug.json.suggestedRefund.suggestedTransactions, [
      { kind: "REFUND", gateway: "gift_card", parentTransactionId: gcSale.id, giftCardId: gc1.card.id, amountMinor: "1000", maximumRefundableMinor: "1000" },
      { kind: "REFUND", gateway: "stripe", parentTransactionId: stripeSale.id, amountMinor: "500", maximumRefundableMinor: "500" },
    ]);

    // Now disable the gift card: Stripe absorbs up to 500 first, remainder (1000) goes to replacement_gift_card!
    await withTx(w.t.db, async (tx) => disableGiftCard(tx, w.shop.orgId, gc1.card.id, (await lockCard(tx, w.shop.orgId, gc1.card.id)).version));
    const disabledSug = await call("POST", `/orders/${order.number}/refunds/suggest`, {
      refundLineItems: [{ lineItemId: lineB, quantity: 1 }],
      shipping: { fullRefund: true },
    });
    assert.equal(disabledSug.status, 200);
    assert.deepEqual(disabledSug.json.suggestedRefund.suggestedTransactions, [
      { kind: "REFUND", gateway: "stripe", parentTransactionId: stripeSale.id, amountMinor: "500", maximumRefundableMinor: "500" },
      { kind: "REFUND", gateway: "replacement_gift_card", parentTransactionId: gcSale.id, amountMinor: "1000", maximumRefundableMinor: "1000" },
    ]);
    assert.deepEqual(await w.violations(), []);
  });

  test("split-tender (gift card + Stripe) line + shipping + tax refund distributes shippingMinor and taxMinor across rows cleanly and recovers from timeout_before", async () => {
    // 1x B (10.00) + 5.00 shipping + 1.50 Stripe Tax = 16.50 total; paid 10.00 by gift card + 6.50 by Stripe
    await withTx(w.t.db, (tx) => issueGiftCard(tx, w.shop.orgId, {
      initialMinor: 1000, currency: "CAD", codeSha256: codeHash("SPLITCARD0000001"), lastCharacters: "0001", expiresAt: null, note: null,
    }, "test", randomUUIDv7()));
    await w.t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    w.stripe.taxAmount = 150;
    const calculateTax = w.stripe.calculateTax.bind(w.stripe);
    w.stripe.calculateTax = async (params) => ({
      ...await calculateTax(params), shipping_cost: { amount_tax: 19 },
      line_items: { has_more: false, data: [{ reference: params.line_items![0].reference, amount_tax: 131 }] },
    });
    let order: typeof orders.$inferSelect;
    try {
      const { cart, userErrors } = await writeCart(w.shop.ctx, {
        kind: "create",
        input: {
          lines: [{ merchandiseId: w.shop.B.gid, quantity: 1 }],
          giftCardCodes: ["SPLITCARD0000001"],
          buyerIdentity: {
            email: "split@example.com",
            deliveryAddressPreferences: [{ deliveryAddress: { country: "Canada", address1: "1 Main", city: "Ottawa", province: "ON", zip: "K1A 0B1" } }],
          },
        },
      });
      assert.ok(cart, JSON.stringify(userErrors));
      const start = await w.app.request(`/checkout/${cart.credentials.token}?key=${cart.credentials.key}`);
      assert.ok([200, 303].includes(start.status));
      const session = w.stripe.last();
      const [ck] = (await w.t.pool.query("select id, total_minor, gift_card_minor from base.cm__checkouts where id = $1", [session.key])).rows;
      const due = Number(BigInt(ck.total_minor) - BigInt(ck.gift_card_minor));
      assert.equal(due, 650);
      const ev = stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: ck.id, orgId: w.shop.orgId, sessionId: session.id, amountTotal: due,
        paymentIntent: "pi_refline_split_1", paymentStatus: "paid", email: "split@example.com",
      }));
      assert.equal((await deliver(w.app, w.shop.orgId, ev)).status, 200);
      [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, ck.id)));
    } finally {
      await w.t.db.update(shops).set({ taxMode: "none" }).where(eq(shops.orgId, w.shop.orgId));
      w.stripe.taxAmount = 0;
      w.stripe.calculateTax = calculateTax;
    }

    const lineB = await lineOf(order.id, w.shop.B.id);
    const beforeB = (await levelAt(w.shop.B.id))!;
    const key = `split-timeout-before-${randomUUID()}`;
    const body = {
      refundLineItems: [{ lineItemId: lineB, quantity: 1, restockType: "CANCEL" }],
      shipping: { fullRefund: true },
      note: "Split tender full refund",
    };

    // Simulate timeout_before: gift card credits commit, Stripe share stays pending, stock untouched
    w.stripe.refundFault = "timeout_before";
    const first = await call("POST", `/orders/${order.number}/refunds`, body, { key });
    assert.equal(first.status, 502);
    assert.deepEqual(await levelAt(w.shop.B.id), beforeB);
    assert.deepEqual(await w.violations(), []);

    // Retry with same Idempotency-Key completes Stripe share and restocks ONCE
    const done = await call("POST", `/orders/${order.number}/refunds`, body, { key });
    assert.equal(done.status, 201, JSON.stringify(done.json));
    assert.deepEqual([done.json.refund.amountMinor, done.json.refund.shippingMinor, done.json.refund.taxMinor], [1650, "500", "150"]);
    assert.equal(done.json.shipping.taxMinor, "19");
    assert.equal(done.json.refundLineItems[0].taxMinor, "131");
    assert.equal((await levelAt(w.shop.B.id))!.committed, beforeB.committed - 1);

    // Every cm__refunds row satisfies shipping_minor + tax_minor <= amount_minor, and sums match 500 + 150 exactly
    const rows = await w.t.db.select().from(refunds).where(and(eq(refunds.orgId, w.shop.orgId), eq(refunds.orderId, order.id)));
    assert.equal(rows.length, 2);
    for (const r of rows) assert.ok(r.shippingMinor + r.taxMinor <= r.amountMinor);
    assert.equal(rows.reduce((s, r) => s + r.shippingMinor, 0n), 500n);
    assert.equal(rows.reduce((s, r) => s + r.taxMinor, 0n), 150n);
    assert.equal(rows.reduce((s, r) => s + r.amountMinor, 0n), 1650n);
    assert.deepEqual(await w.violations(), []);
  });

  test("CANCEL restock releases committed stock, updates fulfillmentStatus, blocks double cancel/fulfill/edit-below, and rejects fulfilled lines or cancelled orders", async () => {
    const order = await placeWith([{ variant: w.shop.A, quantity: 3 }]);
    const lineA = await lineOf(order.id, w.shop.A.id);
    // Fulfill 1 of 3 units -> partial (committed decreased by 1, on_hand decreased by 1)
    await w.ok("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: lineA, quantity: 1 }] }, 201);
    assert.equal((await detail(order.number)).order.fulfillmentStatus, "partial");

    // Refuses CANCEL of 3 units (only 2 unfulfilled)
    assert.equal((await call("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineA, quantity: 3, restockType: "CANCEL" }],
    })).status, 409);

    // Refuses unknown / inactive / mismatched locationId on CANCEL
    assert.equal((await call("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineA, quantity: 1, restockType: "CANCEL", locationId: randomUUID() }],
    })).status, 404);
    assert.equal((await call("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineA, quantity: 1, restockType: "CANCEL", locationId: inactiveLocationId }],
    })).status, 404);
    assert.equal((await call("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineA, quantity: 1, restockType: "CANCEL", locationId: secondLocationId }],
    })).status, 409);

    // CANCEL 1 unfulfilled unit (auto-resolves committed location)
    const before = (await levelAt(w.shop.A.id))!;
    const c1 = await call("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineA, quantity: 1, restockType: "CANCEL" }],
    });
    assert.equal(c1.status, 201, JSON.stringify(c1.json));
    const after1 = (await levelAt(w.shop.A.id))!;
    assert.deepEqual([after1.on_hand, after1.committed], [before.on_hand, before.committed - 1]);
    assert.equal(c1.json.refundLineItems[0].locationId, w.shop.locationId);
    assert.equal((await detail(order.number)).order.fulfillmentStatus, "partial");

    // Cannot edit line quantity below fulfilled (1) + cancelledByRefund (1) = 2
    const editBelow = await call("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "set_quantity", lineId: lineA, quantity: 1 }] });
    assert.equal(editBelow.status, 409);

    // Cannot fulfill 2 units (only 1 remaining!)
    const overFulfill = await call("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: lineA, quantity: 2 }] });
    assert.equal(overFulfill.status, 409);

    // CANCEL the last unfulfilled unit -> order becomes fulfilled and emits orders/fulfilled!
    const c2 = await call("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineA, quantity: 1, restockType: "CANCEL", locationId: w.shop.locationId }],
    });
    assert.equal(c2.status, 201, JSON.stringify(c2.json));
    const after2 = (await levelAt(w.shop.A.id))!;
    assert.deepEqual([after2.on_hand, after2.committed], [before.on_hand, before.committed - 2]);
    assert.equal((await detail(order.number)).order.fulfillmentStatus, "fulfilled");

    // Cannot CANCEL the remaining fulfilled unit or fulfill anything more
    assert.equal((await call("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineA, quantity: 1, restockType: "CANCEL" }],
    })).status, 409);
    assert.equal((await call("POST", `/orders/${order.number}/fulfillments`, {})).status, 409);

    // Check ledger recorded ref_type = 'refund_line' and reason = 'order_cancelled'
    const adjs = await w.t.db.select().from(inventoryAdjustments).where(and(
      eq(inventoryAdjustments.orgId, w.shop.orgId), eq(inventoryAdjustments.refType, "refund_line"), eq(inventoryAdjustments.reason, "order_cancelled"),
    ));
    assert.ok(adjs.length >= 2);

    // CANCEL on an already-cancelled order is refused with 409
    const cancelledOrder = await placeWith([{ variant: w.shop.B, quantity: 1 }]);
    const cancelledLine = await lineOf(cancelledOrder.id, w.shop.B.id);
    await w.ok("POST", `/orders/${cancelledOrder.number}/cancel`, { reason: "customer", restock: true });
    assert.equal((await call("POST", `/orders/${cancelledOrder.number}/refunds`, {
      refundLineItems: [{ lineItemId: cancelledLine, quantity: 1, restockType: "CANCEL" }],
    })).status, 409);

    assert.deepEqual(await w.violations(), []);
  });

  test("RETURN restock adds back to on_hand at default or specified location, refuses unfulfilled units and prevents double-restock with Returns", async () => {
    // 1) Refuses RETURN on unfulfilled units; allows at explicit secondLocationId and default location once fulfilled.
    const order = await placeWith([{ variant: w.shop.A, quantity: 3 }]);
    const lineA = await lineOf(order.id, w.shop.A.id);
    assert.equal((await call("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineA, quantity: 1, restockType: "RETURN" }],
    })).status, 409, "unfulfilled units cannot be RETURN-restocked");

    // Fulfill 2 of 3 units
    await w.ok("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: lineA, quantity: 2 }] }, 201);
    const defaultBefore = (await levelAt(w.shop.A.id, w.shop.locationId))!;
    const secondBefore = (await levelAt(w.shop.A.id, secondLocationId))?.on_hand ?? 0;

    // Refuses unknown / inactive locationId
    assert.equal((await call("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineA, quantity: 1, restockType: "RETURN", locationId: inactiveLocationId }],
    })).status, 404);

    // RETURN 1 unit to secondLocationId (creates level if needed!)
    const r1 = await call("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: `gid://shopify/LineItem/${lineA}`, quantity: 1, restockType: "RETURN", locationId: `gid://shopify/Location/${secondLocationId}` }],
    });
    assert.equal(r1.status, 201, JSON.stringify(r1.json));
    assert.equal(r1.json.refundLineItems[0].locationId, secondLocationId);
    assert.equal((await levelAt(w.shop.A.id, secondLocationId))!.on_hand, secondBefore + 1);
    assert.equal((await levelAt(w.shop.A.id, w.shop.locationId))!.on_hand, defaultBefore.on_hand);

    // RETURN 1 unit to default location (locationId omitted)
    const r2 = await call("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineA, quantity: 1, restockType: "RETURN" }],
    });
    assert.equal(r2.status, 201, JSON.stringify(r2.json));
    assert.equal(r2.json.refundLineItems[0].locationId, w.shop.locationId);
    assert.equal((await levelAt(w.shop.A.id, w.shop.locationId))!.on_hand, defaultBefore.on_hand + 1);

    // Cannot RETURN the 3rd (unfulfilled) unit
    assert.equal((await call("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineA, quantity: 1, restockType: "RETURN" }],
    })).status, 409);

    // 2) Cross-check with Returns API (return restock first, then direct RETURN line refund)
    const order2 = await placeWith([{ variant: w.shop.B, quantity: 2 }]);
    const line2 = await lineOf(order2.id, w.shop.B.id);
    await w.ok("POST", `/orders/${order2.number}/fulfillments`, {}, 201);
    const ret = (await w.ok("POST", `/orders/${order2.number}/returns`, {
      returnLineItems: [{ lineItemId: line2, quantity: 2, returnReason: "UNWANTED" }],
    }, 201)).return;
    await w.ok("POST", `/returns/${ret.id}/approve`, {});
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: 2, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
    await w.ok("POST", `/returns/${ret.id}/restock`, { expectedVersion: 3, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
    // 1 of 2 fulfilled units already restocked via Returns: asking direct refund to RETURN-restock 2 is 409!
    assert.equal((await call("POST", `/orders/${order2.number}/refunds`, {
      refundLineItems: [{ lineItemId: line2, quantity: 2, restockType: "RETURN" }],
    })).status, 409);
    // Asking direct refund to RETURN-restock the remaining 1 succeeds!
    assert.equal((await call("POST", `/orders/${order2.number}/refunds`, {
      refundLineItems: [{ lineItemId: line2, quantity: 1, restockType: "RETURN" }],
    })).status, 201);
    // Now receiving the 2nd unit on the return and trying to restock it via Returns is ALSO 409 (already restocked via refund)!
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: 4, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
    assert.equal((await call("POST", `/returns/${ret.id}/restock`, {
      expectedVersion: 5, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }],
    })).status, 409);

    assert.deepEqual(await w.violations(), []);
  });

  test("bundle line refund with CANCEL and RETURN restocks component variants only and never creates a level for the bundle variant", async () => {
    // Create two simple products and a bundle of 1x Mug + 2x Cup
    const mugP = await w.ok("POST", "/products", { title: "Mug", handle: "ref-mug" }, 201);
    const mugV = await w.ok("POST", `/products/${mugP.id}/variants`, { priceMinor: 1000, sku: "RM-1" }, 201);
    await w.ok("PUT", `/variants/${mugV.id}/stock`, { expectedVersion: mugV.version, onHand: 50, reason: "received" });

    const cupP = await w.ok("POST", "/products", { title: "Cup", handle: "ref-cup" }, 201);
    const cupV = await w.ok("POST", `/products/${cupP.id}/variants`, { priceMinor: 500, sku: "RC-1" }, 201);
    await w.ok("PUT", `/variants/${cupV.id}/stock`, { expectedVersion: cupV.version, onHand: 50, reason: "received" });

    const bundle = await w.ok("POST", "/bundles", {
      title: "Drink Kit", priceMinor: 2000,
      components: [{ productId: mugP.id, quantity: 1 }, { productId: cupP.id, quantity: 2 }],
    }, 201);
    const bv = bundle.variants[0];
    const order = await placeWith([{ variant: { id: bv.id, gid: `gid://shopify/ProductVariant/${bv.legacyId}`, title: bv.title }, quantity: 2 }]);
    const lineId = await lineOf(order.id, bv.id);

    // Fulfill 1 bundle (takes 1 mug and 2 cups off on_hand and committed)
    await w.ok("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: lineId, quantity: 1 }] }, 201);
    const mugMid = (await levelAt(mugV.id))!;
    const cupMid = (await levelAt(cupV.id))!;

    // CANCEL the 1 unfulfilled bundle -> releases 1 mug + 2 cups committed
    const cancelRes = await call("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineId, quantity: 1, restockType: "CANCEL" }],
    });
    assert.equal(cancelRes.status, 201, JSON.stringify(cancelRes.json));
    assert.deepEqual(await levelAt(mugV.id), { ...mugMid, committed: mugMid.committed - 1 });
    assert.deepEqual(await levelAt(cupV.id), { ...cupMid, committed: cupMid.committed - 2 });

    // RETURN the 1 fulfilled bundle -> adds 1 mug + 2 cups back to on_hand
    const returnRes = await call("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineId, quantity: 1, restockType: "RETURN" }],
    });
    assert.equal(returnRes.status, 201, JSON.stringify(returnRes.json));
    assert.deepEqual(await levelAt(mugV.id), { on_hand: mugMid.on_hand + 1, committed: mugMid.committed - 1, reserved: 0 });
    assert.deepEqual(await levelAt(cupV.id), { on_hand: cupMid.on_hand + 2, committed: cupMid.committed - 2, reserved: 0 });

    // Bundle variant MUST have no inventory_levels row!
    assert.equal(await levelAt(bv.id), undefined);
    assert.deepEqual(await w.violations(), []);
  });

  test("shipping refunds (fullRefund, partial amount/amountMinor, over-refund refused) and explicit transactions (restocking fee and transactions-only)", async () => {
    const order = await placeWith([{ variant: w.shop.A, quantity: 1 }]); // 2000 + 500 shipping = 2500
    const lineA = await lineOf(order.id, w.shop.A.id);

    // Partial shipping via decimal string "2.50"
    const s1 = await call("POST", `/orders/${order.number}/refunds`, { shipping: { amount: "2.50" }, note: "half shipping" });
    assert.equal(s1.status, 201, JSON.stringify(s1.json));
    assert.deepEqual([s1.json.refund.amountMinor, s1.json.refund.shippingMinor], [250, "250"]);

    // Over-refunding remaining shipping (251 > 250 left) -> 409
    assert.equal((await call("POST", `/orders/${order.number}/refunds`, { shipping: { amountMinor: 251 } })).status, 409);

    // Rest of shipping via fullRefund: true
    const s2 = await call("POST", `/orders/${order.number}/refunds`, { shipping: { fullRefund: true } });
    assert.equal(s2.status, 201, JSON.stringify(s2.json));
    assert.deepEqual([s2.json.refund.amountMinor, s2.json.refund.shippingMinor], [250, "250"]);

    // Explicit transactions with restocking fee: refund 1x A ($20) with $15.00 explicit transaction + CANCEL restock
    const before = (await levelAt(w.shop.A.id))!;
    const fee = await call("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineA, quantity: 1, restockType: "CANCEL" }],
      transactions: [{ amount: "15.00", kind: "REFUND", gateway: "stripe" }],
      note: "25% restocking fee",
    });
    assert.equal(fee.status, 201, JSON.stringify(fee.json));
    assert.equal(fee.json.refund.amountMinor, 1500);
    assert.equal(fee.json.refundLineItems[0].subtotalMinor, "2000");
    assert.equal((await levelAt(w.shop.A.id))!.committed, before.committed - 1);

    // Transactions-only goodwill refund for the remaining $5.00
    const goodwill = await call("POST", `/orders/${order.number}/refunds`, {
      transactions: [{ amountMinor: 500, kind: "REFUND" }],
    });
    assert.equal(goodwill.status, 201, JSON.stringify(goodwill.json));
    assert.equal((await detail(order.number)).order.financialStatus, "refunded");
    assert.deepEqual(await w.violations(), []);
  });

  test("governance threshold (>= 50.00 waits for approval), idempotent replay, timeout recovery, Stripe 4xx rejection cleanup, gift-card-only restock, and concurrent race", async () => {
    // 1) Governance: agent line refund >= 50.00 (3x A = 60.00) waits for approval (202); approving runs once
    const bigOrder = await placeWith([{ variant: w.shop.A, quantity: 3 }]);
    const bigLine = await lineOf(bigOrder.id, w.shop.A.id);
    const bigBefore = (await levelAt(w.shop.A.id))!;
    const asked = await call("POST", `/orders/${bigOrder.number}/refunds`, {
      refundLineItems: [{ lineItemId: bigLine, quantity: 3, restockType: "CANCEL" }],
      note: "Agent big refund",
    }, { token: agentKey });
    assert.deepEqual([asked.status, asked.json.status, asked.json.level], [202, "pending_approval", 1]);
    assert.deepEqual(await levelAt(w.shop.A.id), bigBefore, "nothing restocked while waiting for approval");
    assert.equal(w.stripe.refundCalls.filter((c) => c.params.payment_intent === bigOrder.stripePaymentIntentId).length, 0);

    const approved = await call("POST", `/approvals/${asked.json.requestId}/approve`, {}, { token: staff2Key });
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    assert.equal(approved.json.result.body.refund.amountMinor, 6000);
    assert.equal((await levelAt(w.shop.A.id))!.committed, bigBefore.committed - 3);
    assert.equal(w.stripe.refundCalls.filter((c) => c.params.payment_intent === bigOrder.stripePaymentIntentId).length, 1);

    // 2) Timeout recovery (timeout_after -> 502) + idempotent replay + conflict on changed body
    const toOrder = await placeWith([{ variant: w.shop.A, quantity: 2 }]);
    const toLine = await lineOf(toOrder.id, w.shop.A.id);
    // Fulfill 1 unit so order is 'partial' during timeout (verifies invariant holds during pending Stripe intent!)
    await w.ok("POST", `/orders/${toOrder.number}/fulfillments`, { lines: [{ orderLineId: toLine, quantity: 1 }] }, 201);
    const toBefore = (await levelAt(w.shop.A.id))!;
    const idemKey = `line-timeout-${randomUUID()}`;
    const body = { refundLineItems: [{ lineItemId: toLine, quantity: 1, restockType: "CANCEL" }], note: "Retry me" };

    w.stripe.refundFault = "timeout_after";
    const timedOut = await call("POST", `/orders/${toOrder.number}/refunds`, body, { token: ownerKey, key: idemKey });
    assert.equal(timedOut.status, 502);
    // Stock NOT touched while outcome is unknown, and invariants hold!
    assert.deepEqual(await levelAt(w.shop.A.id), toBefore);
    assert.equal((await detail(toOrder.number)).order.fulfillmentStatus, "partial");
    assert.deepEqual(await w.violations(), []);

    // Retry with same Idempotency-Key completes refund and restocks ONCE
    const recovered = await call("POST", `/orders/${toOrder.number}/refunds`, body, { token: ownerKey, key: idemKey });
    assert.equal(recovered.status, 201, JSON.stringify(recovered.json));
    assert.equal((await levelAt(w.shop.A.id))!.committed, toBefore.committed - 1);
    assert.equal((await detail(toOrder.number)).order.fulfillmentStatus, "fulfilled");
    assert.equal(w.stripe.refundCalls.filter((c) => c.params.payment_intent === toOrder.stripePaymentIntentId).length, 1);

    // Second replay returns identical answer without double restock or double refund
    const replayed = await call("POST", `/orders/${toOrder.number}/refunds`, body, { token: ownerKey, key: idemKey });
    assert.equal(replayed.status, 201);
    assert.equal(replayed.json.refund.id, recovered.json.refund.id);
    assert.equal((await levelAt(w.shop.A.id))!.committed, toBefore.committed - 1);

    // Reusing same Idempotency-Key with a different body -> 409 conflict
    const conflict = await call("POST", `/orders/${toOrder.number}/refunds`, {
      refundLineItems: [{ lineItemId: toLine, quantity: 1, restockType: "NO_RESTOCK" }], note: "Retry me",
    }, { token: ownerKey, key: idemKey });
    assert.equal(conflict.status, 409);

    // 3) Outright Stripe 4xx rejection leaves stock untouched and removes pending cm__refund_lines so next refund succeeds
    const rejOrder = await placeWith([{ variant: w.shop.A, quantity: 1 }]);
    const rejLine = await lineOf(rejOrder.id, w.shop.A.id);
    const rejBefore = (await levelAt(w.shop.A.id))!;
    w.stripe.refundFault = "rejected";
    const rej = await call("POST", `/orders/${rejOrder.number}/refunds`, {
      refundLineItems: [{ lineItemId: rejLine, quantity: 1, restockType: "CANCEL" }],
    });
    assert.equal(rej.status, 409);
    assert.deepEqual(await levelAt(w.shop.A.id), rejBefore, "stock untouched after Stripe 4xx rejection");
    assert.equal((await w.t.db.select().from(refundLines).where(eq(refundLines.orderId, rejOrder.id))).length, 0);
    // Subsequent refund succeeds!
    const afterRej = await call("POST", `/orders/${rejOrder.number}/refunds`, {
      refundLineItems: [{ lineItemId: rejLine, quantity: 1, restockType: "CANCEL" }],
    });
    assert.equal(afterRej.status, 201, JSON.stringify(afterRej.json));
    assert.equal((await levelAt(w.shop.A.id))!.committed, rejBefore.committed - 1);

    // 4) Gift-card-only line refund (stripeMinor === 0) restocks immediately in Step 1 and queues one refunds/create, whose body has the line and the shipping
    await withTx(w.t.db, (tx) => issueGiftCard(tx, w.shop.orgId, {
      initialMinor: 5000, currency: "CAD", codeSha256: codeHash("GCONLYCARD000001"), lastCharacters: "0001", expiresAt: null, note: null,
    }, "test", randomUUIDv7()));
    const gcOrder = await placeWith([{ variant: w.shop.A, quantity: 1 }], { giftCardCodes: ["GCONLYCARD000001"] });
    const gcLine = await lineOf(gcOrder.id, w.shop.A.id);
    const gcBefore = (await levelAt(w.shop.A.id))!;
    const gcKey = `gc-line-${randomUUID()}`;
    const gcRes = await call("POST", `/orders/${gcOrder.number}/refunds`, {
      refundLineItems: [{ lineItemId: gcLine, quantity: 1, restockType: "CANCEL" }],
      shipping: { fullRefund: true },
      note: "GC full refund",
    }, { key: gcKey });
    assert.equal(gcRes.status, 201, JSON.stringify(gcRes.json));
    assert.equal(gcRes.json.refund.status, "succeeded");
    assert.equal((await levelAt(w.shop.A.id))!.committed, gcBefore.committed - 1);
    const [gcPlan] = await w.t.db.select().from(refundPlans).where(and(eq(refundPlans.orgId, w.shop.orgId), eq(refundPlans.orderId, gcOrder.id)));
    assert.equal(gcPlan.restocked, true);
    const gcOutbox = (await w.rendered("refunds/create")).find((r) => r.row.number === gcOrder.number)!.body;
    assert.deepEqual(gcOutbox.order_adjustments.map((a: Json) => [a.kind, a.amount]), [["shipping_refund", "-5.00"]]);
    assert.equal(gcOutbox.refund_line_items.length, 1);
    assertNumericIds(gcOutbox);
    // Replay doesn't restock again
    assert.equal((await call("POST", `/orders/${gcOrder.number}/refunds`, {
      refundLineItems: [{ lineItemId: gcLine, quantity: 1, restockType: "CANCEL" }],
      shipping: { fullRefund: true },
      note: "GC full refund",
    }, { key: gcKey })).status, 201);
    assert.equal((await levelAt(w.shop.A.id))!.committed, gcBefore.committed - 1);

    // 5) Concurrent racing line refunds for the last unit -> one 201, one 409, one Stripe call, one restock
    const raceOrder = await placeWith([{ variant: w.shop.A, quantity: 1 }]);
    const raceLine = await lineOf(raceOrder.id, w.shop.A.id);
    const raceBefore = (await levelAt(w.shop.A.id))!;
    const [a, b] = await Promise.all([
      call("POST", `/orders/${raceOrder.number}/refunds`, { refundLineItems: [{ lineItemId: raceLine, quantity: 1, restockType: "CANCEL" }] }),
      call("POST", `/orders/${raceOrder.number}/refunds`, { refundLineItems: [{ lineItemId: raceLine, quantity: 1, restockType: "CANCEL" }] }),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [201, 409], JSON.stringify([a.json, b.json]));
    assert.equal((await levelAt(w.shop.A.id))!.committed, raceBefore.committed - 1);
    assert.equal(w.stripe.refundCalls.filter((c) => c.params.payment_intent === raceOrder.stripePaymentIntentId).length, 1);

    assert.deepEqual(await w.violations(), []);
  });

  test("legacy amount-only path still works, and strict input validation rejects unknown keys and bad values with userErrors", async () => {
    const order = await placeWith([{ variant: w.shop.B, quantity: 2 }]);
    const lineB = await lineOf(order.id, w.shop.B.id);

    // Legacy amount-only works identically
    const legacy = await call("POST", `/orders/${order.number}/refunds`, { amountMinor: 500, reason: "Legacy refund" });
    assert.equal(legacy.status, 201, JSON.stringify(legacy.json));
    assert.equal(legacy.json.refund.amountMinor, 500);
    assert.equal(legacy.json.refund.note, "Legacy refund");

    // Unknown fields rejected everywhere with 400 UNKNOWN_FIELD and exact field path
    const unknownCases: [string, string, unknown, string[]][] = [
      ["POST", `/orders/${order.number}/refunds`, { amountMinor: 100, reason: "x", bogus: 1 }, ["bogus"]],
      ["POST", `/orders/${order.number}/refunds`, { refundLineItems: [{ lineItemId: lineB, quantity: 1, nope: true }] }, ["refundLineItems", "0", "nope"]],
      ["POST", `/orders/${order.number}/refunds`, { shipping: { fullRefund: true, extra: 1 } }, ["shipping", "extra"]],
      ["POST", `/orders/${order.number}/refunds`, { transactions: [{ amount: "1.00", bogus: "x" }] }, ["transactions", "0", "bogus"]],
      ["POST", `/orders/${order.number}/refunds/suggest`, { bogus: 1 }, ["bogus"]],
      ["GET", `/orders/${order.number}/refunds/suggest?bogus=1`, undefined, ["bogus"]],
    ];
    for (const [method, path, body, expectedField] of unknownCases) {
      const res = await call(method, path, body);
      assert.equal(res.status, 400, `${method} ${path} ${JSON.stringify(body)}`);
      assert.equal(res.json.userErrors[0].code, "UNKNOWN_FIELD", JSON.stringify(res.json));
      assert.deepEqual(res.json.userErrors[0].field, expectedField, JSON.stringify(res.json));
    }

    // Invalid inputs
    const invalidBodies: unknown[] = [
      {},
      { amountMinor: 100, reason: "x", transactions: [{ amount: "1.00" }] },
      { amountMinor: 100, reason: "   " },
      { refundLineItems: [] },
      { refundLineItems: [{ lineItemId: lineB, quantity: 1 }, { lineItemId: lineB, quantity: 1 }] },
      { refundLineItems: [{ lineItemId: lineB, quantity: 1, restockType: "BOGUS" }] },
      { shipping: { fullRefund: true, amount: "1.00" } },
      { shipping: { amount: "1.00", amountMinor: 100 } },
      { shipping: { amount: "-1.00" } },
      { shipping: { amount: "1.234" } }, // 3 decimals for CAD (2-decimal currency)
      { transactions: [{ amount: "0.00" }] },
      { transactions: [{ amount: "1.00", amountMinor: 100 }] },
      { transactions: [{ amount: "1.00", kind: "SALE" }] },
    ];
    for (const bad of invalidBodies) {
      const res = await call("POST", `/orders/${order.number}/refunds`, bad);
      assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}, got ${res.status} ${JSON.stringify(res.json)}`);
      assert.equal(res.json.userErrors[0].code, "INVALID");
    }

    // Suggest conflict (shipping + refundShipping)
    assert.equal((await call("POST", `/orders/${order.number}/refunds/suggest`, { shipping: { fullRefund: true }, refundShipping: true })).status, 400);

    // Mismatched currency -> 409
    assert.equal((await call("POST", `/orders/${order.number}/refunds`, { amountMinor: 100, reason: "x", currency: "USD" })).status, 409);

    // 0-decimal (JPY) and 2-decimal (GBP) decimal string validation
    const custId = randomUUIDv7();
    await w.t.db.insert(customers).values({ orgId: w.shop.orgId, id: custId, legacyId: 9_800_000_010n, email: "fx@example.com" });
    const seedFx = async (currency: string, legacyId: bigint, total: bigint) => {
      const [{ num: number }] = (await w.t.pool.query(
        "update base.cm__shop_counters set next_order_number = next_order_number + 1 where org_id = $1 returning next_order_number - 1 as num",
        [w.shop.orgId],
      )).rows as { num: number }[];
      const id = randomUUIDv7();
      await w.t.db.insert(orders).values({
        orgId: w.shop.orgId, id, legacyId, number, checkoutId: null, customerId: custId, email: "fx@example.com", currency,
        subtotalMinor: total, shippingMinor: 100n, totalMinor: total + 100n, stripeAmountTotalMinor: total + 100n, capturedMinor: total + 100n,
        financialStatus: "paid", stripeCheckoutSessionId: `cs_fx_${number}`, stripePaymentIntentId: `pi_fx_${number}`, placedAt: new Date(),
      });
      await w.t.db.insert(orderLines).values({
        orgId: w.shop.orgId, id: randomUUIDv7(), orderId: id, productTitle: "Item", variantTitle: "Default Title",
        quantity: 1, unitPriceMinor: total, discountMinor: 0n, taxMinor: 0n,
      });
      await w.t.db.insert(paymentTransactions).values({
        orgId: w.shop.orgId, id: randomUUIDv7(), orderId: id, kind: "sale", status: "succeeded", provider: "stripe",
        amountMinor: total + 100n, currency, stripeObjectId: `pi_fx_${number}`, providerEventId: `ev_fx_${number}`,
      });
      return number;
    };
    const jpyNum = await seedFx("JPY", 9_800_000_011n, 1000n);
    const gbpNum = await seedFx("GBP", 9_800_000_012n, 10_000n);
    // JPY allows whole numbers only ("50" ok, "50.5" rejected)
    assert.equal((await call("POST", `/orders/${jpyNum}/refunds`, { transactions: [{ amount: "50.5" }] })).status, 400);
    assert.equal((await call("POST", `/orders/${jpyNum}/refunds`, { transactions: [{ amount: "50" }] })).status, 201);
    // GBP allows up to 2 decimals ("1.25" -> 125 minor units ok, "1.255" rejected)
    assert.equal((await call("POST", `/orders/${gbpNum}/refunds`, { transactions: [{ amount: "1.255" }] })).status, 400);
    const gbp = await call("POST", `/orders/${gbpNum}/refunds`, { transactions: [{ amount: "1.25" }] });
    assert.equal(gbp.status, 201, JSON.stringify(gbp.json));
    assert.equal(gbp.json.refund.amountMinor, 125);

    // Untracked variant: RETURN and CANCEL succeed without creating inventory adjustments
    const untrackP = await w.ok("POST", "/products", { title: "Digital", handle: "digital-ebook" }, 201);
    const untrackV = await w.ok("POST", `/products/${untrackP.id}/variants`, { priceMinor: 1000, inventoryTracked: false }, 201);
    const [uvRow] = await w.t.db.select().from(variants).where(eq(variants.id, untrackV.id));
    const uOrder = await placeWith([{ variant: { id: uvRow.id, gid: `gid://shopify/ProductVariant/${uvRow.legacyId}`, title: uvRow.title }, quantity: 1 }]);
    const uLine = await lineOf(uOrder.id, uvRow.id);
    const uSug = await call("POST", `/orders/${uOrder.number}/refunds/suggest`, { refundLineItems: [{ lineItemId: uLine, quantity: 1, restockType: "CANCEL" }] });
    assert.equal(uSug.status, 200);
    assert.equal(uSug.json.suggestedRefund.refundLineItems[0].restockable, false);
    const uRef = await call("POST", `/orders/${uOrder.number}/refunds`, { refundLineItems: [{ lineItemId: uLine, quantity: 1, restockType: "CANCEL" }] });
    assert.equal(uRef.status, 201, JSON.stringify(uRef.json));
    assert.equal(await levelAt(uvRow.id), undefined);

    assert.deepEqual(await w.violations(), []);
  });

  test("a refund paid back to a gift card and to Stripe is one refunds/create, whose transactions are both parts", async () => {
    // A gift card (1000) and Stripe (500) paid a 1500 order (1x B = 1000 + 500 shipping); refunding all of it pays back both.
    await withTx(w.t.db, (tx) => issueGiftCard(tx, w.shop.orgId, {
      initialMinor: 1000, currency: "CAD", codeSha256: codeHash("SPLITEVENT000001"), lastCharacters: "0001", expiresAt: null, note: null,
    }, "test", randomUUIDv7()));
    const order = await placeWith([{ variant: w.shop.B, quantity: 1 }], { giftCardCodes: ["SPLITEVENT000001"] });
    const lineB = await lineOf(order.id, w.shop.B.id);
    const res = await call("POST", `/orders/${order.number}/refunds`, { refundLineItems: [{ lineItemId: lineB, quantity: 1, restockType: "NO_RESTOCK" }], shipping: { fullRefund: true }, note: "split" });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.deepEqual(res.json.allocation.map((a: Json) => [a.tender, a.amountMinor]).sort(), [["gift_card", "1000"], ["stripe", "500"]]);

    const events = (await w.rendered("refunds/create")).filter((r) => r.row.id === order.legacyId.toString());
    assert.equal(events.length, 1, "one event for the refund, not one per tender");
    const { row, body } = events[0];
    const [plan] = await w.t.db.select().from(refundPlans).where(and(eq(refundPlans.orgId, w.shop.orgId), eq(refundPlans.orderId, order.id)));
    assert.equal(row.refundId, plan.requestId);
    assert.equal(row.amountMinor, "1500");
    assert.equal(body.order_id, Number(order.legacyId));
    assert.equal(body.note, "split");
    assert.deepEqual(body.transactions.map((t: Json) => [t.gateway, t.kind, t.status, t.amount]).sort(), [["gift_card", "refund", "success", "10.00"], ["stripe", "refund", "success", "5.00"]]);
    assert.deepEqual(body.refund_line_items.map((l: Json) => [l.line_item_id, l.quantity, l.subtotal]), [[Number(derivedLegacyId(lineB)), 1, 10]]);
    assert.deepEqual(body.order_adjustments.map((a: Json) => [a.kind, a.amount]), [["shipping_refund", "-5.00"]]);
    // What the transactions paid back is what the lines and the adjustments say.
    const cents = (x: string | number) => Math.round(Number(x) * 100);
    const paid = body.transactions.reduce((n: number, t: Json) => n + cents(t.amount), 0);
    const lines = body.refund_line_items.reduce((n: number, l: Json) => n + cents(l.subtotal) + cents(l.total_tax), 0);
    const adjusted = body.order_adjustments.reduce((n: number, a: Json) => n + cents(a.amount) + cents(a.tax_amount), 0);
    assert.equal(paid, lines - adjusted);
    assertNumericIds(body);
    // The order's own refunds (orders/updated and the other order topics) list it once too, as the same refund.
    const asOrder = await renderPayload({ db: w.db, orgId: w.shop.orgId, topic: "orders/updated", shopDomain: "test.myshopify.com", metafieldNamespaces: [], at: new Date() }, { id: order.legacyId.toString() }) as Json;
    assert.deepEqual(asOrder.refunds.map((r: Json) => [r.id, r.transactions.length]), [[body.id, 2]]);
    assert.deepEqual(await w.violations(), []);
  });

  test("notify: false suppresses customer refund email while emitting refunds/create (Stripe and gift card), whereas omitting or notify: true sends it", async () => {
    await settleBackgroundEmails();
    await deliverEmails(w.t.db, w.email, { limit: 500 });
    w.mailbox.sent.length = 0;

    // 1) Stripe-paid order with 2x B
    const order = await placeWith([{ variant: w.shop.B, quantity: 2 }], { email: "notify-stripe@example.com" });
    await settleBackgroundEmails();
    await deliverEmails(w.t.db, w.email, { limit: 500 });
    w.mailbox.sent.length = 0;
    const lineB = await lineOf(order.id, w.shop.B.id);

    // Refund 1 with notify: false -> Stripe metadata carries notify: "false", outbox carries notify: false, email is skipped
    const silent = await call("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineB, quantity: 1, restockType: "NO_RESTOCK" }],
      notify: false,
    });
    assert.equal(silent.status, 201, JSON.stringify(silent.json));
    const stripeCall = w.stripe.refundCalls.find((c) => c.id === silent.json.refund.id)!;
    assert.equal((stripeCall.params.metadata as Record<string, string>)?.notify, "false");
    const silentPayload = (await w.events("refunds/create")).find((p) => p.stripeRefundId === silent.json.refund.id)!;
    assert.equal(silentPayload.notify, false);
    assert.deepEqual(problems(EVENT_CATALOGUE["refunds/create"].payload, silentPayload), []);

    const d1 = await deliverEmails(w.t.db, w.email);
    assert.deepEqual([d1.claimed, d1.sent, d1.skipped], [1, 0, 1]);
    assert.equal(w.mailbox.sent.length, 0);

    // Refund 2 with notify omitted -> email is sent
    const loud = await call("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineB, quantity: 1, restockType: "NO_RESTOCK" }],
    });
    assert.equal(loud.status, 201, JSON.stringify(loud.json));
    const loudPayload = (await w.events("refunds/create")).find((p) => p.stripeRefundId === loud.json.refund.id)!;
    assert.equal(loudPayload.notify, undefined);
    assert.deepEqual(problems(EVENT_CATALOGUE["refunds/create"].payload, loudPayload), []);

    const d2 = await deliverEmails(w.t.db, w.email);
    assert.deepEqual([d2.claimed, d2.sent, d2.skipped], [1, 1, 0]);
    assert.equal(w.mailbox.sent.length, 1);
    assert.equal(w.mailbox.sent[0].to, "notify-stripe@example.com");
    assert.equal(w.mailbox.sent[0].subject, `Refund for order #${order.number}`);

    // 2) Gift-card-only order with notify: false -> outbox has notify: false, email is skipped; notify: true sends email
    await withTx(w.t.db, (tx) => issueGiftCard(tx, w.shop.orgId, {
      initialMinor: 5000, currency: "CAD", codeSha256: codeHash("NOTIFYGCCARD0001"), lastCharacters: "0001", expiresAt: null, note: null,
    }, "test", randomUUIDv7()));
    const gcOrder = await placeWith([{ variant: w.shop.B, quantity: 2 }], { giftCardCodes: ["NOTIFYGCCARD0001"], email: "notify-gc@example.com" });
    await settleBackgroundEmails();
    await deliverEmails(w.t.db, w.email, { limit: 500 });
    w.mailbox.sent.length = 0;
    const gcLine = await lineOf(gcOrder.id, w.shop.B.id);

    const gcSilent = await call("POST", `/orders/${gcOrder.number}/refunds`, {
      refundLineItems: [{ lineItemId: gcLine, quantity: 1, restockType: "NO_RESTOCK" }],
      notify: false,
    });
    assert.equal(gcSilent.status, 201, JSON.stringify(gcSilent.json));
    const gcPayloads1 = (await w.events("refunds/create")).filter((p) => p.number === gcOrder.number);
    assert.equal(gcPayloads1.length, 1);
    assert.equal(gcPayloads1[0].notify, false);
    assert.deepEqual(problems(EVENT_CATALOGUE["refunds/create"].payload, gcPayloads1[0]), []);
    const d3 = await deliverEmails(w.t.db, w.email);
    assert.deepEqual([d3.claimed, d3.sent, d3.skipped], [1, 0, 1]);
    assert.equal(w.mailbox.sent.length, 0);

    const gcLoud = await call("POST", `/orders/${gcOrder.number}/refunds`, {
      refundLineItems: [{ lineItemId: gcLine, quantity: 1, restockType: "NO_RESTOCK" }],
      notify: true,
    });
    assert.equal(gcLoud.status, 201, JSON.stringify(gcLoud.json));
    const d4 = await deliverEmails(w.t.db, w.email);
    assert.deepEqual([d4.claimed, d4.sent, d4.skipped], [1, 1, 0]);
    assert.equal(w.mailbox.sent.length, 1);
    assert.equal(w.mailbox.sent[0].to, "notify-gc@example.com");

    assert.deepEqual(await w.violations(), []);
  });

  test("cm.order.cancel is refused 409 while a pending CANCEL refund is in flight and succeeds after Stripe 4xx rejection cleans it up", async () => {
    const beforeOrder = (await levelAt(w.shop.A.id))!;
    const order = await placeWith([{ variant: w.shop.A, quantity: 2 }]);
    const lineA = await lineOf(order.id, w.shop.A.id);
    const afterOrder = (await levelAt(w.shop.A.id))!;
    assert.equal(afterOrder.committed, beforeOrder.committed + 2);

    const key = `cancel-guard-${randomUUID()}`;
    const refundBody = { refundLineItems: [{ lineItemId: lineA, quantity: 1, restockType: "CANCEL" }] };
    w.stripe.refundFault = "timeout_before";
    const timedOut = await call("POST", `/orders/${order.number}/refunds`, refundBody, { key });
    assert.equal(timedOut.status, 502);
    assert.deepEqual(await levelAt(w.shop.A.id), afterOrder);

    // Order cancel must be refused while the pending CANCEL refund is in progress
    const blocked = await call("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
    assert.match(blocked.json.error, /pending refund with CANCEL restock/i);
    assert.equal((await detail(order.number)).order.status, "open");
    assert.deepEqual(await levelAt(w.shop.A.id), afterOrder);

    // Stripe 4xx rejection deletes the pending refund and refund lines
    w.stripe.refundFault = "rejected";
    const rejected = await call("POST", `/orders/${order.number}/refunds`, refundBody, { key });
    assert.equal(rejected.status, 409);
    assert.equal((await w.t.db.select().from(refundLines).where(eq(refundLines.orderId, order.id))).length, 0);

    // Now cm.order.cancel succeeds cleanly and releases all 2 committed units
    const cancelled = await call("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
    assert.equal((await levelAt(w.shop.A.id))!.committed, beforeOrder.committed);
    assert.deepEqual(await w.violations(), []);
  });

  test("async pending Stripe refund does not restock before finality, leaves stock untouched on refund.failed, and restocks + syncs fulfillmentStatus on refund.updated succeeded", async () => {
    // 1) Pending -> refund.failed: stock untouched, fulfillmentStatus stays partial, 0 invariant violations
    const orderFail = await placeWith([{ variant: w.shop.A, quantity: 2 }]);
    const lineFail = await lineOf(orderFail.id, w.shop.A.id);
    await w.ok("POST", `/orders/${orderFail.number}/fulfillments`, { lines: [{ orderLineId: lineFail, quantity: 1 }] }, 201);
    const beforeFail = (await levelAt(w.shop.A.id))!;

    let pendingRefundId: string;
    w.stripe.refundStatus = "pending";
    try {
      const res = await call("POST", `/orders/${orderFail.number}/refunds`, {
        refundLineItems: [{ lineItemId: lineFail, quantity: 1, restockType: "CANCEL" }],
      });
      assert.equal(res.status, 201, JSON.stringify(res.json));
      assert.equal(res.json.refund.status, "pending");
      pendingRefundId = res.json.refund.id;
    } finally {
      w.stripe.refundStatus = "succeeded";
    }

    assert.deepEqual(await levelAt(w.shop.A.id), beforeFail, "pending Stripe refund must not restock before finality");
    assert.equal((await detail(orderFail.number)).order.fulfillmentStatus, "partial");
    const [failPlan] = await w.t.db.select().from(refundPlans).where(and(eq(refundPlans.orgId, w.shop.orgId), eq(refundPlans.orderId, orderFail.id)));
    assert.equal(failPlan.restocked, false);
    assert.deepEqual(await w.violations(), []);

    // Stripe sends refund.failed -> stock stays untouched, financialStatus stays paid, 0 invariant violations
    const failEvent = stripeEvent("refund.failed", {
      id: pendingRefundId!, payment_intent: orderFail.stripePaymentIntentId, status: "failed", amount: 2000, currency: "cad",
    });
    assert.equal((await deliver(w.app, w.shop.orgId, failEvent)).status, 200);
    await settleBackgroundEmails();
    assert.deepEqual(await levelAt(w.shop.A.id), beforeFail);
    assert.equal((await detail(orderFail.number)).order.fulfillmentStatus, "partial");
    assert.equal((await detail(orderFail.number)).order.financialStatus, "paid");
    assert.deepEqual(await w.violations(), []);

    // 2) Pending -> refund.updated (succeeded): restocks on finality, syncs fulfillmentStatus to fulfilled, and honors notify: false
    const orderOk = await placeWith([{ variant: w.shop.A, quantity: 2 }]);
    const lineOk = await lineOf(orderOk.id, w.shop.A.id);
    await w.ok("POST", `/orders/${orderOk.number}/fulfillments`, { lines: [{ orderLineId: lineOk, quantity: 1 }] }, 201);
    const beforeOk = (await levelAt(w.shop.A.id))!;

    let asyncOkId: string;
    w.stripe.refundStatus = "pending";
    try {
      const res = await call("POST", `/orders/${orderOk.number}/refunds`, {
        refundLineItems: [{ lineItemId: lineOk, quantity: 1, restockType: "CANCEL" }],
        notify: false,
      });
      assert.equal(res.status, 201, JSON.stringify(res.json));
      assert.equal(res.json.refund.status, "pending");
      asyncOkId = res.json.refund.id;
    } finally {
      w.stripe.refundStatus = "succeeded";
    }
    assert.deepEqual(await levelAt(w.shop.A.id), beforeOk);
    assert.equal((await detail(orderOk.number)).order.fulfillmentStatus, "partial");
    assert.deepEqual(await w.violations(), []);

    const okEvent = stripeEvent("refund.updated", {
      id: asyncOkId!, payment_intent: orderOk.stripePaymentIntentId, status: "succeeded", amount: 2000, currency: "cad", metadata: { notify: "false" },
    });
    assert.equal((await deliver(w.app, w.shop.orgId, okEvent)).status, 200);
    await settleBackgroundEmails();
    assert.equal((await levelAt(w.shop.A.id))!.committed, beforeOk.committed - 1);
    assert.equal((await detail(orderOk.number)).order.fulfillmentStatus, "fulfilled");
    const [okPlan] = await w.t.db.select().from(refundPlans).where(and(eq(refundPlans.orgId, w.shop.orgId), eq(refundPlans.orderId, orderOk.id)));
    assert.equal(okPlan.restocked, true);
    const fulfilledEvents = (await w.events("orders/fulfilled")).filter((p) => p.order_number === orderOk.number);
    assert.equal(fulfilledEvents.length, 1);
    const asyncOutbox = (await w.events("refunds/create")).find((p) => p.stripeRefundId === asyncOkId!)!;
    assert.equal(asyncOutbox.notify, false);
    assert.deepEqual(await w.violations(), []);
  });

  test("shipping.taxMinor in explicit-transactions refund response is capped at effectiveTaxMinor", async () => {
    // The provider charged 33 tax on shipping and 67 on merchandise.
    const order1 = await placeWith([{ variant: w.shop.B, quantity: 1 }], { taxMinor: 100, shippingTaxMinor: 33 });
    const partialCap = await call("POST", `/orders/${order1.number}/refunds`, {
      shipping: { fullRefund: true },
      transactions: [{ amountMinor: 510 }],
    });
    assert.equal(partialCap.status, 201, JSON.stringify(partialCap.json));
    assert.equal(partialCap.json.refund.taxMinor, "10");
    assert.deepEqual(partialCap.json.shipping, { amountMinor: "500", taxMinor: "10" });

    // Explicit transaction below shipping amount -> effectiveTaxMinor = 0, so shipping.taxMinor = "0"
    const order2 = await placeWith([{ variant: w.shop.B, quantity: 1 }], { taxMinor: 100, shippingTaxMinor: 33 });
    const zeroCap = await call("POST", `/orders/${order2.number}/refunds`, {
      shipping: { fullRefund: true },
      transactions: [{ amountMinor: 400 }],
    });
    assert.equal(zeroCap.status, 201, JSON.stringify(zeroCap.json));
    assert.equal(zeroCap.json.refund.taxMinor, "0");
    assert.deepEqual(zeroCap.json.shipping, { amountMinor: "400", taxMinor: "0" });
    assert.deepEqual(await w.violations(), []);
  });
});

describe("NO_RESTOCK line refund and reports reconciliation", () => {
  let rw: OrderWorld;
  before(async () => { rw = await orderWorld("reflines_rpt", { stockA: 10 }); });
  after(async () => { await rw.done(); });

  test("NO_RESTOCK line refund moves money only, records cm__refund_lines, exposes detail and outbox, and reconciles salesByProduct with unattributed_returns === 0", async () => {
    const order = await rw.place([{ variant: rw.shop.A, quantity: 2 }, { variant: rw.shop.B, quantity: 1 }]);
    const lineA = (await rw.t.pool.query("select id from base.cm__order_lines where order_id = $1 and variant_id = $2", [order.id, rw.shop.A.id])).rows[0].id as string;
    const beforeA = await rw.level(rw.shop.A.id);

    const res = await rw.admin("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineA, quantity: 1, restockType: "NO_RESTOCK" }],
      shipping: { amount: "2.00" },
      note: "Customer kept item",
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.deepEqual(await rw.level(rw.shop.A.id), beforeA, "NO_RESTOCK does not touch inventory");
    assert.equal(res.json.refund.amountMinor, 2200);
    assert.equal(res.json.refund.shippingMinor, "200");
    assert.equal(res.json.refund.taxMinor, "0");
    assert.equal(res.json.refund.note, "Customer kept item");
    assert.deepEqual(res.json.refundLineItems, [{
      lineItemId: lineA, quantity: 1, restockType: "NO_RESTOCK", locationId: null, subtotalMinor: "2000", taxMinor: "0",
    }]);
    assert.deepEqual(res.json.shipping, { amountMinor: "200", taxMinor: "0" });

    // getOrder() exposes refundedQuantity on lines and refundLineItems on refunds
    const d = (await rw.admin("GET", `/orders/${order.number}`)).json;
    assert.equal(d.lines.find((l: Json) => l.id === lineA).refundedQuantity, 1);
    assert.equal(d.refunds.length, 1);
    assert.equal(d.refunds[0].shippingMinor, "200");
    assert.deepEqual(d.refunds[0].refundLineItems, [{
      lineItemId: lineA, quantity: 1, amountMinor: "2000", subtotalMinor: "2000", taxMinor: "0",
      restock: false, restockType: "NO_RESTOCK", locationId: null,
    }]);

    // refunds/create: one row; its body has the line (subtotal and tax) and the refunded shipping as Shopify's shipping_refund adjustment
    const outboxEvents = await rw.rendered("refunds/create");
    assert.equal(outboxEvents.length, 1);
    const body = outboxEvents[0].body;
    assert.deepEqual(body.order_adjustments.map((a: Json) => [a.kind, a.amount, a.tax_amount]), [["shipping_refund", "-2.00", "0.00"]]);
    assert.deepEqual(body.refund_line_items.map((l: Json) => [l.line_item_id, l.quantity, l.restock_type, l.location_id, l.subtotal, l.total_tax]),
      [[Number(derivedLegacyId(lineA)), 1, "no_restock", null, 20, 0]]);
    assertNumericIds(body);

    // Reports reconcile with ZERO unattributed returns!
    const sales = (await rw.admin("GET", "/reports/sales")).json;
    assert.equal(sales.reconciliation.reconciles, true);
    assert.equal(sales.totals.returns, 2000);
    assert.equal(sales.totals.shipping_charges, 300);
    const byProduct = (await rw.admin("GET", "/reports/sales-by-product")).json;
    assert.equal(byProduct.reconciliation.unattributed_returns, 0);
    assert.equal(byProduct.totals.returns, 2000);
    assert.equal(byProduct.totals.quantity_returned, 1);
    assert.deepEqual(await rw.violations(), []);
  });

  test("no-Stripe engine refunds 100% gift-card orders via Admin REST and Admin GraphQL refundCreate while still rejecting Stripe-paid orders", async () => {
    const bareCheckout = fakeDeps(rw.stripe, {
      stripe: undefined,
      stripePublishableKey: undefined,
      registry: () => new Map(),
      statusLinkSecret: "no-stripe-refund-test-secret-0123456789abcdef",
    });
    const bareRuntime = runtimeFor(rw.t.db, standaloneGovernance(rw.t.db), {
      email: rw.email,
      stripe: undefined,
      checkout: bareCheckout,
      fulfillment: { stub: rw.stub },
    });
    const bareApp = new Hono();
    bareApp.onError(onServerError);
    bareApp.route("/", checkoutRoutes(rw.t.db, bareCheckout));
    bareApp.route("/", adminRoutes(rw.t.db, { runtime: bareRuntime, checkout: bareCheckout }, rw.email));
    bareApp.route("/", adminGraphqlRoutes(rw.t.db, { runtime: bareRuntime }));

    const owner = await createKey(rw.t.db, { orgId: rw.shop.orgId, kind: "person", role: "owner", display: "Bare Owner" });
    const cardCode = "NOSTRIPE-REFUND-GC";
    const issued = await withTx(rw.t.db, (tx) => issueGiftCard(tx, rw.shop.orgId, {
      initialMinor: 10000,
      currency: "CAD",
      codeSha256: codeHash("NOSTRIPEREFUNDGC"),
      lastCharacters: "NDGC",
      expiresAt: null,
      note: "no-stripe refund test",
    }, "seed", randomUUIDv7()), { orgId: rw.shop.orgId });

    const placeGiftOrder = async (email: string) => {
      const made = await writeCart(rw.shop.ctx, {
        kind: "create",
        input: {
          lines: [{ merchandiseId: rw.shop.B.gid, quantity: 1 }],
          giftCardCodes: [cardCode],
          buyerIdentity: {
            email,
            countryCode: "CA",
            deliveryAddressPreferences: [{
              deliveryAddress: { firstName: "Ada", lastName: "Lovelace", address1: "150 Elgin St", city: "Ottawa", province: "ON", country: "CA", zip: "K2P 1L4" },
            }],
          },
        },
      });
      assert.ok(made.cart, JSON.stringify(made.userErrors));
      const { token, key } = made.cart.credentials;
      const reviewRes = await bareApp.request(`/checkouts/cn/${token}?key=${key}`);
      assert.equal(reviewRes.status, 200);
      const html = await reviewRes.text();
      const action = /<form[^>]*method="post"[^>]*action="([^"]+)"/.exec(html)?.[1] ?? "";
      const confirmToken = /name="confirm_token" value="([^"]+)"/.exec(html)?.[1] ?? "";
      assert.ok(action && confirmToken);
      const confirmRes = await bareApp.request(action, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
        body: new URLSearchParams({ confirm_token: confirmToken }).toString(),
      });
      assert.equal(confirmRes.status, 303);
      const sessionId = new URL(confirmRes.headers.get("location")!).searchParams.get("session_id")!;
      const [order] = await rw.t.db.select().from(orders).where(and(eq(orders.orgId, rw.shop.orgId), eq(orders.stripeCheckoutSessionId, sessionId)));
      assert.ok(order);
      return order;
    };

    const restOrder = await placeGiftOrder("nostripe-rest@example.test");
    const gqlOrder = await placeGiftOrder("nostripe-gql@example.test");
    const [afterOrdersCard] = await rw.t.db.select().from(giftCards).where(and(eq(giftCards.orgId, rw.shop.orgId), eq(giftCards.id, issued.card.id)));
    assert.equal(afterOrdersCard.balanceMinor, 7000n);

    const restRes = await bareApp.request(`/admin/v1/orgs/${rw.shop.orgId}/orders/${restOrder.number}/refunds`, {
      method: "POST",
      headers: { authorization: `Bearer ${owner.key}`, "content-type": "application/json" },
      body: JSON.stringify({ amountMinor: 1500, reason: "no-stripe rest refund" }),
    });
    const restBody = (await restRes.json()) as Json;
    assert.equal(restRes.status, 201, JSON.stringify(restBody));
    assert.equal(restBody.refund.status, "succeeded");
    assert.equal(restBody.allocation[0].tender, "gift_card");
    assert.equal(restBody.allocation[0].amountMinor, "1500");

    const refundKey = randomUUID();
    const gqlRes = await bareApp.request(`/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-shopify-access-token": owner.key, "idempotency-key": refundKey },
      body: JSON.stringify({
        query: "mutation($input: RefundInput!, $key: String!) { refundCreate(input: $input) @idempotent(key: $key) { refund { id } order { displayFinancialStatus } userErrors { field message code } } }",
        variables: {
          key: refundKey,
          input: {
            orderId: adminGid("Order", gqlOrder.legacyId),
            note: "no-stripe graphql refund",
            shipping: { fullRefund: true },
            refundLineItems: [{
              lineItemId: `gid://shopify/LineItem/${(await rw.t.pool.query("select id from base.cm__order_lines where order_id = $1", [gqlOrder.id])).rows[0].id}`,
              quantity: 1,
              restockType: "NO_RESTOCK",
            }],
          },
        },
      }),
    });
    const gqlBody = (await gqlRes.json()) as Json;
    assert.equal(gqlRes.status, 200, JSON.stringify(gqlBody));
    assert.deepEqual(gqlBody.data.refundCreate.userErrors, []);
    assert.ok(gqlBody.data.refundCreate.refund?.id);
    assert.equal(gqlBody.data.refundCreate.order.displayFinancialStatus, "REFUNDED");

    const [restoredCard] = await rw.t.db.select().from(giftCards).where(and(eq(giftCards.orgId, rw.shop.orgId), eq(giftCards.id, issued.card.id)));
    assert.equal(restoredCard.balanceMinor, 10000n);

    const stripeOrder = await rw.place([{ variant: rw.shop.B, quantity: 1 }]);
    const blocked = await bareApp.request(`/admin/v1/orgs/${rw.shop.orgId}/orders/${stripeOrder.number}/refunds`, {
      method: "POST",
      headers: { authorization: `Bearer ${owner.key}`, "content-type": "application/json" },
      body: JSON.stringify({ amountMinor: 500, reason: "requires stripe" }),
    });
    assert.equal(blocked.status, 409);
    assert.match((await blocked.json() as Json).error, /Original payment account unavailable/);

    assert.deepEqual(await rw.violations(), []);
  });
});
