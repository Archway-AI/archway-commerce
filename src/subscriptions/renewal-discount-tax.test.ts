// CORESUB5 item 1: a renewal Stripe billed with the contract's discount code keeps the tax Stripe charged on each line and on the shipping, and the
// order can be returned and refunded. Real routes (Admin GraphQL for the code, the signed invoice.paid webhook, the REST returns and refunds), Postgres
// and the fake Stripe. Figures by hand, 10 percent tax added on top unless a case says otherwise:
//   the contract: two Tee in Large at 9.00 on the weekly plan = 18.00 a cycle, shipped by Courier at 5.00 (or not shipped, where a case says so).
//   PCT10 (10 percent): 1.80 off the Tee line.   FIX5 (5.00 off the order): 5.00 off the Tee line.
//   PCT10, shipped, discount on the Tee only:  Tee tax 10% of 16.20 = 1.62, shipping tax 0.50, total 18.00 + 5.00 - 1.80 + 2.12 = 23.32.
//   PCT10, shipped, Stripe spreads the coupon over both lines by amount (1.41 on the Tee, 0.39 on the shipping): Tee tax 10% of 16.59 = 1.66,
//                                                shipping tax 10% of 4.61 = 0.46, total 23.00 - 1.80 + 2.12 = 23.32.
//   FIX5, shipped:   Tee tax 10% of 13.00 = 1.30, shipping tax 0.50, total 18.00 + 5.00 - 5.00 + 1.80 = 19.80.
//   PCT10, shipped, no tax: total 21.20, every tax 0.
//   PCT10, not shipped: Tee tax 1.62, total 16.20 + 1.62 = 17.82.   FIX5, not shipped, no tax: total 13.00.
//   Return one Tee of the PCT10 order, then refund it: 9.00 - 0.90 (its half of the discount) + 0.81 (its half of the tax) = 8.91.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { stripeEvent } from "../checkout/test-support.ts";
import { orderLines, orders, sellingPlans, shippingRates, shippingZones, subscriptionContracts } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { setLogSink } from "../ops/log.ts";
import { renewalLineTaxes, renewalShippingTax } from "./invoice-tax.ts";
import { ADMIN_TOKEN, GROUP_BODY, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "./test-support.ts";
import type { Json, World } from "./test-support.ts";

type Tax = { item: number; shipping: number };
type Case = { code: string; ship: boolean; discount: number; spread?: number; tax: Tax };

describe("a renewal billed with the contract's discount code keeps its tax", () => {
  let w: World;
  let restoreLog: () => void;
  let weekly: string;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("rdisctax");
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    weekly = `gid://shopify/SellingPlan/${plan.legacyId}`;
    const zoneId = randomUUIDv7();
    await w.t.db.insert(shippingZones).values({ orgId: w.shop.orgId, id: zoneId, name: "Canada", countries: ["CA"], regions: [] });
    await w.t.db.insert(shippingRates).values({ orgId: w.shop.orgId, id: randomUUIDv7(), zoneId, name: "Courier", kind: "flat", amountMinor: 500n });
    const all = { items: { all: true } };
    await createCode({ code: "PCT10", customerGets: { value: { percentage: 0.1 }, ...all }, recurringCycleLimit: 0 });
    await createCode({ code: "FIX5", customerGets: { value: { discountAmount: { amount: "5.00", appliesOnEachItem: false } }, ...all }, recurringCycleLimit: 0 });
  });
  after(async () => { restoreLog(); await settleBackgroundEmails(); await w.t.drop(); });

  const gql = async (document: string, variables: Json = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query: document, variables }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data?: any; errors?: any[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const ERRORS = "userErrors { field message code }";
  async function createCode(input: Json) {
    const data = await gql(`mutation($input: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $input) { ${ERRORS} } }`, { input });
    assert.deepEqual(data.discountCodeBasicCreate.userErrors, []);
  }

  /** Two Tee in Large every week, shipped by Courier, or (ship: false) on a session that asked Stripe for no recurring shipping, with `code` committed. */
  const subscribe = async (subscription: string, ship: boolean, code: string | null) => {
    const email = `${subscription}@example.com`;
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: weekly }], email));
    const event = subscriptionSessionEvent(w, started, { email, subscription, invoice: `in_first_${subscription}` });
    if (!ship) (event.data.object as unknown as { metadata: Record<string, string> }).metadata = { org_id: w.shop.orgId, checkout_id: started.checkout.id };
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id, { id: subscription }))).status, 200);
    const [contract] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.stripeSubscriptionId, subscription));
    assert.equal(contract.deliveryPriceMinor, ship ? 500n : 0n);
    if (code) {
      const gid = `gid://shopify/SubscriptionContract/${contract.legacyId}`;
      const draft = (await gql(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } ${ERRORS} } }`, { id: gid })).subscriptionContractUpdate.draft.id;
      const applied = await gql(`mutation($d: ID!, $c: String!) { subscriptionDraftDiscountCodeApply(draftId: $d, redeemCode: $c) { ${ERRORS} } }`, { d: draft, c: code });
      assert.deepEqual(applied.subscriptionDraftDiscountCodeApply.userErrors, []);
      const committed = await gql(`mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { ${ERRORS} } }`, { d: draft });
      assert.deepEqual(committed.subscriptionDraftCommit.userErrors, []);
    }
    return started.checkout.id;
  };

  /**
   * A cycle's invoice as Stripe makes it with an amount_off coupon: each line at its full amount with the share of the coupon Stripe gave it, the tax
   * of each line worked out on what is left, and the total less the coupon. `spread`: the coupon's share Stripe gave the shipping line.
   */
  const invoice = (checkoutId: string, subscription: string, id: string, c: Case, inclusive = false) => {
    const shipped = c.ship ? 500 : 0;
    const shipShare = c.spread ?? 0;
    const tax = c.tax.item + c.tax.shipping;
    const total = 1800 + shipped - c.discount + (inclusive ? 0 : tax);
    const base = invoiceObject(w, checkoutId, { id, subscription, total, tax, intent: `pi_${id}` });
    const period = base.lines.data[0].period;
    const taxes = (amount: number) => (amount ? { taxes: [{ amount, tax_behavior: inclusive ? "inclusive" : "exclusive" }] } : {});
    const share = (amount: number) => (amount ? { discount_amounts: [{ amount, discount: `di_${id}` }] } : {});
    return { ...base, total_discount_amounts: [{ amount: c.discount, discount: `di_${id}` }], lines: { data: [
      { id: `il_item_${id}`, amount: 1800, quantity: 2, period, ...taxes(c.tax.item), ...share(c.discount - shipShare) },
      ...(c.ship ? [{ id: `il_ship_${id}`, amount: 500, quantity: 1, period, ...taxes(c.tax.shipping), ...share(shipShare) }] : []),
    ] } };
  };
  const renewal = async (checkoutId: string, subscription: string, id: string, c: Case, inclusive = false) => {
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", invoice(checkoutId, subscription, id, c, inclusive)))).status, 200);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeInvoiceId, id)));
    const [line] = await w.t.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id)));
    return { order, line };
  };
  /** What the order says about its money and its tax, against the figures worked out by hand. */
  const shape = ({ order, line }: Awaited<ReturnType<typeof renewal>>) => ({
    total: order.totalMinor, discount: order.discountMinor, lineDiscount: line.discountMinor, lineTax: line.taxMinor, taxState: line.taxRecoveryState,
    shippingTax: order.shippingTaxMinor, attention: order.attentionReason, hold: order.holdReason,
  });
  const known = (total: number, discount: number, tax: Tax, ship = true) => ({
    total: BigInt(total), discount: BigInt(discount), lineDiscount: BigInt(discount), lineTax: BigInt(tax.item), taxState: "known",
    shippingTax: BigInt(ship ? tax.shipping : 0), attention: null, hold: null,
  });
  const invariantsHold = async () => {
    const found = await checkInvariants(w.t.pool);
    assert.deepEqual(found, [], formatViolations(found));
  };

  const CASES: [string, Case, number][] = [
    ["a percentage, shipped, discount on the Tee", { code: "PCT10", ship: true, discount: 180, tax: { item: 162, shipping: 50 } }, 2332],
    ["a percentage, shipped, coupon spread over the shipping line too", { code: "PCT10", ship: true, discount: 180, spread: 39, tax: { item: 166, shipping: 46 } }, 2332],
    ["a fixed amount, shipped", { code: "FIX5", ship: true, discount: 500, tax: { item: 130, shipping: 50 } }, 1980],
    ["a percentage, shipped, no tax", { code: "PCT10", ship: true, discount: 180, tax: { item: 0, shipping: 0 } }, 2120],
    ["a percentage, not shipped", { code: "PCT10", ship: false, discount: 180, tax: { item: 162, shipping: 0 } }, 1782],
    ["a fixed amount, not shipped, no tax", { code: "FIX5", ship: false, discount: 500, tax: { item: 0, shipping: 0 } }, 1300],
  ];
  for (const [index, [name, c, total]] of CASES.entries()) {
    test(`${name}: the order keeps Stripe's line and shipping tax, with no review and no hold`, async () => {
      const sub = `sub_dt_${index}`;
      const checkoutId = await subscribe(sub, c.ship, c.code);
      assert.deepEqual(shape(await renewal(checkoutId, sub, `in_dt_${index}`, c)), known(total, c.discount, c.tax, c.ship));
      await invariantsHold();
    });
  }

  test("the discounted order takes a return of one Tee and refunds it at 8.91", async () => {
    const checkoutId = await subscribe("sub_dt_refund", true, "PCT10");
    const { order, line } = await renewal(checkoutId, "sub_dt_refund", "in_dt_refund", { code: "PCT10", ship: true, discount: 180, tax: { item: 162, shipping: 50 } });
    const returned = await w.admin(`/orders/${order.id}/returns`, { returnLineItems: [{ lineItemId: line.id, quantity: 1 }] });
    assert.equal(returned.status, 201, await returned.clone().text());
    const refund = await w.admin(`/orders/${order.id}/refunds`, { refundLineItems: [{ lineItemId: line.id, quantity: 1, restockType: "NO_RESTOCK" }] });
    assert.equal(refund.status, 201, await refund.clone().text());
    assert.equal(((await refund.json()) as { refund: { amountMinor: number } }).refund.amountMinor, 891);
    await invariantsHold();
  });

  test("a renewal with no discount still keeps its tax as before: 18.00 + 5.00 + 1.80 + 0.50 = 25.30", async () => {
    const checkoutId = await subscribe("sub_dt_none", true, null);
    assert.deepEqual(shape(await renewal(checkoutId, "sub_dt_none", "in_dt_none", { code: "", ship: true, discount: 0, tax: { item: 180, shipping: 50 } })),
      known(2530, 0, { item: 180, shipping: 50 }));
  });

  test("tax included in the price: the discount changes nothing about how the order's tax is judged", async () => {
    // Stripe Tax takes no tax-included price on a subscription (start.ts), so such an invoice's line tax is for a person to review, with a discount
    // as without one: tax included in 18.00 + 5.00 at 10% is 1.64 and 0.45; in 16.20 + 5.00 it is 1.47 and 0.45.
    const plain = await subscribe("sub_dt_incl_plain", true, null);
    const off = await subscribe("sub_dt_incl_off", true, "PCT10");
    const judged = (r: Awaited<ReturnType<typeof renewal>>) => [r.line.taxRecoveryState, r.order.shippingTaxMinor === null, r.order.attentionReason !== null];
    const without = judged(await renewal(plain, "sub_dt_incl_plain", "in_dt_incl_plain", { code: "", ship: true, discount: 0, tax: { item: 164, shipping: 45 } }, true));
    const withCode = judged(await renewal(off, "sub_dt_incl_off", "in_dt_incl_off", { code: "PCT10", ship: true, discount: 180, tax: { item: 147, shipping: 45 } }, true));
    assert.deepEqual(withCode, without);
  });

  test("a currency with no minor unit: 3,600 yen less a 360 yen coupon, 10% tax on what is left of each line", () => {
    // Two lines at 1,800 yen, shipping 500 yen billed as a line. Coupon 360 on the lines: 180 each. Tax 162 + 162 + 50 = 374. Total 4,100 - 360 + 374.
    const lines = [{ quantity: 1, unitMinor: "1800", productTitle: "Tea" }, { quantity: 2, unitMinor: "900", productTitle: "Cup" }];
    const inv = { total: 4114, tax: 374, total_taxes: [{ amount: 374 }], lines: { has_more: false, data: [
      { id: "il_tea", amount: 1800, quantity: 1, description: "1 × Tea (at ¥1,800 / week)", taxes: [{ amount: 162, tax_behavior: "exclusive" }] },
      { id: "il_cup", amount: 1800, quantity: 2, description: "2 × Cup (at ¥900 / week)", taxes: [{ amount: 162, tax_behavior: "exclusive" }] },
      { id: "il_ship", amount: 500, quantity: 1, description: "1 × Shipping (at ¥500 / week)", taxes: [{ amount: 50, tax_behavior: "exclusive" }] },
    ] } };
    assert.deepEqual(renewalLineTaxes(lines, 500n, inv, "Shipping", 360n), [{ taxMinor: 162n, reference: "il_tea" }, { taxMinor: 162n, reference: "il_cup" }]);
    assert.equal(renewalShippingTax(lines, 500n, inv, "Shipping", 360n), 50n);
  });
});
