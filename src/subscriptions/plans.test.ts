// Selling plan groups: the governed admin writes, the outbox events they queue, and the Storefront API shapes (Product.sellingPlanGroups,
// ProductVariant.sellingPlanAllocations, CartLine.sellingPlanAllocation, cartLinesAdd with sellingPlanId).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { cartLines, outbox, sellingPlanGroups, sellingPlans } from "../db/schema.ts";
import { ACTIONS } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { createKey } from "../governance/keys.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";
import { FakeStripe } from "../checkout/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { GROUP_BODY, planCart, world } from "./test-support.ts";
import type { Json, World } from "./test-support.ts";

const ACTION_NAMES = [
  "cm.selling_plan_group.create", "cm.selling_plan_group.update", "cm.selling_plan_group.delete",
  "cm.subscription.cancel", "cm.subscription.pause", "cm.subscription.resume", "cm.subscription.skip",
  "cm.subscription.fail", "cm.subscription.select_delivery",
] as const;

test("every subscription action is registered, moves no money, has a rule, and an executor with or without Stripe", () => {
  const withStripe = buildExecutors({ stripe: new FakeStripe() });
  const without = buildExecutors({});
  for (const name of ACTION_NAMES) {
    assert.equal(ACTIONS[name].movesMoney, false, name);
    assert.ok(DEFAULT_RULES[name].level >= 1, name);
    assert.equal(typeof withStripe[name], "function", name);
    assert.equal(typeof without[name], "function", name);
  }
  assert.equal(DEFAULT_RULES["cm.selling_plan_group.create"].level, 1);
  assert.equal(DEFAULT_RULES["cm.subscription.cancel"].level, 2);
});

describe("selling plan groups", () => {
  let w: World;
  let restoreLog: () => void;
  let group: Json;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("plans");
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });
  const topics = async () => (await w.t.db.select().from(outbox).where(eq(outbox.orgId, w.shop.orgId))).map((r) => r.topic);

  test("the owner creates a group: self-approved, one 201, and a selling_plan_groups/create event", async () => {
    const res = await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id));
    assert.equal(res.status, 201);
    group = await res.json() as Json;
    assert.match(group.gid, /^gid:\/\/shopify\/SellingPlanGroup\/\d+$/);
    assert.equal(group.version, 1);
    assert.deepEqual(group.productIds, [w.product.id]);
    assert.deepEqual(group.plans.map((p: Json) => [p.name, p.options, p.billing, p.delivery, p.adjustment]), [
      ["Every week", ["1 week"], { interval: "WEEK", intervalCount: 1 }, { interval: "WEEK", intervalCount: 1 }, { type: "percentage", value: 10 }],
      ["Every month", ["1 month"], { interval: "MONTH", intervalCount: 1 }, { interval: "MONTH", intervalCount: 1 }, { type: "fixed_amount", value: 500 }],
    ]);
    const [event] = (await w.t.db.select().from(outbox).where(and(eq(outbox.orgId, w.shop.orgId), eq(outbox.topic, "selling_plan_groups/create")))).map((r) => r.payload as Json);
    assert.equal(event.admin_graphql_api_id, group.gid);
    assert.equal(event.selling_plans.length, 2);
  });

  test("an agent's request waits for a person (level 1), and nothing is written", async () => {
    const staff = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Staff" });
    const agent = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: staff.id })).key;
    const before = (await w.t.db.select().from(sellingPlanGroups)).length;
    const res = await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id), "POST", agent);
    assert.equal(res.status, 202);
    assert.equal((await w.t.db.select().from(sellingPlanGroups)).length, before);
  });

  test("what this version cannot do is refused, not ignored", async () => {
    const plan = (over: Json) => ({ name: "P", options: ["x"], billing: { interval: "WEEK", intervalCount: 1 }, ...over });
    const post = (body: Json) => w.admin("/selling-plan-groups", { name: "G", options: ["Delivery"], productIds: [w.product.id], plans: [plan({})], ...body });
    assert.equal((await post({ plans: [plan({ maxCycles: 3 })] })).status, 400);
    assert.equal((await post({ plans: [plan({ minCycles: 1 })] })).status, 400);
    assert.equal((await post({ plans: [plan({ delivery: { interval: "MONTH", intervalCount: 1 } })] })).status, 400);
    assert.equal((await post({ plans: [plan({ options: [] })] })).status, 400, "a plan gives a value for each option");
    assert.equal((await post({ plans: [plan({ adjustment: { type: "percentage", value: 150 } })] })).status, 400);
    assert.equal((await post({ plans: [plan({ billing: { interval: "FORTNIGHT", intervalCount: 1 } })] })).status, 400);
    assert.equal((await post({ plans: [] })).status, 400);
    assert.equal((await post({ productIds: ["00000000-0000-4000-8000-000000000000"] })).status, 400, "a product that does not exist");
    assert.equal((await post({ name: undefined })).status, 400);
  });

  test("read one and the list", async () => {
    const one = await (await w.admin(`/selling-plan-groups/${group.id}`, {}, "GET")).json() as Json;
    assert.equal(one.name, "Subscribe and save");
    const list = await (await w.admin("/selling-plan-groups", {}, "GET")).json() as Json;
    assert.equal(list.groups.length, 1);
    assert.equal((await w.admin(`/selling-plan-groups/00000000-0000-4000-8000-000000000000`, {}, "GET")).status, 404);
  });

  describe("on the storefront", () => {
    const PRODUCT = `{ product(handle: "tee") { requiresSellingPlan
      sellingPlanGroups(first: 5) { nodes { name appName options { name values } sellingPlans(first: 5) { nodes { id name description recurringDeliveries
        options { name value }
        billingPolicy { __typename ... on SellingPlanRecurringBillingPolicy { interval intervalCount } }
        deliveryPolicy { __typename ... on SellingPlanRecurringDeliveryPolicy { interval intervalCount } }
        priceAdjustments { orderCount adjustmentValue { __typename ... on SellingPlanPercentagePriceAdjustment { adjustmentPercentage } ... on SellingPlanFixedAmountPriceAdjustment { adjustmentAmount { amount currencyCode } } } }
        checkoutCharge { type value { __typename ... on SellingPlanCheckoutChargePercentageValue { percentage } } } } } } }
      variants(first: 5) { nodes { title price { amount } sellingPlanAllocations(first: 5) { nodes { sellingPlan { name }
        priceAdjustments { compareAtPrice { amount } perDeliveryPrice { amount } price { amount } unitPrice { amount } }
        checkoutChargeAmount { amount currencyCode } remainingBalanceChargeAmount { amount } } } } } } }`;

    test("Product.sellingPlanGroups and ProductVariant.sellingPlanAllocations answer in Shopify's shape", async () => {
      const { json } = await w.storefront(PRODUCT);
      assert.equal(json.errors, undefined, JSON.stringify(json.errors));
      const product = json.data.product;
      assert.equal(product.requiresSellingPlan, false);
      const [g] = product.sellingPlanGroups.nodes;
      assert.deepEqual([g.name, g.appName, g.options], ["Subscribe and save", null, [{ name: "Delivery every", values: ["1 week", "1 month"] }]]);
      const [weekly, monthly] = g.sellingPlans.nodes;
      assert.match(weekly.id, /^gid:\/\/shopify\/SellingPlan\/\d+$/);
      assert.deepEqual(weekly.options, [{ name: "Delivery every", value: "1 week" }]);
      assert.deepEqual(weekly.billingPolicy, { __typename: "SellingPlanRecurringBillingPolicy", interval: "WEEK", intervalCount: 1 });
      assert.deepEqual(weekly.deliveryPolicy, { __typename: "SellingPlanRecurringDeliveryPolicy", interval: "WEEK", intervalCount: 1 });
      assert.equal(weekly.recurringDeliveries, true);
      assert.deepEqual(weekly.priceAdjustments, [{ orderCount: null, adjustmentValue: { __typename: "SellingPlanPercentagePriceAdjustment", adjustmentPercentage: 10 } }]);
      assert.deepEqual(monthly.priceAdjustments, [{ orderCount: null, adjustmentValue: { __typename: "SellingPlanFixedAmountPriceAdjustment", adjustmentAmount: { amount: "5.0", currencyCode: "CAD" } } }]);
      assert.deepEqual(weekly.checkoutCharge, { type: "PERCENTAGE", value: { __typename: "SellingPlanCheckoutChargePercentageValue", percentage: 100 } });
      // Variant "Large" costs 10.00 and "Small" 20.00: the weekly plan takes 10 percent off, the monthly one 5.00.
      const large = product.variants.nodes.find((v: Json) => v.title === "Large");
      assert.deepEqual(large.sellingPlanAllocations.nodes.map((a: Json) => [a.sellingPlan.name, a.priceAdjustments[0].price.amount, a.priceAdjustments[0].compareAtPrice.amount, a.checkoutChargeAmount.amount, a.remainingBalanceChargeAmount.amount]), [
        ["Every week", "9.0", "10.0", "9.0", "0.0"], ["Every month", "5.0", "10.0", "5.0", "0.0"],
      ]);
      assert.equal(large.sellingPlanAllocations.nodes[0].priceAdjustments[0].unitPrice, null);
      assert.equal(large.sellingPlanAllocations.nodes[0].checkoutChargeAmount.currencyCode, "CAD");
    });

    const ADD = `mutation($cartId: ID!, $lines: [CartLineInput!]!) { cartLinesAdd(cartId: $cartId, lines: $lines) { userErrors { code field message }
      cart { id totalQuantity cost { subtotalAmount { amount } } lines(first: 10) { nodes { id quantity cost { amountPerQuantity { amount } compareAtAmountPerQuantity { amount } totalAmount { amount } }
        sellingPlanAllocation { sellingPlan { id name } priceAdjustments { price { amount } compareAtPrice { amount } } checkoutChargeAmount { amount } } merchandise { ... on ProductVariant { title } } } } } } }`;
    const CREATE = `mutation($input: CartInput) { cartCreate(input: $input) { cart { id } userErrors { code field message } } }`;
    const planGid = async (name: string) => {
      const [row] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, name));
      return `gid://shopify/SellingPlan/${row.legacyId}`;
    };

    test("cartLinesAdd with a sellingPlanId: the line is on the plan, priced by it, and its allocation says so", async () => {
      const weekly = await planGid("Every week");
      const made = await w.storefront(CREATE, { input: {} });
      const cartId = made.json.data.cartCreate.cart.id;
      const added = await w.storefront(ADD, { cartId, lines: [{ merchandiseId: w.shop.B.gid, quantity: 2, sellingPlanId: weekly }] });
      assert.equal(added.json.errors, undefined, JSON.stringify(added.json.errors));
      assert.deepEqual(added.json.data.cartLinesAdd.userErrors, []);
      const cart = added.json.data.cartLinesAdd.cart;
      const [line] = cart.lines.nodes;
      assert.equal(line.sellingPlanAllocation.sellingPlan.name, "Every week");
      assert.equal(line.sellingPlanAllocation.sellingPlan.id, weekly);
      assert.deepEqual(line.cost.amountPerQuantity, { amount: "9.0" });
      assert.deepEqual(line.cost.compareAtAmountPerQuantity, { amount: "10.0" }, "the price the plan replaces shows as compare-at");
      assert.equal(line.cost.totalAmount.amount, "18.0");
      assert.equal(cart.cost.subtotalAmount.amount, "18.0");
      assert.deepEqual(line.sellingPlanAllocation.priceAdjustments[0], { price: { amount: "9.0" }, compareAtPrice: { amount: "10.0" } });

      // The same variant without a plan is its own line; the same variant on the same plan merges.
      const more = await w.storefront(ADD, { cartId, lines: [{ merchandiseId: w.shop.B.gid, quantity: 1 }, { merchandiseId: w.shop.B.gid, quantity: 1, sellingPlanId: weekly }] });
      const lines = more.json.data.cartLinesAdd.cart.lines.nodes as Json[];
      assert.equal(lines.length, 2);
      assert.deepEqual(lines.map((l) => [l.quantity, l.sellingPlanAllocation?.sellingPlan.name ?? null]).sort(), [[1, null], [3, "Every week"]]);
    });

    test("a plan that is not found, or not offered on the variant, is a user error and changes nothing", async () => {
      const made = await w.storefront(CREATE, { input: {} });
      const cartId = made.json.data.cartCreate.cart.id;
      const other = await w.admin("/selling-plan-groups", { name: "Only Small", options: [], variantIds: [w.shop.A.id], plans: [{ name: "Daily", options: [], billing: { interval: "DAY", intervalCount: 3 } }] });
      assert.equal(other.status, 201);
      const onlySmall = await planGid("Daily");
      const notOffered = await w.storefront(ADD, { cartId, lines: [{ merchandiseId: w.shop.B.gid, quantity: 1, sellingPlanId: onlySmall }] });
      assert.equal(notOffered.json.data.cartLinesAdd.userErrors[0].code, "SELLING_PLAN_NOT_APPLICABLE");
      assert.deepEqual(notOffered.json.data.cartLinesAdd.userErrors[0].field, ["lines", "0", "sellingPlanId"]);
      const unknown = await w.storefront(ADD, { cartId, lines: [{ merchandiseId: w.shop.B.gid, quantity: 1, sellingPlanId: "gid://shopify/SellingPlan/999" }] });
      assert.equal(unknown.json.data.cartLinesAdd.userErrors[0].code, "SELLING_PLAN_NOT_APPLICABLE");
      const fine = await w.storefront(ADD, { cartId, lines: [{ merchandiseId: w.shop.A.gid, quantity: 1, sellingPlanId: onlySmall }] });
      assert.deepEqual(fine.json.data.cartLinesAdd.userErrors, []);
    });

    test("cartLinesUpdate: a plan can be taken off a line (null) or kept (left out)", async () => {
      const weekly = await planGid("Every week");
      const made = await w.storefront(CREATE, { input: { lines: [{ merchandiseId: w.shop.B.gid, quantity: 1, sellingPlanId: weekly }] } });
      const cartId = made.json.data.cartCreate.cart.id;
      const UPDATE = `mutation($cartId: ID!, $lines: [CartLineUpdateInput!]!) { cartLinesUpdate(cartId: $cartId, lines: $lines) { userErrors { code message }
        cart { lines(first: 5) { nodes { id quantity sellingPlanAllocation { sellingPlan { name } } } } } } }`;
      const READ = `query($id: ID!) { cart(id: $id) { lines(first: 5) { nodes { id quantity sellingPlanAllocation { sellingPlan { name } } } } } }`;
      const lineId = (await w.storefront(READ, { id: cartId })).json.data.cart.lines.nodes[0].id;
      const kept = await w.storefront(UPDATE, { cartId, lines: [{ id: lineId, quantity: 4 }] });
      assert.deepEqual(kept.json.data.cartLinesUpdate.cart.lines.nodes[0].sellingPlanAllocation, { sellingPlan: { name: "Every week" } });
      const cleared = await w.storefront(UPDATE, { cartId, lines: [{ id: lineId, sellingPlanId: null }] });
      assert.deepEqual(cleared.json.data.cartLinesUpdate.cart.lines.nodes[0], { id: lineId, quantity: 4, sellingPlanAllocation: null });
    });
  });

  test("an update keeps the plans it names by id, adds new ones, drops the rest; a line on a dropped plan becomes a one-time purchase", async () => {
    const [weeklyRow] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const [monthlyRow] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every month"));
    const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: `gid://shopify/SellingPlan/${monthlyRow.legacyId}` }]);
    const stale = await w.admin(`/selling-plan-groups/${group.id}`, { expectedVersion: 7, name: "x" }, "PATCH");
    assert.equal(stale.status, 409);
    const res = await w.admin(`/selling-plan-groups/${group.id}`, {
      expectedVersion: group.version, name: "Subscribe & save more",
      plans: [
        { id: weeklyRow.id, name: "Every week", options: ["1 week"], billing: { interval: "WEEK", intervalCount: 1 }, adjustment: { type: "percentage", value: 15 } },
        { name: "Every 2 weeks", options: ["2 weeks"], billing: { interval: "WEEK", intervalCount: 2 }, adjustment: { type: "price", value: 800 } },
      ],
    }, "PATCH");
    assert.equal(res.status, 200, await res.clone().text());
    const updated = await res.json() as Json;
    assert.equal(updated.version, 2);
    assert.equal(updated.plans.find((p: Json) => p.name === "Every week").id, weeklyRow.id, "the plan kept its identity");
    assert.deepEqual(updated.plans.map((p: Json) => p.name), ["Every week", "Every 2 weeks"]);
    assert.ok(!updated.plans.some((p: Json) => p.name === "Every month"));
    const [line] = await w.t.db.select().from(cartLines).where(eq(cartLines.cartId, cart.id));
    assert.equal(line.sellingPlanId, null, "the dropped plan's line is one-time again");
    assert.ok((await topics()).includes("selling_plan_groups/update"));
    group = updated;
  });

  test("delete takes the version the caller read, and queues selling_plan_groups/delete", async () => {
    assert.equal((await w.admin(`/selling-plan-groups/${group.id}`, { expectedVersion: 1 }, "DELETE")).status, 409);
    const res = await w.admin(`/selling-plan-groups/${group.id}`, { expectedVersion: group.version }, "DELETE");
    assert.equal(res.status, 200);
    assert.ok((await topics()).includes("selling_plan_groups/delete"));
    assert.equal((await w.admin(`/selling-plan-groups/${group.id}`, {}, "GET")).status, 404);
    assert.equal((await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.groupId, group.id))).length, 0);
    const violations = await checkInvariants(w.t.pool);
    assert.deepEqual(violations, [], formatViolations(violations));
  });
});
