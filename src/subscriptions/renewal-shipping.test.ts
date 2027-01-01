// SUBRENEW1 (1): a renewal ships, so it carries the subscription's shipping. The rate the shopper chose at checkout recurs on the plan's schedule:
// Stripe bills it on every cycle's invoice, the contract keeps it, and each renewal order records it with its method and the tax Stripe charged on it.
// Real routes, the real invoice.paid path, Postgres and the fake Stripe.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { stripeEvent } from "../checkout/test-support.ts";
import { orderLines, orders, paymentTransactions, sellingPlans, shippingRates, shippingZones, subscriptionContracts } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { outstanding } from "../orders/edit-balance.ts";
import { setLogSink } from "../ops/log.ts";
import { writeCart } from "../cart/cart.ts";
import { GROUP_BODY, deliver, invoiceObject, planCart, startCheckout, subscriptionSessionEvent, world } from "./test-support.ts";
import { fakeDeps } from "../checkout/test-support.ts";
import { createApp } from "../server.ts";
import { withInvoiceLines } from "../webhooks/stripe.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import type { World } from "./test-support.ts";
import { API_VERSION } from "../http/api-version.ts";
import { adminGid } from "../admin-graphql/gids.ts";
import { ADMIN_TOKEN } from "../customer/test-support.ts";

describe("a renewal's shipping", () => {
  let w: World;
  let restoreLog: () => void;
  let weekly: string;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("renewship");
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    weekly = `gid://shopify/SellingPlan/${plan.legacyId}`;
    const zoneId = randomUUIDv7();
    await w.t.db.insert(shippingZones).values({ orgId: w.shop.orgId, id: zoneId, name: "Canada", countries: ["CA"], regions: [] });
    await w.t.db.insert(shippingRates).values({ orgId: w.shop.orgId, id: randomUUIDv7(), zoneId, name: "Courier", kind: "flat", amountMinor: 500n });
  });
  after(async () => { restoreLog(); await settleBackgroundEmails(); await w.t.drop(); });

  const invariantsHold = async () => {
    const found = await checkInvariants(w.t.pool);
    assert.deepEqual(found, [], formatViolations(found));
  };
  /** One B (9.00) every week, shipped by Courier (5.00). */
  const subscribe = async (subscription: string, email: string) => {
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: weekly }], email));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email, subscription, invoice: `in_first_${subscription}` }))).status, 200);
    return started;
  };
  /** A cycle's invoice as Stripe makes it: the plan's line and the shipping line, each with its own tax. */
  const renewalInvoice = (checkoutId: string, subscription: string, id: string, tax: { line: number; shipping: number }) => {
    const inv = invoiceObject(w, checkoutId, { id, subscription, total: 900 + 500 + tax.line + tax.shipping, tax: tax.line + tax.shipping, intent: `pi_${id}` });
    const period = inv.lines.data[0].period;
    return { ...inv, lines: { data: [
      { id: `il_item_${id}`, amount: 900, quantity: 1, period, ...(tax.line ? { taxes: [{ amount: tax.line, tax_behavior: "exclusive" }] } : {}) },
      { id: `il_ship_${id}`, amount: 500, quantity: 1, period, ...(tax.shipping ? { taxes: [{ amount: tax.shipping, tax_behavior: "exclusive" }] } : {}) },
    ] } };
  };
  const renewalOrder = async (invoiceId: string) => (await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeInvoiceId, invoiceId))))[0];

  test("the checkout's shipping line recurs on the plan's schedule, so Stripe bills it on every cycle", async () => {
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: weekly }], "params@example.com"));
    const shipping = (started.session.params.line_items ?? []).filter((i) => !i.price_data?.product_data?.metadata);
    assert.deepEqual(shipping.map((i) => [i.price_data!.product_data!.name, i.price_data!.unit_amount, i.price_data!.recurring]), [["Courier", 500, { interval: "week", interval_count: 1 }]]);
  });

  test("a renewal order carries the shipping Stripe billed: its rate, its method, the total Stripe took, and a balanced ledger", async () => {
    const started = await subscribe("sub_ship_plain", "plain@example.com");
    const [contract] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.stripeSubscriptionId, "sub_ship_plain"));
    assert.equal(contract.deliveryPriceMinor, 500n, "the contract keeps the shipping each cycle charges");

    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", renewalInvoice(started.checkout.id, "sub_ship_plain", "in_ship_plain", { line: 0, shipping: 0 })))).status, 200);
    const order = await renewalOrder("in_ship_plain");
    assert.deepEqual([order.subtotalMinor, order.shippingMinor, order.taxMinor, order.totalMinor, order.capturedMinor], [900n, 500n, 0n, 1400n, 1400n]);
    assert.equal(order.holdReason, null, "Stripe's total is the order's total");
    assert.equal(order.financialStatus, "paid");
    assert.equal((order.shippingMethod as { title: string; amountMinor: string }).title, "Courier");
    assert.equal((order.shippingMethod as { title: string; amountMinor: string }).amountMinor, "500");
    const sales = await w.t.db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, w.shop.orgId), eq(paymentTransactions.orderId, order.id)));
    assert.deepEqual(sales.map((s) => [s.kind, s.status, s.amountMinor]), [["sale", "succeeded", 1400n]]);
    await invariantsHold();

    // A refund of that order computes its shipping; an edit of it owes only what the edit adds.
    const suggested = await (await w.admin(`/orders/${order.id}/refunds/suggest`, { refundLineItems: [] })).json();
    assert.equal(suggested.suggestedRefund.shipping.maximumRefundableMinor, "500");
    const edit = await w.admin(`/orders/${order.id}/edits`, { by: "review owner", changes: [{ op: "add", variantId: w.shop.A.id, quantity: 1 }] });
    assert.equal(edit.status, 201, await edit.text());
    const edited = await renewalOrder("in_ship_plain");
    assert.equal(await outstanding(w.t.db, edited), 2000n, "the renewal is paid, shipping included; the edit owes its one A");
    await invariantsHold();
  });

  test("a session made before sessions recorded recurring shipping charged its shipping once: its renewals bill the lines alone, with no hold", async () => {
    // Codex SUBREV1 P2 2: the earlier writer's session (CAD 9.00 item, CAD 5.00 shipping charged once) completed by this code.
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: weekly }], "upgrade@example.com"));
    const event = subscriptionSessionEvent(w, started, { email: "upgrade@example.com", subscription: "sub_ship_upgrade", invoice: "in_first_sub_ship_upgrade" });
    const session = event.data.object as unknown as { metadata: Record<string, string> };
    session.metadata = { org_id: w.shop.orgId, checkout_id: started.checkout.id };
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const [contract] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.stripeSubscriptionId, "sub_ship_upgrade"));
    assert.equal(contract.deliveryPriceMinor, 0n, "the session never asked Stripe to bill shipping again");
    const inv = invoiceObject(w, started.checkout.id, { id: "in_ship_upgrade", subscription: "sub_ship_upgrade", total: 900, intent: "pi_in_ship_upgrade" });
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", inv))).status, 200);
    const order = await renewalOrder("in_ship_upgrade");
    assert.deepEqual([order.shippingMinor, order.totalMinor, order.capturedMinor, order.holdReason], [0n, 900n, 900n, null]);
    await invariantsHold();
  });

  test("with tax on the invoice, each line keeps its own tax and the shipping line's tax is the order's shipping tax", async () => {
    const started = await subscribe("sub_ship_tax", "taxed@example.com");
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", renewalInvoice(started.checkout.id, "sub_ship_tax", "in_ship_tax", { line: 105, shipping: 65 })))).status, 200);
    const order = await renewalOrder("in_ship_tax");
    assert.deepEqual([order.shippingMinor, order.taxMinor, order.shippingTaxMinor, order.totalMinor, order.capturedMinor], [500n, 170n, 65n, 1570n, 1570n]);
    assert.equal(order.attentionReason, null, "every tax is matched");
    const [line] = await w.t.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id)));
    assert.deepEqual([line.taxMinor, line.taxReference, line.taxRecoveryState], [105n, "il_item_in_ship_tax", "known"]);
    await invariantsHold();
  });

  test("an item and shipping at the same price, with the same tax, each keep their tax on the renewal, in either invoice line order", async () => {
    // Codex SUBREV1 P2 1: one CAD 9.00 item, CAD 9.00 shipping, explicit exclusive tax of 1.17 on each.
    await w.t.db.update(shippingRates).set({ amountMinor: 900n }).where(eq(shippingRates.orgId, w.shop.orgId));
    try {
      for (const [n, swap] of [[1, false], [2, true]] as const) {
        const started = await subscribe(`sub_ship_equal${n}`, `equal${n}@example.com`);
        const id = `in_ship_equal${n}`;
        const inv = invoiceObject(w, started.checkout.id, { id, subscription: `sub_ship_equal${n}`, total: 2034, tax: 234, intent: `pi_${id}` });
        const period = inv.lines.data[0].period;
        const item = { id: `il_item_${id}`, amount: 900, quantity: 1, period, taxes: [{ amount: 117, tax_behavior: "exclusive" }] };
        const ship = { id: `il_ship_${id}`, amount: 900, quantity: 1, period, taxes: [{ amount: 117, tax_behavior: "exclusive" }] };
        assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", { ...inv, lines: { data: swap ? [ship, item] : [item, ship] } }))).status, 200);
        const order = await renewalOrder(id);
        assert.deepEqual([order.shippingMinor, order.taxMinor, order.shippingTaxMinor, order.totalMinor, order.attentionReason, order.holdReason], [900n, 234n, 117n, 2034n, null, null]);
        const [line] = await w.t.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id)));
        assert.deepEqual([line.taxMinor, line.taxRecoveryState], [117n, "known"]);
      }
      await invariantsHold();
    } finally {
      await w.t.db.update(shippingRates).set({ amountMinor: 500n }).where(eq(shippingRates.orgId, w.shop.orgId));
    }
  });

  // Codex SUBREV1 P2 6: Stripe takes at most 20 recurring items in a subscription session. A cart of 20 plan lines was valid with its shipping charged once;
  // its shipping keeps being charged once (and its renewals bill no shipping) rather than taking a 21st recurring slot. 19 lines leave room for it.
  for (const [count, recurs] of [[19, true], [20, false]] as const) {
    test(`${count} plan lines: the session has ${recurs ? "20 recurring items, the shipping one of them" : "20 recurring items and the shipping charged once"}`, async () => {
      const { cart } = await writeCart(w.shop.ctx, { kind: "create", input: { buyerIdentity: { email: `lines${count}@example.com` },
        lines: Array.from({ length: count }, (_, i) => ({ merchandiseId: w.shop.B.gid, quantity: 1, sellingPlanId: weekly, attributes: [{ key: "label", value: `Box ${i + 1}` }] })) } });
      const started = await startCheckout(w, { token: cart!.credentials.token, key: cart!.credentials.key, id: cart!.cart.id });
      const items = started.session.params.line_items ?? [];
      assert.equal(items.filter((i) => i.price_data?.recurring).length, 20);
      const shipping = items.filter((i) => !i.price_data?.product_data?.metadata);
      assert.deepEqual(shipping.map((i) => [i.price_data!.unit_amount, Boolean(i.price_data!.recurring)]), [[500, recurs]]);
      assert.equal(started.session.params.metadata?.archway_recurring_shipping_minor, recurs ? "500" : undefined, "what the contract will renew");
    });
  }

  test("a replayed cycle invoice makes no second order and no second sale", async () => {
    const started = await subscribe("sub_ship_replay", "replay@example.com");
    const inv = renewalInvoice(started.checkout.id, "sub_ship_replay", "in_ship_replay", { line: 0, shipping: 0 });
    for (let i = 0; i < 3; i++) assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", inv))).status, 200);
    const made = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeInvoiceId, "in_ship_replay")));
    assert.equal(made.length, 1);
    const sales = await w.t.db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, w.shop.orgId), eq(paymentTransactions.orderId, made[0].id)));
    assert.deepEqual(sales.map((s) => s.amountMinor), [1400n]);
    await invariantsHold();
  });

  // Codex SUBREV1 P2 7: a renewal of a local delivery goes to the zone's location, as its signup did, not to the default location.
  test("a renewal of a local delivery is routed to the zone's location, as the signup was", async () => {
    const started = await subscribe("sub_ship_local", "local@example.com");
    const downtown = randomUUIDv7();
    await w.t.pool.query("insert into base.cm__locations (org_id, id, name, is_default, fulfillment_priority) values ($1, $2, 'Downtown', false, 100)", [w.shop.orgId, downtown]);
    await w.t.pool.query("insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand) values ($1, $2, $3, 50)", [w.shop.orgId, w.shop.B.id, downtown]);
    await w.t.pool.query("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, reason) values ($1, gen_random_uuid(), $2, $3, 50, 'seed')", [w.shop.orgId, w.shop.B.id, downtown]);
    assert.equal((await w.admin(`/locations/${downtown}/local-delivery`, { enabled: true }, "PUT")).status, 200);
    const zone = await w.admin(`/locations/${downtown}/local-delivery/zones`, { name: "Downtown", kind: "postcodes", country: "CA", postcodes: ["M5V*"], priceMinor: 500 });
    assert.equal(zone.status, 201, await zone.clone().text());
    const zoneId = ((await zone.json()) as { zone: { id: string } }).zone.id;
    // The signup chose the zone's rate for M5V 1A1 (the fixture's address), as a local delivery checkout records it.
    const [contract] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.stripeSubscriptionId, "sub_ship_local"));
    await w.t.db.update(orders).set({ shippingMethod: { title: "Downtown", amountMinor: "500", kind: "local_delivery", rateId: `local:${zoneId}` } }).where(eq(orders.id, contract.originOrderId!));
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", renewalInvoice(started.checkout.id, "sub_ship_local", "in_ship_local", { line: 0, shipping: 0 })))).status, 200);
    const order = await renewalOrder("in_ship_local");
    const { rows } = await w.t.pool.query("select location_id, status from base.cm__fulfillment_orders where org_id = $1 and order_id = $2 and status = 'open'", [w.shop.orgId, order.id]);
    assert.deepEqual(rows.map((r) => r.location_id), [downtown]);
    await invariantsHold();
  });

  // Codex SUBREV3 P2 5: a renewal whose shipping is waived (a 20-line all-trial cart: docs/subscriptions.md) still goes by the method the shopper chose,
  // a local delivery from Downtown, at no charge: its order keeps the method and its fulfilment is at Downtown, like the paid local delivery above.
  // Codex SUBREV4 P2 6: with automatic fulfilment on, the renewal is routed to the zone's location before its payment settles (which fulfils it), as a
  // checkout's order is; it is fulfilled at Downtown, not at the location the stock was first committed at.
  for (const autoFulfill of [false, true]) {
  test(`a renewal whose shipping is waived keeps the shopper's local delivery method and its location${autoFulfill ? ", with automatic fulfilment" : ""}`, async () => {
    const sub = autoFulfill ? "sub_ship_waived_auto" : "sub_ship_waived";
    const started = await subscribe(sub, `${sub}@example.com`);
    const downtown = randomUUIDv7();
    await w.t.pool.query("insert into base.cm__locations (org_id, id, name, is_default, fulfillment_priority) values ($1, $2, $3, false, 100)", [w.shop.orgId, downtown, `Downtown ${sub}`]);
    await w.t.pool.query("insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand) values ($1, $2, $3, 50)", [w.shop.orgId, w.shop.B.id, downtown]);
    await w.t.pool.query("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, reason) values ($1, gen_random_uuid(), $2, $3, 50, 'seed')", [w.shop.orgId, w.shop.B.id, downtown]);
    assert.equal((await w.admin(`/locations/${downtown}/local-delivery`, { enabled: true }, "PUT")).status, 200);
    const zone = await w.admin(`/locations/${downtown}/local-delivery/zones`, { name: `Downtown ${sub}`, kind: "postcodes", country: "CA", postcodes: ["M5V*"], priceMinor: 465 });
    assert.equal(zone.status, 201, await zone.clone().text());
    const zoneId = ((await zone.json()) as { zone: { id: string } }).zone.id;
    // The signup chose the zone's rate, and its shipping was waived: the order keeps the method at 0, and the contract bills no shipping.
    const [contract] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.stripeSubscriptionId, sub));
    await w.t.db.update(orders).set({ shippingMethod: { title: `Downtown ${sub}`, amountMinor: "0", kind: "local_delivery", rateId: `local:${zoneId}` } }).where(eq(orders.id, contract.originOrderId!));
    await w.t.db.update(subscriptionContracts).set({ deliveryPriceMinor: 0n }).where(eq(subscriptionContracts.id, contract.id));
    const inv = invoiceObject(w, started.checkout.id, { id: `in_${sub}`, subscription: sub, total: 900, tax: 0, intent: `pi_in_${sub}` });
    const settings = async (value: "ALL" | "NONE") => {
      const cur = (await (await w.admin("/checkout-settings", undefined, "GET")).json()) as { version: number };
      assert.equal((await w.admin("/checkout-settings", { autoFulfill: value, expectedVersion: cur.version }, "PATCH")).status, 200);
    };
    if (autoFulfill) { assert.equal((await w.admin("/order-risk-settings", { holdHighRiskOrders: false }, "PUT")).status, 200); await settings("ALL"); }
    try {
      assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", { ...inv, lines: { data: [{ id: `il_item_${sub}`, amount: 900, quantity: 1, period: inv.lines.data[0].period }] } }))).status, 200);
    } finally { if (autoFulfill) await settings("NONE"); }
    const order = await renewalOrder(`in_${sub}`);
    assert.deepEqual([order.shippingMinor, order.totalMinor, order.holdReason], [0n, 900n, null]);
    assert.deepEqual(order.shippingMethod, { title: `Downtown ${sub}`, amountMinor: "0", kind: "local_delivery", rateId: `local:${zoneId}` });
    // Where the goods leave from: the fulfilment made (automatic fulfilment on), or the open fulfilment order waiting for a person (off).
    const { rows } = autoFulfill
      ? await w.t.pool.query("select location_id from base.cm__fulfillments where org_id = $1 and order_id = $2", [w.shop.orgId, order.id])
      : await w.t.pool.query("select location_id from base.cm__fulfillment_orders where org_id = $1 and order_id = $2 and status = 'open'", [w.shop.orgId, order.id]);
    assert.deepEqual(rows.map((r) => r.location_id), [downtown]);
    await invariantsHold();
  });
  }

  // Codex SUBREV3 P2 6: a merchant names the 9.00 rate "Tee" and sells a 9.00 Tee. The invoice's two lines read alike, with 1.17 and 0.45 tax: the
  // matcher cannot tell the shipping line, so the order's shipping tax is unknown and its line is in tax review. A shipping refund waits for the review
  // (409, saying why) instead of returning 9.00 with no tax. The line's own refund still works.
  test("a shipping refund waits for the tax review when the renewal could not tell its shipping line from a line of the same name and price", async () => {
    const started = await subscribe("sub_ship_named_tee", "named-tee@example.com");
    const [contract] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.stripeSubscriptionId, "sub_ship_named_tee"));
    await w.t.db.update(orders).set({ shippingMethod: { title: "Tee", amountMinor: "900" } }).where(eq(orders.id, contract.originOrderId!));
    await w.t.db.update(subscriptionContracts).set({ deliveryPriceMinor: 900n }).where(eq(subscriptionContracts.id, contract.id));
    const inv = invoiceObject(w, started.checkout.id, { id: "in_ship_named_tee", subscription: "sub_ship_named_tee", total: 1962, tax: 162, intent: "pi_in_ship_named_tee" });
    const period = inv.lines.data[0].period;
    const line = (id: string, tax: number) => ({ id, amount: 900, quantity: 1, period, description: "1 × Tee (at $9.00 / week)", taxes: [{ amount: tax, tax_behavior: "exclusive" }] });
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", { ...inv, lines: { data: [line("il_named_a", 117), line("il_named_b", 45)] } }))).status, 200);
    const order = await renewalOrder("in_ship_named_tee");
    assert.deepEqual([order.shippingMinor, order.shippingTaxMinor, order.totalMinor], [900n, null, 1962n]);
    const refused = await w.admin(`/orders/${order.id}/refunds`, { shipping: { fullRefund: true } });
    assert.equal(refused.status, 409, await refused.clone().text());
    assert.match(await refused.text(), /shipping tax .* is not known until the tax review of its lines is done/);
    assert.equal((await w.admin(`/orders/${order.id}/refunds`, { shipping: { amount: "9.00" } })).status, 409, "a shipping refund asked by amount waits too");
    // The line's refund would count all 1.62 of tax as the line's (10.62), while the invoice supports 10.17 or 9.45. It waits too,
    // in the preview as in the refund.
    const [teeLine] = await w.t.db.select().from(orderLines).where(eq(orderLines.orderId, order.id));
    const lineItems = [{ lineItemId: teeLine.id, quantity: 1, restockType: "NO_RESTOCK" }];
    for (const path of ["refunds/suggest", "refunds"]) {
      const waits = await w.admin(`/orders/${order.id}/${path}`, { refundLineItems: lineItems });
      assert.equal(waits.status, 409, `${path}: ${await waits.clone().text()}`);
      assert.match(await waits.text(), /shipping tax .* is not known until the tax review of its lines is done/);
    }
    // A person clears the review with the line's 1.17: the line refunds 10.17 and the shipping 9.00 with the other 0.45.
    const cleared = await w.admin(`/orders/${order.id}/lines/${teeLine.id}/clear-tax-review`, { taxMinor: 117, reason: "invoice line il_named_a" });
    assert.ok(cleared.status < 300, await cleared.clone().text());
    const refunded = async (body: object) => {
      const res = await w.admin(`/orders/${order.id}/refunds`, body);
      assert.equal(res.status, 201, await res.clone().text());
      return ((await res.json()) as { refund: { amountMinor: number } }).refund.amountMinor;
    };
    assert.equal(await refunded({ refundLineItems: lineItems }), 1017);
    assert.equal(await refunded({ shipping: { fullRefund: true } }), 945);
    await invariantsHold();
  });

  // Codex SUBREV4 P2 3: the same "Tee" rate, with no tax on the item and 0.45 on the shipping (18.45). Cleared to a tax of zero, the item's tax is known:
  // the order's 0.45 is the shipping's, so the shipping refunds 9.45 and the Tee 9.00 (not 9.00 and 9.45).
  test("a renewal whose item tax is cleared to zero refunds the order's tax with the shipping", async () => {
    const started = await subscribe("sub_ship_zero_tee", "zero-tee@example.com");
    const [contract] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.stripeSubscriptionId, "sub_ship_zero_tee"));
    await w.t.db.update(orders).set({ shippingMethod: { title: "Tee", amountMinor: "900" } }).where(eq(orders.id, contract.originOrderId!));
    await w.t.db.update(subscriptionContracts).set({ deliveryPriceMinor: 900n }).where(eq(subscriptionContracts.id, contract.id));
    const inv = invoiceObject(w, started.checkout.id, { id: "in_ship_zero_tee", subscription: "sub_ship_zero_tee", total: 1845, tax: 45, intent: "pi_in_ship_zero_tee" });
    const line = (id: string, tax: number) => ({ id, amount: 900, quantity: 1, period: inv.lines.data[0].period, description: "1 × Tee (at $9.00 / week)", taxes: [{ amount: tax, tax_behavior: "exclusive" }] });
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", { ...inv, lines: { data: [line("il_zero_a", 0), line("il_zero_b", 45)] } }))).status, 200);
    const order = await renewalOrder("in_ship_zero_tee");
    assert.deepEqual([order.shippingTaxMinor, order.totalMinor], [null, 1845n]);
    const [teeLine] = await w.t.db.select().from(orderLines).where(eq(orderLines.orderId, order.id));
    assert.equal(teeLine.taxRecoveryState, "review");
    const cleared = await w.admin(`/orders/${order.id}/lines/${teeLine.id}/clear-tax-review`, { taxMinor: 0, reason: "invoice line il_zero_a" });
    assert.ok(cleared.status < 300, await cleared.clone().text());
    const refunded = async (body: object) => {
      const res = await w.admin(`/orders/${order.id}/refunds`, body);
      assert.equal(res.status, 201, await res.clone().text());
      return ((await res.json()) as { refund: { amountMinor: number } }).refund.amountMinor;
    };
    assert.deepEqual([await refunded({ shipping: { fullRefund: true } }), await refunded({ refundLineItems: [{ lineItemId: teeLine.id, quantity: 1, restockType: "NO_RESTOCK" }] })], [945, 900]);
    await invariantsHold();
  });

  // A refund of the Tee and all the shipping that states its amount is checked against the same shipping tax the
  // refund calculation gives the shipping (the order's tax less the lines', once the review is cleared), through REST transactions and GraphQL
  // refundCreate alike. Shopify accepts an amount-stated refund that equals the calculated total.
  for (const named of [{ line: 117, total: 1962, stated: "19.62" }, { line: 0, total: 1845, stated: "18.45" }]) {
    for (const via of ["rest", "graphql"] as const) {
      test(`a renewal cleared to ${named.line} refunds the Tee and all shipping at a stated ${named.stated} (${via})`, async () => {
        const subscription = `sub_a3_${named.line}_${via}`;
        const started = await subscribe(subscription, `${subscription}@example.com`);
        const [contract] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.stripeSubscriptionId, subscription));
        await w.t.db.update(orders).set({ shippingMethod: { title: "Tee", amountMinor: "900" } }).where(eq(orders.id, contract.originOrderId!));
        await w.t.db.update(subscriptionContracts).set({ deliveryPriceMinor: 900n }).where(eq(subscriptionContracts.id, contract.id));
        const id = `in_a3_${named.line}_${via}`;
        const inv = invoiceObject(w, started.checkout.id, { id, subscription, total: named.total, tax: named.line + 45, intent: `pi_${id}` });
        const line = (lineId: string, tax: number) => ({ id: lineId, amount: 900, quantity: 1, period: inv.lines.data[0].period, description: "1 × Tee (at $9.00 / week)", taxes: [{ amount: tax, tax_behavior: "exclusive" }] });
        assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", { ...inv, lines: { data: [line(`il_${id}_a`, named.line), line(`il_${id}_b`, 45)] } }))).status, 200);
        const order = await renewalOrder(id);
        assert.deepEqual([order.shippingTaxMinor, order.totalMinor], [null, BigInt(named.total)]);
        const [teeLine] = await w.t.db.select().from(orderLines).where(eq(orderLines.orderId, order.id));
        const cleared = await w.admin(`/orders/${order.id}/lines/${teeLine.id}/clear-tax-review`, { taxMinor: named.line, reason: "invoice line a" });
        assert.ok(cleared.status < 300, await cleared.clone().text());
        let refusal = "";
        if (via === "rest") {
          const res = await w.admin(`/orders/${order.id}/refunds`, { refundLineItems: [{ lineItemId: teeLine.id, quantity: 1, restockType: "NO_RESTOCK" }],
            shipping: { fullRefund: true }, transactions: [{ amount: named.stated, kind: "REFUND" }] });
          if (res.status !== 201) refusal = await res.text();
        } else {
          const key = randomUUIDv7();
          const res = await w.app.request(`/admin/api/${API_VERSION}/graphql.json`, { method: "POST",
            headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN, "idempotency-key": key },
            body: JSON.stringify({ query: "mutation($input: RefundInput!, $key: String!) { refundCreate(input: $input) @idempotent(key: $key) { refund { id } userErrors { field message } } }", variables: { key, input: {
              orderId: adminGid("Order", order.legacyId), refundLineItems: [{ lineItemId: `gid://shopify/LineItem/${teeLine.id}`, quantity: 1 }], shipping: { fullRefund: true },
              transactions: [{ orderId: adminGid("Order", order.legacyId), amount: named.stated, kind: "REFUND", gateway: "stripe" }] } } }) });
          const json = await res.json() as { data?: { refundCreate?: { userErrors: unknown[] } }; errors?: unknown };
          if (json.errors || json.data?.refundCreate?.userErrors.length) refusal = JSON.stringify(json);
        }
        assert.equal(refusal, "", "the calculated total is accepted");
        const { rows: [stored] } = await w.t.pool.query(`select r.amount_minor::int as amount, r.shipping_minor::int as shipping, r.tax_minor::int as tax, l.amount_minor::int as line,
          l.tax_minor::int as line_tax from base.cm__refunds r join base.cm__refund_lines l on l.refund_id = r.id where r.order_id = $1`, [order.id]);
        assert.deepEqual(stored, { amount: named.total, shipping: 900, tax: named.line + 45, line: 900, line_tax: named.line });
        await invariantsHold();
      });
    }
  }

  // The wait is only for a renewal whose order tax cannot be split. With no tax, or with a known shipping tax, a line in review
  // does not stop a refund, and the shipping refunds with its own tax.
  for (const tax of [{ line: 0, shipping: 0 }, { line: 117, shipping: 65 }]) {
    test(`a renewal with a line in tax review and ${tax.line ? "a known shipping tax" : "no tax"} refunds its shipping and its line`, async () => {
      const subscription = `sub_review_${tax.line}`;
      const started = await subscribe(subscription, `${subscription}@example.com`);
      assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", renewalInvoice(started.checkout.id, subscription, `in_${subscription}`, tax)))).status, 200);
      const order = await renewalOrder(`in_${subscription}`);
      const [line] = await w.t.db.select().from(orderLines).where(eq(orderLines.orderId, order.id));
      // Forced: the line in review, and (with no tax) a shipping tax that is not known.
      await w.t.pool.query("update base.cm__order_lines set tax_recovery_state = 'review' where id = $1", [line.id]);
      if (!tax.line) await w.t.pool.query("update base.cm__orders set shipping_tax_minor = null where id = $1", [order.id]);
      const refunded = async (body: object) => {
        const res = await w.admin(`/orders/${order.id}/refunds`, body);
        assert.equal(res.status, 201, await res.clone().text());
        return ((await res.json()) as { refund: { amountMinor: number } }).refund.amountMinor;
      };
      assert.equal(await refunded({ shipping: { fullRefund: true } }), 500 + tax.shipping);
    });
  }

  // A renewal of digital lines ships nothing: a waived (0.00) renewal does not keep the method its signup order happened to carry.
  test("a renewal of digital lines carries no delivery method", async () => {
    const started = await subscribe("sub_digital_renewal", "digital-renewal@example.com");
    const [contract] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.stripeSubscriptionId, "sub_digital_renewal"));
    await w.t.db.update(subscriptionContracts).set({ deliveryPriceMinor: 0n, lines: contract.lines.map((l) => ({ ...l, requiresShipping: false })) }).where(eq(subscriptionContracts.id, contract.id));
    const inv = invoiceObject(w, started.checkout.id, { id: "in_digital_renewal", subscription: "sub_digital_renewal", total: 900, tax: 0, intent: "pi_in_digital_renewal" });
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", { ...inv, lines: { data: [{ id: "il_digital", amount: 900, quantity: 1, period: inv.lines.data[0].period }] } }))).status, 200);
    const order = await renewalOrder("in_digital_renewal");
    assert.deepEqual([order.totalMinor, order.shippingMinor, order.shippingMethod], [900n, 0n, null]);
  });

  // Another org's paged invoice (same Stripe account) is not this shop's to read, so a shop with no client answers it 200, as one with a client does.
  test("a shop with no Stripe client answers another org's paged invoice 200 and makes nothing", async () => {
    const started = await subscribe("sub_other_org", "other-org@example.com");
    const inv = invoiceObject(w, started.checkout.id, { id: "in_other_org", subscription: "sub_other_org", total: 1400, tax: 0, intent: null });
    const event = stripeEvent("invoice.paid", { ...inv, parent: { subscription_details: { ...inv.parent.subscription_details, metadata: { ...inv.parent.subscription_details.metadata, org_id: "00000000-0000-7000-8000-000000000000" } } }, lines: { data: inv.lines.data, has_more: true } });
    const keyless = await createApp(w.t.db, fakeDeps(w.stripe, { stripe: undefined }), { admin: {}, outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}) });
    const res = await deliver(keyless, w.shop.orgId, event);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await renewalOrder("in_other_org"), undefined);
    // The route passes another org's event over before it is read (notOurs). The read itself leaves it as it came too, so no other caller fails it.
    const read = (await withInvoiceLines(undefined, w.shop.orgId, event)).data.object as { archway_lines_lookup?: string };
    assert.equal(read.archway_lines_lookup, undefined);
  });

  // Codex SUBREV3 P2 7: a shop whose webhook secret is set but whose Stripe key is absent gets a paged renewal invoice (ten 9.00 lines with 1.17 tax,
  // 5.00 shipping with 0.65 tax, 107.35) that names no payment intent. With no client to read the rest of the lines or the payments, the event is not
  // consumed: no 2xx and no order, as when the read fails. Redelivered once the client is there, it makes the whole order, with its sale.
  // Named: the event names its payment intent (an older API version), so only the lines are missing.
  for (const named of [false, true]) {
  test(`a paged invoice ${named ? "naming its" : "with no"} payment intent is not consumed while the shop has no Stripe client, and its redelivery makes the whole order`, async () => {
    const subscription = named ? "sub_keyless_named" : "sub_keyless";
    const id = named ? "in_keyless_named" : "in_keyless";
    const { cart } = await writeCart(w.shop.ctx, { kind: "create", input: { buyerIdentity: { email: `${subscription}@example.com` },
      lines: Array.from({ length: 10 }, (_, i) => ({ merchandiseId: w.shop.B.gid, quantity: 1, sellingPlanId: weekly, attributes: [{ key: "label", value: `Keyless ${i + 1}` }] })) } });
    const started = await startCheckout(w, { token: cart!.credentials.token, key: cart!.credentials.key, id: cart!.cart.id });
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: `${subscription}@example.com`, subscription, invoice: `in_first_${subscription}` }))).status, 200);
    const inv = invoiceObject(w, started.checkout.id, { id, subscription, total: 10735, tax: 1235, intent: named ? `pi_${id}` : null });
    const period = inv.lines.data[0].period;
    const items = Array.from({ length: 10 }, (_, i) => ({ id: `il_${id}${i}`, amount: 900, quantity: 1, period, taxes: [{ amount: 117, tax_behavior: "exclusive" }] }));
    const ship = { id: `il_${id}_ship`, amount: 500, quantity: 1, period, taxes: [{ amount: 65, tax_behavior: "exclusive" }] };
    w.stripe.invoiceLines.set(id, [...items, ship]);
    w.stripe.paidInvoice(id, `pi_${id}`, 10735, `ch_${id}`);
    const event = stripeEvent("invoice.paid", { ...inv, lines: { data: items, has_more: true } });
    const keyless = await createApp(w.t.db, fakeDeps(w.stripe, { stripe: undefined }), { admin: {}, outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}) });
    const first = await deliver(keyless, w.shop.orgId, event);
    assert.ok(first.status >= 300, `the keyless shop answered ${first.status}`);
    assert.equal(await renewalOrder(id), undefined, "no order from a partial page");
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const order = await renewalOrder(id);
    assert.deepEqual([order.totalMinor, order.shippingTaxMinor, order.stripePaymentIntentId, order.holdReason], [10735n, 65n, `pi_${id}`, null]);
    await invariantsHold();
  });
  }

  // The same rule for an invoice whose lines arrive whole but that names no payment intent: with no client to list its payments, the sale could not be
  // tied to a payment intent (no refund could reach it). The event is not consumed; redelivered with the client, the order has its intent.
  test("an invoice with no payment intent is not consumed while the shop has no Stripe client", async () => {
    const started = await subscribe("sub_keyless_whole", "keyless-whole@example.com");
    const inv = { ...renewalInvoice(started.checkout.id, "sub_keyless_whole", "in_keyless_whole", { line: 0, shipping: 0 }) } as Record<string, unknown>;
    delete inv.payment_intent;
    w.stripe.paidInvoice("in_keyless_whole", "pi_keyless_whole", 1400, "ch_keyless_whole");
    const keyless = await createApp(w.t.db, fakeDeps(w.stripe, { stripe: undefined }), { admin: {}, outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}) });
    const first = await deliver(keyless, w.shop.orgId, stripeEvent("invoice.paid", inv));
    assert.ok(first.status >= 300, `the keyless shop answered ${first.status}`);
    assert.equal(await renewalOrder("in_keyless_whole"), undefined);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", inv))).status, 200);
    assert.equal((await renewalOrder("in_keyless_whole")).stripePaymentIntentId, "pi_keyless_whole");
    await invariantsHold();
  });

  // Codex SUBREV2 P2 3: Stripe embeds at most 10 lines in an invoice event; an 11-line renewal arrives with `has_more` and the rest are read from
  // Stripe before tax is matched. Ten 9.00 plan lines with 1.17 tax each and the 5.00 shipping line with 0.65 tax: 107.35.
  test("an invoice whose lines arrive in pages is the same renewal as one whose lines arrive whole, with the same shipping refund", async () => {
    const tenLines = async (subscription: string) => {
      const { cart } = await writeCart(w.shop.ctx, { kind: "create", input: { buyerIdentity: { email: `${subscription}@example.com` },
        lines: Array.from({ length: 10 }, (_, i) => ({ merchandiseId: w.shop.B.gid, quantity: 1, sellingPlanId: weekly, attributes: [{ key: "label", value: `Box ${i + 1}` }] })) } });
      const started = await startCheckout(w, { token: cart!.credentials.token, key: cart!.credentials.key, id: cart!.cart.id });
      assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: `${subscription}@example.com`, subscription, invoice: `in_first_${subscription}` }))).status, 200);
      return started;
    };
    const invoiceOf = (checkoutId: string, subscription: string, id: string) => {
      const inv = invoiceObject(w, checkoutId, { id, subscription, total: 10735, tax: 1235, intent: `pi_${id}` });
      const period = inv.lines.data[0].period;
      const items = Array.from({ length: 10 }, (_, i) => ({ id: `il_item${i}_${id}`, amount: 900, quantity: 1, period, taxes: [{ amount: 117, tax_behavior: "exclusive" }] }));
      const ship = { id: `il_ship_${id}`, amount: 500, quantity: 1, period, taxes: [{ amount: 65, tax_behavior: "exclusive" }] };
      return { inv, all: [...items, ship], shipFirst: [ship, ...items] };
    };
    const outcome = async (id: string) => {
      const order = await renewalOrder(id);
      const lines = await w.t.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id)));
      const suggested = await (await w.admin(`/orders/${order.id}/refunds/suggest`, { refundLineItems: [], shipping: { fullRefund: true } })).json();
      return { order: [order.totalMinor, order.taxMinor, order.shippingTaxMinor, order.attentionReason, order.holdReason], lineTax: lines.map((l) => l.taxMinor),
        shippingRefund: [suggested.suggestedRefund.shipping.amountMinor, suggested.suggestedRefund.shipping.taxMinor] };
    };

    const whole = await tenLines("sub_page_whole");
    const w1 = invoiceOf(whole.checkout.id, "sub_page_whole", "in_page_whole");
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", { ...w1.inv, lines: { data: w1.all, has_more: false } }))).status, 200);
    const expected = await outcome("in_page_whole");
    assert.deepEqual(expected.order, [10735n, 1235n, 65n, null, null]);
    assert.deepEqual(expected.shippingRefund, ["500", "65"]);

    for (const [name, first] of [["paged", "all"], ["shipfirst", "shipFirst"]] as const) {
      const started = await tenLines(`sub_page_${name}`);
      const p = invoiceOf(started.checkout.id, `sub_page_${name}`, `in_page_${name}`);
      w.stripe.invoiceLines.set(`in_page_${name}`, p[first]);
      // The event carries the first page alone; the rest is Stripe's to give.
      assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", { ...p.inv, lines: { data: p[first].slice(0, 10), has_more: true } }))).status, 200);
      assert.deepEqual(await outcome(`in_page_${name}`), expected, name);
    }

    // When the rest cannot be read, no order is made from a partial page: the event fails and Stripe sends it again.
    const failing = await tenLines("sub_page_failing");
    const f = invoiceOf(failing.checkout.id, "sub_page_failing", "in_page_failing");
    w.stripe.invoiceLines.set("in_page_failing", f.all);
    const paged = stripeEvent("invoice.paid", { ...f.inv, lines: { data: f.all.slice(0, 10), has_more: true } });
    w.stripe.failInvoiceLines = true;
    try {
      assert.notEqual((await deliver(w.app, w.shop.orgId, paged)).status, 200);
      assert.equal(await renewalOrder("in_page_failing"), undefined);
    } finally { w.stripe.failInvoiceLines = false; }
    assert.equal((await deliver(w.app, w.shop.orgId, paged)).status, 200);
    assert.deepEqual(await outcome("in_page_failing"), expected);
    await invariantsHold();
  });
});
