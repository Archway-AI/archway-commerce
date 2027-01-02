import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { CheckoutRefused, sessionParams, type Created, type SnapshotLine } from "../checkout/start.ts";
import { sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { discountCodes, inventoryAdjustments, inventoryLevels, orderDiscounts, orderLines, orders, products, sellingPlans, shops, subscriptionContracts, variants } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { setLogSink } from "../ops/log.ts";
import { NON_TAXABLE_STRIPE_TAX_CODE } from "../tax/product-tax-code.ts";
import { planSubscriptionDiscounts, SUBSCRIPTION_NET_ONETIME_KEY, type LinePlan } from "./checkout.ts";
import { deliver, invoiceObject, startCheckout, subscriptionEvent, world, type World } from "./test-support.ts";

const DEPS = {
  checkoutOrigin: "https://checkout.example.test",
  storefrontUrl: "https://store.example.test",
  cartUrl: "https://store.example.test/cart",
  checkoutUi: "elements" as const,
  tag: { env: "test", host: "checkout.example.test" },
};

const MONTHLY_PLAN: LinePlan = {
  id: "plan-1",
  legacyId: "1001",
  name: "Every month",
  groupName: "Subscribe",
  billingInterval: "MONTH",
  billingIntervalCount: 1,
  deliveryInterval: "MONTH",
  deliveryIntervalCount: 1,
  trialDays: 0,
};

function makeSnapshotLine(overrides: Partial<SnapshotLine>): SnapshotLine {
  return {
    lineId: "line-1",
    variantId: "var-1",
    productId: "prod-1",
    productTitle: "Item",
    variantTitle: "Default Title",
    sku: null,
    quantity: 1,
    unitMinor: "5000",
    discountMinor: "0",
    requiresShipping: false,
    attributes: [],
    taxable: true,
    taxCode: "txcd_99999999",
    allocations: [],
    ...overrides,
  };
}

function makeCreatedSub(lines: SnapshotLine[], overrides: Partial<Created> = {}): Created {
  const subtotalMinor = lines.reduce((sum, l) => sum + BigInt(l.unitMinor) * BigInt(l.quantity), 0n);
  const discountMinor = lines.reduce((sum, l) => sum + BigInt(l.discountMinor), 0n);
  const shippingMinor = overrides.shippingMinor ?? 0n;
  return {
    kind: "created",
    orgId: "org-1",
    cartId: "cart-1",
    checkoutId: "ck-sub-1",
    currency: "CAD",
    buyerEmail: "sub@example.com",
    subtotalMinor,
    discountMinor,
    shippingMinor,
    totalMinor: subtotalMinor - discountMinor + shippingMinor,
    discountCodes: [],
    shipping: shippingMinor > 0n,
    offer: shippingMinor > 0n
      ? {
        destination: { country: "CA", region: "ON" },
        countries: ["CA"],
        regions: [],
        options: [{ id: "ship-1", title: "Courier", kind: "flat", amountMinor: shippingMinor.toString(), listMinor: shippingMinor.toString() }],
        discounts: [],
      }
      : null,
    shipTo: shippingMinor > 0n ? ["CA"] : [],
    taxMode: "stripe_tax",
    shippingPhone: "DONT_INCLUDE",
    mode: "subscription",
    shopCountry: "CA",
    lines,
    expiresAt: new Date("2027-01-01T12:00:00Z"),
    ...overrides,
  };
}

describe("P0-3 unit reproduction: Stripe Tax subscription discount allocation", () => {
  test("two $50 lines (taxable recurring + exempt one-time) with $10 targeted discount NEVER produce identical session payloads", () => {
    const recurringTaxable = makeSnapshotLine({
      lineId: "line-rec",
      productId: "prod-rec",
      productTitle: "Taxable Box",
      unitMinor: "5000",
      taxable: true,
      taxCode: "txcd_99999999",
      sellingPlan: MONTHLY_PLAN,
    });
    const oneTimeExempt = makeSnapshotLine({
      lineId: "line-once",
      productId: "prod-once",
      productTitle: "Exempt Book",
      unitMinor: "5000",
      taxable: false,
      taxCode: NON_TAXABLE_STRIPE_TAX_CODE,
    });

    const exemptTarget = makeCreatedSub(
      [
        { ...recurringTaxable, discountMinor: "0", discountsApplying: [], allocations: [] },
        {
          ...oneTimeExempt,
          discountMinor: "1000",
          discountsApplying: ["disc-exempt"],
          allocations: [{ code: "EXEMPT10", discountCodeId: "disc-exempt", kind: "fixed_amount", percentOff: null, amountMinor: "1000" }],
        },
      ],
      { discountCodes: ["EXEMPT10"] },
    );
    const exemptPlan = planSubscriptionDiscounts({
      lines: exemptTarget.lines,
      discountMinor: exemptTarget.discountMinor,
      discountCodes: exemptTarget.discountCodes,
      shippingMinor: 0n,
      stripeTax: true,
    });
    assert.deepEqual(exemptPlan, { kind: "ok", couponMinor: 0n, netOneTimeLines: true });
    const exemptParams = sessionParams(exemptTarget, DEPS, undefined);
    assert.equal(exemptParams.discounts, undefined);
    assert.equal(exemptParams.metadata?.[SUBSCRIPTION_NET_ONETIME_KEY], "1");
    const recItem = exemptParams.line_items!.find((i) => i.metadata?.cart_line_id === "line-rec")!;
    const onceItem = exemptParams.line_items!.find((i) => i.metadata?.cart_line_id === "line-once")!;
    assert.equal(recItem.price_data!.unit_amount, 5000);
    assert.deepEqual(recItem.price_data!.recurring, { interval: "month", interval_count: 1 });
    assert.equal(recItem.price_data!.product_data!.tax_code, "txcd_99999999");
    assert.equal(onceItem.quantity, 1);
    assert.equal(onceItem.price_data!.unit_amount, 4000);
    assert.equal(onceItem.price_data!.recurring, undefined);
    assert.equal(onceItem.price_data!.product_data!.tax_code, NON_TAXABLE_STRIPE_TAX_CODE);

    assert.throws(
      () => sessionParams(exemptTarget, DEPS, "coup_bogus"),
      (err: unknown) => err instanceof CheckoutRefused && err.reason === "discount_unavailable",
    );

    const taxableTarget = makeCreatedSub(
      [
        {
          ...recurringTaxable,
          discountMinor: "1000",
          discountsApplying: ["disc-taxable"],
          allocations: [{ code: "TAXABLE10", discountCodeId: "disc-taxable", kind: "fixed_amount", percentOff: null, amountMinor: "1000" }],
        },
        { ...oneTimeExempt, discountMinor: "0", discountsApplying: [], allocations: [] },
      ],
      { discountCodes: ["TAXABLE10"] },
    );
    const taxablePlan = planSubscriptionDiscounts({
      lines: taxableTarget.lines,
      discountMinor: taxableTarget.discountMinor,
      discountCodes: taxableTarget.discountCodes,
      shippingMinor: 0n,
      stripeTax: true,
    });
    assert.equal(taxablePlan.kind, "refused");
    assert.throws(
      () => sessionParams(taxableTarget, DEPS, "coup_10"),
      (err: unknown) => err instanceof CheckoutRefused && err.reason === "discount_unavailable",
    );
  });
});

describe("P0-3 PostgreSQL end-to-end: Stripe Tax subscriptions with targeted, automatic, shipping, trial, renewal, and refund flows", () => {
  let w: World;
  let restoreLog: () => void;
  let taxableProductId: string;
  let exemptProductId: string;
  let taxableVariant: { id: string; gid: string };
  let exemptVariant: { id: string; gid: string };
  let secondTaxableProductId: string;
  let secondTaxableVariant: { id: string; gid: string };
  let nonTrialPlanGid: string;
  let trialPlanGid: string;

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subtaxdisc", { flatShippingMinor: 0n });
    const { orgId } = w.shop;
    await w.t.db.update(shops).set({ taxMode: "stripe_tax", flatShippingMinor: 0n }).where(eq(shops.orgId, orgId));

    const makeProd = async (opts: { handle: string; title: string; legacyBase: bigint; priceMinor: bigint; taxable: boolean; taxCode: string | null; requiresShipping?: boolean }) => {
      const productId = randomUUIDv7();
      const variantId = randomUUIDv7();
      await w.t.db.insert(products).values({ orgId, id: productId, legacyId: opts.legacyBase, handle: opts.handle, title: opts.title, status: "active", taxCode: opts.taxCode });
      await w.t.db.insert(variants).values({
        orgId,
        id: variantId,
        legacyId: opts.legacyBase + 1n,
        productId,
        title: "Default Title",
        position: 1,
        priceMinor: opts.priceMinor,
        currency: "CAD",
        taxable: opts.taxable,
        requiresShipping: opts.requiresShipping ?? false,
        inventoryTracked: true,
      });
      await w.t.db.insert(inventoryLevels).values({ orgId, variantId, locationId: w.shop.locationId, onHand: 200, committed: 0, reserved: 0 });
      await w.t.db.insert(inventoryAdjustments).values({ orgId, id: randomUUIDv7(), variantId, locationId: w.shop.locationId, onHandDelta: 200, reason: "seed" });
      return { productId, variant: { id: variantId, gid: `gid://shopify/ProductVariant/${opts.legacyBase + 1n}` } };
    };

    const pTax = await makeProd({ handle: "taxable-sub", title: "Taxable Box", legacyBase: 51000n, priceMinor: 5000n, taxable: true, taxCode: "txcd_99999999", requiresShipping: true });
    const pExempt = await makeProd({ handle: "exempt-once", title: "Exempt Book", legacyBase: 52000n, priceMinor: 5000n, taxable: false, taxCode: null, requiresShipping: false });
    const pTax2 = await makeProd({ handle: "taxable-once", title: "Taxable Mug", legacyBase: 53000n, priceMinor: 5000n, taxable: true, taxCode: "txcd_99999999", requiresShipping: false });
    taxableProductId = pTax.productId;
    exemptProductId = pExempt.productId;
    secondTaxableProductId = pTax2.productId;
    taxableVariant = pTax.variant;
    exemptVariant = pExempt.variant;
    secondTaxableVariant = pTax2.variant;

    const groupRes = await w.admin("/selling-plan-groups", {
      name: "Box plans",
      options: ["Cadence"],
      productIds: [taxableProductId],
      plans: [
        { name: "Monthly direct", options: ["Monthly"], billing: { interval: "MONTH", intervalCount: 1 }, adjustment: { type: "none", value: 0 } },
        { name: "Monthly trial", options: ["Monthly with 14-day trial"], billing: { interval: "MONTH", intervalCount: 1 }, trialDays: 14, adjustment: { type: "none", value: 0 } },
      ],
    });
    assert.equal(groupRes.status, 201, await groupRes.clone().text());
    const plans = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.orgId, orgId));
    nonTrialPlanGid = `gid://shopify/SellingPlan/${plans.find((p) => p.name === "Monthly direct")!.legacyId}`;
    trialPlanGid = `gid://shopify/SellingPlan/${plans.find((p) => p.name === "Monthly trial")!.legacyId}`;

    await w.t.db.insert(discountCodes).values([
      { orgId, id: randomUUIDv7(), code: "EXEMPT10", kind: "fixed_amount", amountOffMinor: 1000n, currency: "CAD", appliesTo: "products", productIds: [exemptProductId] },
      { orgId, id: randomUUIDv7(), code: "TAXABLE10", kind: "fixed_amount", amountOffMinor: 1000n, currency: "CAD", appliesTo: "products", productIds: [taxableProductId] },
      { orgId, id: randomUUIDv7(), code: "ALL20PCT", kind: "percentage", percentOff: "20.00", appliesTo: "all" },
      { orgId, id: randomUUIDv7(), code: "ALL10FIX", kind: "fixed_amount", amountOffMinor: 1000n, currency: "CAD", appliesTo: "all" },
    ]);
  });

  after(async () => {
    restoreLog();
    await settleBackgroundEmails();
    await w.t.drop();
  });

  const makeCart = async (
    lines: { variant: { gid: string }; quantity: number; plan?: string }[],
    codes: string[],
    email: string,
  ) => {
    const made = await writeCart(w.shop.ctx, {
      kind: "create",
      input: {
        lines: lines.map((l) => ({ merchandiseId: l.variant.gid, quantity: l.quantity, ...(l.plan ? { sellingPlanId: l.plan } : {}) })),
        discountCodes: codes,
        buyerIdentity: { email },
      },
    });
    assert.deepEqual(made.userErrors, []);
    return { token: made.cart!.credentials.token, key: made.cart!.credentials.key, id: made.cart!.cart.id };
  };

  const invariantsHold = async () => {
    const found = await checkInvariants(w.t.pool);
    assert.deepEqual(found, [], formatViolations(found));
  };

  test("audit reproduction end-to-end: $10 off exempt one-time succeeds with net line pricing (no coupon), exact tax, $50 renewal, and exact partial refund; $10 off taxable recurring fails closed before Stripe", async () => {
    const { orgId } = w.shop;

    const sessionsBeforeRefusal = w.stripe.sessions.size;
    const couponsBeforeRefusal = w.stripe.coupons.length;
    const refusedCart = await makeCart(
      [{ variant: taxableVariant, quantity: 1, plan: nonTrialPlanGid }, { variant: exemptVariant, quantity: 1 }],
      ["TAXABLE10"],
      "refused-rec@example.com",
    );
    const refusedRes = await w.app.request(`/checkout/${refusedCart.token}?key=${refusedCart.key}`);
    assert.equal(refusedRes.status, 409);
    assert.match(await refusedRes.text(), /accurately allocated for Stripe Tax/i);
    assert.equal(w.stripe.sessions.size, sessionsBeforeRefusal, "no Stripe session created");
    assert.equal(w.stripe.coupons.length, couponsBeforeRefusal, "no Stripe coupon created");

    const couponsBeforeOk = w.stripe.coupons.length;
    const okCart = await makeCart(
      [{ variant: taxableVariant, quantity: 1, plan: nonTrialPlanGid }, { variant: exemptVariant, quantity: 1 }],
      ["EXEMPT10"],
      "ok-exempt@example.com",
    );
    const started = await startCheckout(w, okCart);
    assert.equal(w.stripe.coupons.length, couponsBeforeOk, "no Stripe coupon created");
    assert.equal(started.session.params.discounts, undefined);
    assert.deepEqual(started.session.params.automatic_tax, { enabled: true });
    assert.equal(started.session.params.metadata?.[SUBSCRIPTION_NET_ONETIME_KEY], "1");

    const snap = started.checkout.lines as SnapshotLine[];
    const snapRec = snap.find((l) => l.variantId === taxableVariant.id)!;
    const snapEx = snap.find((l) => l.variantId === exemptVariant.id)!;
    const itemRec = started.session.params.line_items!.find((i) => i.metadata?.cart_line_id === snapRec.lineId)!;
    const itemEx = started.session.params.line_items!.find((i) => i.metadata?.cart_line_id === snapEx.lineId)!;

    assert.equal(itemRec.price_data!.unit_amount, 5000);
    assert.deepEqual(itemRec.price_data!.recurring, { interval: "month", interval_count: 1 });
    assert.equal(itemRec.price_data!.product_data!.tax_code, "txcd_99999999");
    assert.equal(itemEx.quantity, 1);
    assert.equal(itemEx.price_data!.unit_amount, 4000);
    assert.equal(itemEx.price_data!.recurring, undefined);
    assert.equal(itemEx.price_data!.product_data!.tax_code, NON_TAXABLE_STRIPE_TAX_CODE);

    const subId = "sub_p03_exempt_target";
    const completed = stripeEvent("checkout.session.completed", {
      ...sessionObject({
        checkoutId: started.checkout.id,
        orgId,
        sessionId: started.sessionId,
        amountTotal: 9500,
        email: "ok-exempt@example.com",
        paymentIntent: "pi_p03_exempt_target",
        tax: { amount: 500 },
        shipping: { amount: 0, tax: 0 },
      }),
      mode: "subscription",
      subscription: subId,
      customer: "cus_p03_1",
      invoice: "in_p03_first",
      metadata: { ...started.session.params.metadata },
      automatic_tax: { enabled: true, status: "complete" },
      line_items: {
        has_more: false,
        data: [
          { metadata: { cart_line_id: snapRec.lineId }, amount_tax: 500, amount_discount: 0 },
          { metadata: { cart_line_id: snapEx.lineId }, amount_tax: 0, amount_discount: 0 },
        ],
      },
    });
    assert.equal((await deliver(w.app, orgId, completed)).status, 200);
    assert.equal((await deliver(w.app, orgId, subscriptionEvent(w, "created", started.checkout.id, { id: subId }))).status, 200);

    const [signupOrder] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, started.checkout.id)));
    assert.equal(signupOrder.holdReason, null);
    assert.deepEqual([signupOrder.subtotalMinor, signupOrder.discountMinor, signupOrder.taxMinor, signupOrder.totalMinor], [10000n, 1000n, 500n, 9500n]);
    const signupLines = await w.t.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, signupOrder.id)));
    const ordRec = signupLines.find((l) => l.variantId === taxableVariant.id)!;
    const ordEx = signupLines.find((l) => l.variantId === exemptVariant.id)!;
    assert.deepEqual([ordRec.discountMinor, ordRec.taxMinor], [0n, 500n]);
    assert.deepEqual([ordEx.discountMinor, ordEx.taxMinor], [1000n, 0n]);

    const [contract] = await w.t.db.select().from(subscriptionContracts).where(and(eq(subscriptionContracts.orgId, orgId), eq(subscriptionContracts.stripeSubscriptionId, subId)));
    assert.equal(contract.lines.length, 1);
    assert.equal(contract.lines[0].unitMinor, "5000");

    const refExRes = await w.admin(`/orders/${signupOrder.id}/refunds`, {
      refundLineItems: [{ lineItemId: ordEx.id, quantity: 1, restockType: "NO_RESTOCK" }],
      reason: "Return exempt one-time item",
    });
    assert.equal(refExRes.status, 201, await refExRes.clone().text());
    const refExBody = (await refExRes.json()) as { refund: { amountMinor: number; taxMinor: string } };
    assert.equal(refExBody.refund.amountMinor, 4000);
    assert.equal(Number(refExBody.refund.taxMinor), 0);

    const renewalInv = invoiceObject(w, started.checkout.id, { id: "in_p03_renewal_1", subscription: subId, total: 5500, tax: 500 });
    assert.equal((await deliver(w.app, orgId, stripeEvent("invoice.paid", renewalInv))).status, 200);
    const [renewalOrder] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.stripeInvoiceId, "in_p03_renewal_1")));
    assert.deepEqual([renewalOrder.subtotalMinor, renewalOrder.discountMinor, renewalOrder.taxMinor, renewalOrder.totalMinor], [5000n, 0n, 500n, 5500n]);
    await invariantsHold();
  });

  test("first-invoice shipping: one-time-only targeted discount preserves full shipping line (no coupon); recurring discount with first-invoice shipping fails closed under Stripe Tax", async () => {
    const { orgId } = w.shop;
    await w.t.db.update(shops).set({ flatShippingMinor: 500n }).where(eq(shops.orgId, orgId));
    try {
      const couponsBefore = w.stripe.coupons.length;
      const shipCart = await makeCart(
        [{ variant: taxableVariant, quantity: 1, plan: nonTrialPlanGid }, { variant: exemptVariant, quantity: 1 }],
        ["EXEMPT10"],
        "ship-exempt@example.com",
      );
      const started = await startCheckout(w, shipCart);
      assert.equal(w.stripe.coupons.length, couponsBefore);
      assert.equal(started.session.params.discounts, undefined);
      const shippingItem = started.session.params.line_items!.find((i) => !i.metadata?.cart_line_id)!;
      assert.equal(shippingItem.price_data!.unit_amount, 500);
      assert.equal(shippingItem.price_data!.product_data!.tax_code, "txcd_92010001");
      assert.deepEqual(shippingItem.price_data!.recurring, { interval: "month", interval_count: 1 });

      const sessionsBefore = w.stripe.sessions.size;
      const shipRecCart = await makeCart([{ variant: taxableVariant, quantity: 1, plan: nonTrialPlanGid }], ["ALL20PCT"], "ship-rec@example.com");
      const refused = await w.app.request(`/checkout/${shipRecCart.token}?key=${shipRecCart.key}`);
      assert.equal(refused.status, 409);
      assert.equal(w.stripe.sessions.size, sessionsBefore);
    } finally {
      await w.t.db.update(shops).set({ flatShippingMinor: 0n }).where(eq(shops.orgId, orgId));
    }
  });

  test("automatic discounts follow the exact same Stripe Tax rules (exempt one-time net-priced; taxable recurring beside exempt one-time refused)", async () => {
    const { orgId } = w.shop;
    const autoExemptId = randomUUIDv7();
    await w.t.db.insert(discountCodes).values({
      orgId, id: autoExemptId, code: null, method: "automatic", title: "Auto Exempt 10", kind: "fixed_amount", amountOffMinor: 1000n, currency: "CAD", appliesTo: "products", productIds: [exemptProductId],
    });
    try {
      const couponsBefore = w.stripe.coupons.length;
      const cartOk = await makeCart(
        [{ variant: taxableVariant, quantity: 1, plan: nonTrialPlanGid }, { variant: exemptVariant, quantity: 1 }],
        [],
        "auto-exempt@example.com",
      );
      const started = await startCheckout(w, cartOk);
      assert.equal(w.stripe.coupons.length, couponsBefore);
      assert.equal(started.session.params.discounts, undefined);
      const snap = started.checkout.lines as SnapshotLine[];
      const exItem = started.session.params.line_items!.find((i) => i.metadata?.cart_line_id === snap.find((l) => l.variantId === exemptVariant.id)!.lineId)!;
      assert.equal(exItem.price_data!.unit_amount, 4000);
    } finally {
      await w.t.db.delete(discountCodes).where(and(eq(discountCodes.orgId, orgId), eq(discountCodes.id, autoExemptId)));
    }

    const autoTaxableId = randomUUIDv7();
    await w.t.db.insert(discountCodes).values({
      orgId, id: autoTaxableId, code: null, method: "automatic", title: "Auto Taxable 10", kind: "fixed_amount", amountOffMinor: 1000n, currency: "CAD", appliesTo: "products", productIds: [taxableProductId],
    });
    try {
      const sessionsBefore = w.stripe.sessions.size;
      const cartRefused = await makeCart(
        [{ variant: taxableVariant, quantity: 1, plan: nonTrialPlanGid }, { variant: exemptVariant, quantity: 1 }],
        [],
        "auto-taxable@example.com",
      );
      const res = await w.app.request(`/checkout/${cartRefused.token}?key=${cartRefused.key}`);
      assert.equal(res.status, 409);
      assert.equal(w.stripe.sessions.size, sessionsBefore);
    } finally {
      await w.t.db.delete(discountCodes).where(and(eq(discountCodes.orgId, orgId), eq(discountCodes.id, autoTaxableId)));
    }
  });

  test("uniform-taxability non-trial subscription (no shipping) uses exact once-only coupon and preserves full renewal price", async () => {
    const { orgId } = w.shop;
    const couponsBefore = w.stripe.coupons.length;
    const cart = await makeCart(
      [{ variant: taxableVariant, quantity: 1, plan: nonTrialPlanGid }, { variant: secondTaxableVariant, quantity: 1 }],
      ["ALL20PCT"],
      "uniform-sub@example.com",
    );
    const started = await startCheckout(w, cart);
    assert.equal(w.stripe.coupons.length, couponsBefore + 1);
    assert.equal(w.stripe.coupons.at(-1)?.amount_off, 2000);
    assert.equal(started.session.params.metadata?.[SUBSCRIPTION_NET_ONETIME_KEY], undefined);
    const items = started.session.params.line_items!;
    assert.deepEqual(items.map((i) => i.price_data!.unit_amount), [5000, 5000]);

    const subId = "sub_p03_uniform";
    const snap = started.checkout.lines as SnapshotLine[];
    const done = stripeEvent("checkout.session.completed", {
      ...sessionObject({
        checkoutId: started.checkout.id,
        orgId,
        sessionId: started.sessionId,
        amountTotal: 8800,
        email: "uniform-sub@example.com",
        paymentIntent: "pi_p03_uniform",
        tax: { amount: 800 },
        shipping: { amount: 0, tax: 0 },
      }),
      mode: "subscription",
      subscription: subId,
      customer: "cus_p03_uniform",
      invoice: "in_p03_uniform_first",
      metadata: { ...started.session.params.metadata },
      automatic_tax: { enabled: true, status: "complete" },
      line_items: {
        has_more: false,
        data: snap.map((l) => ({ metadata: { cart_line_id: l.lineId }, amount_tax: 400, amount_discount: 1000 })),
      },
    });
    assert.equal((await deliver(w.app, orgId, done)).status, 200);
    assert.equal((await deliver(w.app, orgId, subscriptionEvent(w, "created", started.checkout.id, { id: subId }))).status, 200);

    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, started.checkout.id)));
    assert.deepEqual([order.subtotalMinor, order.discountMinor, order.taxMinor, order.totalMinor, order.holdReason], [10000n, 2000n, 800n, 8800n, null]);
    const [contract] = await w.t.db.select().from(subscriptionContracts).where(and(eq(subscriptionContracts.orgId, orgId), eq(subscriptionContracts.stripeSubscriptionId, subId)));
    assert.equal(contract.lines[0].unitMinor, "5000");
    await invariantsHold();
  });

  test("trial subscriptions under Stripe Tax: targeted one-time discount net-prices cleanly (even with mixed one-time items); distorting order-wide discount across mixed taxability fails closed", async () => {
    const { orgId } = w.shop;

    const couponsBefore = w.stripe.coupons.length;
    const trialOkCart = await makeCart(
      [
        { variant: taxableVariant, quantity: 1, plan: trialPlanGid },
        { variant: secondTaxableVariant, quantity: 1 },
        { variant: exemptVariant, quantity: 1 },
      ],
      ["EXEMPT10"],
      "trial-exempt@example.com",
    );
    const started = await startCheckout(w, trialOkCart);
    assert.equal(w.stripe.coupons.length, couponsBefore, "no coupon needed when one-time lines are net-priced");
    assert.equal(started.session.params.discounts, undefined);
    assert.equal(started.session.params.metadata?.[SUBSCRIPTION_NET_ONETIME_KEY], "1");

    const snap = started.checkout.lines as SnapshotLine[];
    const snapTrial = snap.find((l) => l.variantId === taxableVariant.id)!;
    const snapTaxOnce = snap.find((l) => l.variantId === secondTaxableVariant.id)!;
    const snapExOnce = snap.find((l) => l.variantId === exemptVariant.id)!;
    assert.equal(started.session.params.line_items!.find((i) => i.metadata?.cart_line_id === snapTrial.lineId)!.price_data!.unit_amount, 5000);
    assert.equal(started.session.params.line_items!.find((i) => i.metadata?.cart_line_id === snapTaxOnce.lineId)!.price_data!.unit_amount, 5000);
    assert.equal(started.session.params.line_items!.find((i) => i.metadata?.cart_line_id === snapExOnce.lineId)!.price_data!.unit_amount, 4000);

    const subId = "sub_p03_trial_net";
    const done = stripeEvent("checkout.session.completed", {
      ...sessionObject({
        checkoutId: started.checkout.id,
        orgId,
        sessionId: started.sessionId,
        amountTotal: 9500,
        email: "trial-exempt@example.com",
        paymentIntent: "pi_p03_trial_net",
        tax: { amount: 500 },
        shipping: { amount: 0, tax: 0 },
      }),
      mode: "subscription",
      subscription: subId,
      customer: "cus_p03_trial",
      invoice: "in_p03_trial_first",
      metadata: { ...started.session.params.metadata },
      automatic_tax: { enabled: true, status: "complete" },
      line_items: {
        has_more: false,
        data: [
          { metadata: { cart_line_id: snapTrial.lineId }, amount_tax: 500, amount_discount: 0 },
          { metadata: { cart_line_id: snapTaxOnce.lineId }, amount_tax: 500, amount_discount: 0 },
          { metadata: { cart_line_id: snapExOnce.lineId }, amount_tax: 0, amount_discount: 0 },
        ],
      },
    });
    assert.equal((await deliver(w.app, orgId, done)).status, 200);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, started.checkout.id)));
    assert.equal(order.holdReason, null);
    assert.deepEqual([order.subtotalMinor, order.discountMinor, order.taxMinor, order.totalMinor], [15000n, 6000n, 500n, 9500n]);
    const discRows = await w.t.db.select().from(orderDiscounts).where(and(eq(orderDiscounts.orgId, orgId), eq(orderDiscounts.orderId, order.id)));
    const byCode = Object.fromEntries(discRows.map((d) => [d.code, d.amountMinor]));
    assert.deepEqual(byCode, { "Free trial": 5000n, EXEMPT10: 1000n });
    const dbLines = await w.t.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id)));
    assert.equal(dbLines.find((l) => l.variantId === taxableVariant.id)!.taxMinor, 0n);
    assert.equal(dbLines.find((l) => l.variantId === secondTaxableVariant.id)!.taxMinor, 500n);
    assert.equal(dbLines.find((l) => l.variantId === exemptVariant.id)!.taxMinor, 0n);

    const sessionsBefore = w.stripe.sessions.size;
    const trialRefusedCart = await makeCart(
      [
        { variant: taxableVariant, quantity: 1, plan: trialPlanGid },
        { variant: secondTaxableVariant, quantity: 1 },
        { variant: exemptVariant, quantity: 1 },
      ],
      ["ALL10FIX"],
      "trial-refused@example.com",
    );
    const refused = await w.app.request(`/checkout/${trialRefusedCart.token}?key=${trialRefusedCart.key}`);
    assert.equal(refused.status, 409);
    assert.equal(w.stripe.sessions.size, sessionsBefore);

    const couponsBeforeUniform = w.stripe.coupons.length;
    const trialUniformCart = await makeCart(
      [{ variant: taxableVariant, quantity: 1, plan: trialPlanGid }, { variant: secondTaxableVariant, quantity: 1 }],
      ["ALL10FIX"],
      "trial-uniform@example.com",
    );
    const startedUniform = await startCheckout(w, trialUniformCart);
    assert.equal(w.stripe.coupons.length, couponsBeforeUniform + 1);
    assert.equal(w.stripe.coupons.at(-1)?.amount_off, 1000);
    assert.equal(startedUniform.session.params.metadata?.[SUBSCRIPTION_NET_ONETIME_KEY], undefined);
    await invariantsHold();
  });
});
