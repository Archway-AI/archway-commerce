// CORE-SUB-2 item 2: subscriptionContractCreate (a draft; nothing exists until subscriptionDraftCommit) and subscriptionContractAtomicCreate (the
// contract in one call), through the real Admin GraphQL route with FakeStripe. The SOW's case: Ada's contract was cancelled, and a new contract for
// her is made on her saved card. Expected values are written out by hand: the Tee in Large at 9.00, two of them, the Tee in Small at 12.50, one,
// weekly, 3.00 delivery by "Standard" to 12 King St W in Toronto. Ada's card is a Visa ending 4242 on Stripe customer cus_test_1.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, asc, eq, sql } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { stripeEvent } from "../checkout/test-support.ts";
import { redactCustomer } from "../customer/privacy.ts";
import { withTx } from "../db/client.ts";
import { customerPaymentMethods, customers, orderLines, orders, outbox, sellingPlans, shops, subscriptionContracts, subscriptionDrafts } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, IDS, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

const DAY = 86_400_000;
/** A second, as Stripe keeps a date. */
const second = (ms: number) => new Date(Math.floor(ms / 1000) * 1000);
const isoZ = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");

/** The refusal of a key only the Shopify importer writes on an order (src/subscriptions/custom-attributes.ts ORDER_ONLY_KEYS). */
const RESERVED_TAXES_INCLUDED = "The custom attribute key taxes_included is reserved: the Shopify importer writes it on the one order it describes, and a contract cannot take it on";

describe("Admin GraphQL: subscriptionContractCreate and subscriptionContractAtomicCreate", () => {
  let w: World;
  let restoreLog: () => void;
  let ada: { id: string; gid: string };
  let bo: string;
  let cy: string;
  let card: string;
  let revokedCard: string;
  let planGid: string;
  let cancelledGid: string;
  let draftGid: string;
  let createdGid: string;
  const NEXT = second(Date.now() + 10 * DAY);

  const gql = async (document: string, variables: Json = {}, headers: Record<string, string> = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN, ...headers }, body: JSON.stringify({ query: document, variables }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data?: any; errors?: any[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const json = (v: unknown) => JSON.stringify(v, (_k, x) => typeof x === "bigint" ? x.toString() : x);
  /** What a refused call must not change: contracts, drafts, the outbox, and every Stripe product and subscription. */
  const snapshot = async () => json({
    contracts: await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)).orderBy(asc(subscriptionContracts.legacyId)),
    drafts: await w.t.db.select().from(subscriptionDrafts).where(eq(subscriptionDrafts.orgId, w.shop.orgId)).orderBy(asc(subscriptionDrafts.createdAt), asc(subscriptionDrafts.id)),
    outbox: await w.t.db.select({ id: outbox.id, topic: outbox.topic }).from(outbox).where(eq(outbox.orgId, w.shop.orgId)).orderBy(asc(outbox.id)),
    created: w.stripe.createdSubscriptions, products: w.stripe.products, calls: w.stripe.subscriptionCalls,
  });
  const createTopics = async () => (await w.t.db.select({ topic: outbox.topic, payload: outbox.payload }).from(outbox)
    .where(and(eq(outbox.orgId, w.shop.orgId), eq(outbox.topic, "subscription_contracts/create"))).orderBy(asc(outbox.id)));

  const ADDRESS = { firstName: "Ada", lastName: "Lovelace", address1: "12 King St W", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5H 1A1" };
  const STORED_ADDRESS = {
    name: "Ada Lovelace", firstName: "Ada", lastName: "Lovelace", company: null, address1: "12 King St W", address2: null, city: "Toronto", province: null, provinceCode: "ON",
    zip: "M5H 1A1", country: "Canada", countryCode: "CA", phone: null,
  };
  /** The contract input of every call: weekly, 3.00 delivery by Standard, on Ada's card unless a test says otherwise. */
  const contractInput = (over: Json = {}) => ({
    paymentMethodId: card, billingPolicy: { interval: "WEEK", intervalCount: 1 }, deliveryPolicy: { interval: "WEEK", intervalCount: 1 }, deliveryPrice: "3.00",
    deliveryMethod: { shipping: { address: ADDRESS, shippingOption: { title: "Standard" } } }, note: "Welcome back", ...over,
  });
  const createInput = (over: Json = {}, contract: Json = {}) => ({ customerId: ada.gid, nextBillingDate: NEXT.toISOString(), currencyCode: "CAD", contract: contractInput(contract), ...over });
  const atomicLines = () => [
    { line: { productVariantId: w.shop.B.gid, quantity: 2, currentPrice: "9.00", sellingPlanId: planGid } },
    { line: { productVariantId: w.shop.A.gid, quantity: 1, currentPrice: "12.50" } },
  ];

  const ERRORS = "userErrors { field message code }";
  const CONTRACT = `id status nextBillingDate currencyCode note lastPaymentStatus customer { id } originOrder { id }
    billingPolicy { interval intervalCount } deliveryPolicy { interval intervalCount } deliveryPrice { amount currencyCode }
    deliveryMethod { ... on SubscriptionDeliveryMethodShipping { address { address1 city zip firstName lastName } shippingOption { title } } }
    lines(first: 10) { nodes { title variantTitle quantity sellingPlanName variantId currentPrice { amount } } }`;
  const DRAFT = `id status nextBillingDate currencyCode note customer { id } originalContract { id }
    billingPolicy { interval intervalCount } deliveryPolicy { interval intervalCount } deliveryPrice { amount currencyCode }
    deliveryMethod { ... on SubscriptionDeliveryMethodShipping { address { address1 city zip firstName lastName } shippingOption { title } } }
    lines(first: 10) { nodes { title variantTitle quantity sellingPlanName variantId currentPrice { amount } } } linesAdded(first: 10) { nodes { id } }`;
  const CREATE = `mutation($input: SubscriptionContractCreateInput!) { subscriptionContractCreate(input: $input) { draft { ${DRAFT} } ${ERRORS} } }`;
  const ATOMIC = `mutation($input: SubscriptionContractAtomicCreateInput!) { subscriptionContractAtomicCreate(input: $input) { contract { ${CONTRACT} } ${ERRORS} } }`;
  const COMMIT = `mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { contract { ${CONTRACT} } ${ERRORS} } }`;
  const LINE_ADD = `mutation($d: ID!, $input: SubscriptionLineInput!) { subscriptionDraftLineAdd(draftId: $d, input: $input) {
    lineAdded { title variantTitle quantity sellingPlanName currentPrice { amount } } ${ERRORS} } }`;

  const DELIVERY = { address: { address1: "12 King St W", city: "Toronto", zip: "M5H 1A1", firstName: "Ada", lastName: "Lovelace" }, shippingOption: { title: "Standard" } };
  const LINES = { nodes: [
    { title: "Tee", variantTitle: "Large", quantity: 2, sellingPlanName: "Every week", variantId: "", currentPrice: { amount: "9.0" } },
    { title: "Tee", variantTitle: "Small", quantity: 1, sellingPlanName: "Every week", variantId: "", currentPrice: { amount: "12.5" } },
  ] };
  const expectedLines = () => ({ nodes: LINES.nodes.map((l, i) => ({ ...l, variantId: i === 0 ? w.shop.B.gid : w.shop.A.gid })) });
  const expectedContract = (id: string) => ({
    id, status: "ACTIVE", nextBillingDate: isoZ(NEXT), currencyCode: "CAD", note: "Welcome back", lastPaymentStatus: null, customer: { id: ada.gid }, originOrder: null,
    billingPolicy: { interval: "WEEK", intervalCount: 1 }, deliveryPolicy: { interval: "WEEK", intervalCount: 1 }, deliveryPrice: { amount: "3.0", currencyCode: "CAD" },
    deliveryMethod: DELIVERY, lines: expectedLines(),
  });
  /** What Stripe is asked for: the items as the commit builds them for these lines, a trial until the next billing date, on Ada's card. */
  const expectedStripe = (key: string, products: string[]) => ({
    key,
    params: {
      customer: IDS.customer, default_payment_method: "pm_card_ada",
      items: [
        { quantity: 2, price_data: { currency: "cad", product: products[0], unit_amount: 900, recurring: { interval: "week", interval_count: 1 } } },
        { quantity: 1, price_data: { currency: "cad", product: products[1], unit_amount: 1250, recurring: { interval: "week", interval_count: 1 } } },
        { quantity: 1, price_data: { currency: "cad", product: products[2], unit_amount: 300, recurring: { interval: "week", interval_count: 1 } } },
      ],
      trial_end: NEXT.getTime() / 1000, proration_behavior: "none",
      metadata: { org_id: w.shop.orgId, subscription_draft_id: key.replace(/^sub-create-/, ""), archway_env: "test", archway_host: "archway.test" },
    },
  });
  const expectedProducts = () => [
    { name: "Tee", description: "Large", metadata: { variant_id: w.shop.B.id } },
    { name: "Tee", description: "Small", metadata: { variant_id: w.shop.A.id } },
    { name: "Standard" },
  ];

  /** A card on a Stripe customer, as Stripe announces it. */
  const cardObject = (id: string) => ({
    id, object: "payment_method", type: "card", created: 1_900_000_000, customer: IDS.customer, billing_details: { name: "Ada Lovelace" },
    card: { brand: "visa", last4: id === "pm_card_ada" ? "4242" : "0005", exp_month: 8, exp_year: 2031 },
  });
  const newCustomer = async (email: string) => {
    const data = await gql(`mutation($e: String!) { customerCreate(input: { email: $e }) { customer { id } userErrors { message } } }`, { e: email });
    assert.deepEqual(data.customerCreate.userErrors, []);
    return data.customerCreate.customer.id as string;
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("agqlcreate", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    planGid = `gid://shopify/SellingPlan/${plan.legacyId}`;
    // Ada's first contract, made by the checkout, then cancelled at Stripe.
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: planGid }], "ada@example.com"));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "ada@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "deleted", started.checkout.id, { status: "canceled" }))).status, 200);
    const [old] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId));
    assert.equal(old.status, "cancelled");
    cancelledGid = `gid://shopify/SubscriptionContract/${old.legacyId}`;
    const [row] = await w.t.db.select().from(customers).where(and(eq(customers.orgId, w.shop.orgId), eq(customers.id, old.customerId)));
    ada = { id: row.id, gid: `gid://shopify/Customer/${row.legacyId}` };
    // Her saved card, and an old card Stripe has since detached.
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("payment_method.attached", cardObject("pm_card_ada"), "evt_pm_ada"))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("payment_method.attached", cardObject("pm_card_old"), "evt_pm_old"))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, { ...stripeEvent("payment_method.detached", { ...cardObject("pm_card_old"), customer: null }, "evt_pm_old_gone"), created: 1_900_000_100 } as never)).status, 200);
    const methods = await w.t.db.select().from(customerPaymentMethods).where(eq(customerPaymentMethods.orgId, w.shop.orgId));
    card = `gid://shopify/CustomerPaymentMethod/${methods.find((m) => m.stripePaymentMethodId === "pm_card_ada")!.id}`;
    const old2 = methods.find((m) => m.stripePaymentMethodId === "pm_card_old")!;
    assert.ok(old2.revokedAt, "the detached card is revoked");
    revokedCard = `gid://shopify/CustomerPaymentMethod/${old2.id}`;
    bo = await newCustomer("bo@example.com");
    cy = await newCustomer("cy@example.com");
    // Cy was erased (the privacy request flow sets this column; it is set directly here).
    await w.t.db.update(customers).set({ redactedAt: new Date() }).where(and(eq(customers.orgId, w.shop.orgId), eq(customers.legacyId, BigInt(cy.split("/").pop()!))));
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });

  test("subscriptionContractCreate makes a draft of a new contract and nothing else", async () => {
    const before = await snapshot();
    const data = await gql(CREATE, { input: createInput() });
    const out = data.subscriptionContractCreate;
    assert.deepEqual(out.userErrors, []);
    draftGid = out.draft.id;
    assert.match(draftGid, /^gid:\/\/shopify\/SubscriptionDraft\/[0-9a-f-]{36}$/);
    assert.deepEqual({ ...out.draft, id: undefined }, {
      id: undefined, status: "ACTIVE", nextBillingDate: isoZ(NEXT), currencyCode: "CAD", note: "Welcome back", customer: { id: ada.gid }, originalContract: null,
      billingPolicy: { interval: "WEEK", intervalCount: 1 }, deliveryPolicy: { interval: "WEEK", intervalCount: 1 }, deliveryPrice: { amount: "3.0", currencyCode: "CAD" },
      deliveryMethod: DELIVERY, lines: { nodes: [] }, linesAdded: { nodes: [] },
    });
    const after = JSON.parse(await snapshot());
    const was = JSON.parse(before);
    assert.equal(after.drafts.length, was.drafts.length + 1, "one draft row");
    assert.deepEqual({ ...after, drafts: null }, { ...was, drafts: null }, "no contract, no outbox row, nothing at Stripe");
  });

  test("a line on no plan is refused on an empty draft; subscriptionDraftLineAdd adds the lines, the second on the first's plan", async () => {
    const before = await snapshot();
    const noPlan = await gql(LINE_ADD, { d: draftGid, input: { productVariantId: w.shop.A.gid, quantity: 1, currentPrice: "12.50" } });
    assert.deepEqual(noPlan.subscriptionDraftLineAdd, {
      lineAdded: null, userErrors: [{ field: ["input", "sellingPlanId"], message: "The first line of a new subscription contract names its selling plan", code: "PRESENCE" }],
    });
    assert.equal(await snapshot(), before);
    const first = await gql(LINE_ADD, { d: draftGid, input: { productVariantId: w.shop.B.gid, quantity: 2, currentPrice: "9.00", sellingPlanId: planGid } });
    assert.deepEqual(first.subscriptionDraftLineAdd, { lineAdded: { title: "Tee", variantTitle: "Large", quantity: 2, sellingPlanName: "Every week", currentPrice: { amount: "9.0" } }, userErrors: [] });
    const second = await gql(LINE_ADD, { d: draftGid, input: { productVariantId: w.shop.A.gid, quantity: 1, currentPrice: "12.50" } });
    assert.deepEqual(second.subscriptionDraftLineAdd, { lineAdded: { title: "Tee", variantTitle: "Small", quantity: 1, sellingPlanName: "Every week", currentPrice: { amount: "12.5" } }, userErrors: [] });
    const read = await gql(`query($id: ID!) { subscriptionDraft(id: $id) { lines(first: 5) { nodes { title variantTitle quantity sellingPlanName variantId currentPrice { amount } } } linesAdded(first: 5) { nodes { id } } } }`, { id: draftGid });
    assert.deepEqual(read.subscriptionDraft.lines, expectedLines());
    assert.equal(read.subscriptionDraft.linesAdded.nodes.length, 2);
    const now = JSON.parse(await snapshot());
    const was = JSON.parse(before);
    assert.deepEqual({ ...now, drafts: null }, { ...was, drafts: null }, "a line add changes no contract, no outbox row and nothing at Stripe");
  });

  test("subscriptionDraftCommit makes the contract: one Stripe subscription on the card with a trial to the next billing date, and one subscription_contracts/create", async () => {
    const draftId = draftGid.split("/").pop()!;
    const data = await gql(COMMIT, { d: draftGid });
    const out = data.subscriptionDraftCommit;
    assert.deepEqual(out.userErrors, []);
    createdGid = out.contract.id;
    assert.match(createdGid, /^gid:\/\/shopify\/SubscriptionContract\/\d+$/);
    assert.notEqual(createdGid, cancelledGid);
    assert.deepEqual(out.contract, expectedContract(createdGid));

    assert.equal(w.stripe.createdSubscriptions.length, 1);
    const made = w.stripe.createdSubscriptions[0];
    assert.equal(made.id, "sub_created_1");
    assert.deepEqual(w.stripe.products.map((p) => p.params), expectedProducts());
    assert.deepEqual(w.stripe.products.map((p) => p.key), [0, 1, 2].map((i) => `sub-create-${draftId}-product-${i}`));
    assert.deepEqual({ key: made.key, params: made.params }, expectedStripe(`sub-create-${draftId}`, w.stripe.products.map((p) => p.id)));

    const [row] = await w.t.db.select().from(subscriptionContracts).where(and(eq(subscriptionContracts.orgId, w.shop.orgId), eq(subscriptionContracts.legacyId, BigInt(createdGid.split("/").pop()!))));
    assert.deepEqual({ ...row, id: undefined, legacyId: undefined, createdAt: undefined, updatedAt: undefined, lines: undefined }, {
      ...row, id: undefined, legacyId: undefined, createdAt: undefined, updatedAt: undefined, lines: undefined,
      orgId: w.shop.orgId, customerId: ada.id, status: "active", currency: "CAD", stripeSubscriptionId: "sub_created_1", stripeCustomerId: IDS.customer, checkoutId: null, originOrderId: null,
      billingInterval: "WEEK", billingIntervalCount: 1, deliveryInterval: "WEEK", deliveryIntervalCount: 1, deliveryPriceMinor: 300n, note: "Welcome back", nextBillingAt: NEXT,
      skippedDates: [], pausedAt: null, cancelledAt: null, lastPaymentStatus: null, lastBillingError: null, cyclesBilled: 0, version: 1,
      deliveryMethod: { address: STORED_ADDRESS, title: "Standard" },
    });
    const creates = await createTopics();
    assert.equal(creates.length, 2, "the checkout's contract and this one");
    assert.equal(creates[1].payload && (creates[1].payload as { id: number }).id, Number(row.legacyId));
    const [draft] = await w.t.db.select().from(subscriptionDrafts).where(and(eq(subscriptionDrafts.orgId, w.shop.orgId), eq(subscriptionDrafts.id, draftId)));
    assert.equal(draft.status, "committed");
    assert.equal(draft.contractId, row.id);
    // The cancelled contract stays cancelled: a cancelled contract is never reopened.
    const old = await gql(`query($id: ID!) { subscriptionContract(id: $id) { status } }`, { id: cancelledGid });
    assert.equal(old.subscriptionContract.status, "CANCELLED");
  });

  test("a second commit of the same draft is refused as COMMITTED and makes nothing", async () => {
    const before = await snapshot();
    const data = await gql(COMMIT, { d: draftGid });
    assert.deepEqual(data.subscriptionDraftCommit, { contract: null, userErrors: [{ field: ["draftId"], message: "This draft is already committed", code: "COMMITTED" }] });
    assert.equal(await snapshot(), before);
  });

  test("Stripe's events for the new subscription: its trial invoice for nothing makes no order; its first cycle's invoice makes one renewal order to the contract's address", async () => {
    const [row] = await w.t.db.select().from(subscriptionContracts).where(and(eq(subscriptionContracts.orgId, w.shop.orgId), eq(subscriptionContracts.stripeSubscriptionId, "sub_created_1")));
    const sub = { id: "sub_created_1", status: "trialing", current_period_end: NEXT.getTime() / 1000 };
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", null, sub))).status, 200);
    const trial = invoiceObject(w, null, { id: "in_created_trial", subscription: "sub_created_1", reason: "subscription_create", total: 0, intent: null, periodEnd: NEXT.getTime() / 1000 });
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", trial, "evt_created_trial"))).status, 200);
    const contractOrders = () => w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.subscriptionContractId, row.id)));
    assert.equal((await contractOrders()).length, 0, "the trial's invoice is no delivery");
    const [unchanged] = await w.t.db.select().from(subscriptionContracts).where(and(eq(subscriptionContracts.orgId, w.shop.orgId), eq(subscriptionContracts.id, row.id)));
    assert.equal(json(unchanged), json(row), "the trial's events change nothing");

    // The first charge, on the next billing date: 2 x 9.00 + 12.50 + 3.00 delivery = 33.50.
    const cycle = invoiceObject(w, null, { id: "in_created_cycle_1", subscription: "sub_created_1", reason: "subscription_cycle", total: 3350, intent: "pi_created_cycle_1", periodEnd: NEXT.getTime() / 1000 + 7 * 86400 });
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", cycle, "evt_created_cycle_1"))).status, 200);
    const made = await contractOrders();
    assert.equal(made.length, 1, "one renewal order");
    const [order] = made;
    assert.deepEqual({ subtotal: order.subtotalMinor, shipping: order.shippingMinor, total: order.totalMinor, hold: order.holdReason, address: order.shippingAddress, customer: order.customerId },
      { subtotal: 3050n, shipping: 300n, total: 3350n, hold: null, address: STORED_ADDRESS, customer: ada.id });
    assert.equal((order.shippingMethod as { title: string }).title, "Standard");
    const lines = await w.t.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id))).orderBy(asc(orderLines.unitPriceMinor));
    assert.deepEqual(lines.map((l) => [l.variantId, l.quantity, l.unitPriceMinor]), [[w.shop.B.id, 2, 900n], [w.shop.A.id, 1, 1250n]]);
    const attempts = await w.t.db.select({ topic: outbox.topic, payload: outbox.payload }).from(outbox).where(and(eq(outbox.orgId, w.shop.orgId), sql`${outbox.topic} like 'subscription_billing_attempts/%'`));
    assert.deepEqual(attempts.map((a) => [a.topic, (a.payload as { invoice_id: string }).invoice_id]), [["subscription_billing_attempts/success", "in_created_cycle_1"]]);
    const [billed] = await w.t.db.select().from(subscriptionContracts).where(and(eq(subscriptionContracts.orgId, w.shop.orgId), eq(subscriptionContracts.id, row.id)));
    assert.deepEqual([billed.cyclesBilled, billed.lastPaymentStatus], [1, "succeeded"]);
  });

  test("subscriptionContractAtomicCreate makes the contract in one call; a second call makes a second contract, each with one subscription_contracts/create", async () => {
    const createsBefore = (await createTopics()).length;
    const madeBefore = w.stripe.createdSubscriptions.length;
    const productsBefore = w.stripe.products.length;
    // The contract keeps the custom attributes it is given: each renewal order's note_attributes (db/0789).
    const gift = [{ key: "gift_message", value: "Welcome back Ada" }];
    const data = await gql(ATOMIC, { input: { ...createInput({}, { customAttributes: gift }), lines: atomicLines() } });
    const out = data.subscriptionContractAtomicCreate;
    assert.deepEqual(out.userErrors, []);
    assert.deepEqual(out.contract, expectedContract(out.contract.id));
    const attributesOf = async (id: string) => (await gql(`query($id: ID!) { subscriptionContract(id: $id) { customAttributes { key value } } }`, { id })).subscriptionContract.customAttributes;
    assert.deepEqual(await attributesOf(out.contract.id), gift);
    assert.equal(w.stripe.createdSubscriptions.length, madeBefore + 1);
    const made = w.stripe.createdSubscriptions.at(-1)!;
    const products = w.stripe.products.slice(productsBefore);
    assert.deepEqual(products.map((p) => p.params), expectedProducts());
    const draftId = made.key.replace(/^sub-create-/, "");
    assert.deepEqual({ key: made.key, params: made.params }, expectedStripe(`sub-create-${draftId}`, products.map((p) => p.id)));
    const [draft] = await w.t.db.select().from(subscriptionDrafts).where(and(eq(subscriptionDrafts.orgId, w.shop.orgId), eq(subscriptionDrafts.id, draftId)));
    assert.equal(draft.status, "committed", "the call's draft is committed with it");

    const again = await gql(ATOMIC, { input: { ...createInput(), lines: atomicLines() } });
    assert.deepEqual(again.subscriptionContractAtomicCreate.userErrors, []);
    assert.notEqual(again.subscriptionContractAtomicCreate.contract.id, out.contract.id);
    assert.deepEqual(await attributesOf(again.subscriptionContractAtomicCreate.contract.id), [], "a contract given none has none");
    assert.equal(w.stripe.createdSubscriptions.length, madeBefore + 2);
    const creates = await createTopics();
    assert.equal(creates.length, createsBefore + 2, "one subscription_contracts/create per contract made");
    assert.deepEqual(creates.slice(createsBefore).map((c) => `gid://shopify/SubscriptionContract/${(c.payload as { id: number }).id}`), [out.contract.id, again.subscriptionContractAtomicCreate.contract.id]);
    const ids = await gql(`query { customer(id: "${ada.gid}") { subscriptionContracts(first: 10) { nodes { id status } } } }`);
    assert.deepEqual(ids.customer.subscriptionContracts.nodes.map((n: { status: string }) => n.status).sort(), ["ACTIVE", "ACTIVE", "ACTIVE", "CANCELLED"]);
  });

  test("SubscriptionContract.customerPaymentMethod is the card the contract was made on, not the customer's newest", async () => {
    // A second live card of Ada's, saved after the 4242 the contracts were made on.
    const newer = { ...stripeEvent("payment_method.attached", { ...cardObject("pm_card_newer"), created: 1_900_000_500 }, "evt_pm_newer"), created: 1_900_000_500 };
    assert.equal((await deliver(w.app, w.shop.orgId, newer as never)).status, 200);
    const live = (await w.t.db.select().from(customerPaymentMethods).where(eq(customerPaymentMethods.orgId, w.shop.orgId))).filter((m) => !m.revokedAt);
    assert.deepEqual(live.map((m) => m.last4).sort(), ["0005", "4242"], "two live cards");
    const read = await gql(`query($id: ID!) { subscriptionContract(id: $id) { customerPaymentMethod { instrument { ... on CustomerCreditCard { lastDigits } } } } }`, { id: createdGid });
    assert.deepEqual(read.subscriptionContract.customerPaymentMethod, { instrument: { lastDigits: "4242" } }, "the card Stripe was told to bill (pm_card_ada)");
  });

  test("every refusal names its field and Shopify's code, and changes nothing", async () => {
    const cases: [string, Json, Json][] = [
      ["unknown customer", createInput({ customerId: "gid://shopify/Customer/999999" }), { field: ["input", "customerId"], message: "Customer does not exist", code: "CUSTOMER_DOES_NOT_EXIST" }],
      ["erased customer", createInput({ customerId: cy }), { field: ["input", "customerId"], message: "This customer was erased", code: "CUSTOMER_REDACTED" }],
      ["no card", createInput({}, { paymentMethodId: null }), { field: ["input", "contract", "paymentMethodId"], message: "A new subscription contract needs the customer's saved card", code: "MISSING_CUSTOMER_PAYMENT_METHOD" }],
      ["revoked card", createInput({}, { paymentMethodId: revokedCard }), { field: ["input", "contract", "paymentMethodId"], message: "This card was removed from the customer", code: "MISSING_CUSTOMER_PAYMENT_METHOD" }],
      ["unknown card", createInput({}, { paymentMethodId: "gid://shopify/CustomerPaymentMethod/00000000-0000-4000-8000-000000000000" }), { field: ["input", "contract", "paymentMethodId"], message: "Customer payment method does not exist", code: "MISSING_CUSTOMER_PAYMENT_METHOD" }],
      ["another customer's card", createInput({ customerId: bo }), { field: ["input", "contract", "paymentMethodId"], message: "The payment method belongs to another customer", code: "CUSTOMER_MISMATCH" }],
      ["no billing policy", createInput({}, { billingPolicy: null }), { field: ["input", "contract", "billingPolicy"], message: "A new subscription contract needs a billing policy", code: "PRESENCE" }],
      ["billing count 0", createInput({}, { billingPolicy: { interval: "WEEK", intervalCount: 0 }, deliveryPolicy: { interval: "WEEK", intervalCount: 0 } }), { field: ["input", "contract", "billingPolicy", "intervalCount"], message: "The interval count must be from 1 to 365", code: "NOT_IN_RANGE" }],
      ["billing cycles", createInput({}, { billingPolicy: { interval: "WEEK", intervalCount: 1, maxCycles: 6 } }), { field: ["input", "contract", "billingPolicy"], message: "A contract runs until it is cancelled: minimum and maximum cycles and anchors are not supported", code: "INVALID" }],
      ["delivery not a multiple", createInput({}, { billingPolicy: { interval: "WEEK", intervalCount: 2 }, deliveryPolicy: { interval: "WEEK", intervalCount: 3 } }), { field: ["input", "contract", "deliveryPolicy"], message: "The delivery policy interval must be a multiple of the billing policy interval", code: "DELIVERY_MUST_BE_MULTIPLE_OF_BILLING" }],
      ["delivery more often than billing", createInput({}, { billingPolicy: { interval: "WEEK", intervalCount: 2 }, deliveryPolicy: { interval: "WEEK", intervalCount: 1 } }), { field: ["input", "contract", "deliveryPolicy"], message: "The delivery policy must equal the billing policy: each invoice is one delivery", code: "INVALID" }],
      ["past date", createInput({ nextBillingDate: new Date(Date.now() - DAY).toISOString() }), { field: ["input", "nextBillingDate"], message: "The next billing date must be in the future", code: "INVALID_BILLING_DATE" }],
      ["date beyond 730 days", createInput({ nextBillingDate: new Date(Date.now() + 731 * DAY).toISOString() }), { field: ["input", "nextBillingDate"], message: "The next billing date must be within 730 days", code: "INVALID_BILLING_DATE" }],
      ["another currency", createInput({ currencyCode: "USD" }), { field: ["input", "currencyCode"], message: "The shop bills subscriptions in CAD only", code: "CURRENCY_NOT_ENABLED" }],
      ["51 custom attributes", createInput({}, { customAttributes: Array.from({ length: 51 }, (_, i) => ({ key: `k${i}`, value: "v" })) }),
        { field: ["input", "contract", "customAttributes"], message: "A contract takes at most 50 custom attributes", code: "INVALID" }],
      ["an order-only custom attribute", createInput({}, { customAttributes: [{ key: "taxes_included", value: "true" }] }),
        { field: ["input", "contract", "customAttributes"], message: RESERVED_TAXES_INCLUDED, code: "INVALID" }],
    ];
    for (const [name, input, error] of cases) {
      const before = await snapshot();
      const created = await gql(CREATE, { input });
      assert.deepEqual(created.subscriptionContractCreate, { draft: null, userErrors: [error] }, `create: ${name}`);
      const atomic = await gql(ATOMIC, { input: { ...input, lines: atomicLines() } });
      assert.deepEqual(atomic.subscriptionContractAtomicCreate, { contract: null, userErrors: [error] }, `atomic: ${name}`);
      assert.equal(await snapshot(), before, `${name} changes nothing`);
    }
    const atomicCases: [string, Json, Json][] = [
      ["a discount code", { ...createInput(), lines: atomicLines(), discountCodes: ["WELCOME"] }, { field: ["input", "discountCodes"], message: "Discount codes on a new subscription contract are not supported yet", code: "INVALID" }],
      ["a line discount", { ...createInput(), lines: [{ ...atomicLines()[0], discounts: [{ title: "Loyal", value: { percentage: 10 } }] }] }, { field: ["input", "lines", "0", "discounts"], message: "Line discounts on a new subscription contract are not supported yet", code: "INVALID" }],
      ["no line", { ...createInput(), lines: [] }, { field: ["input", "lines"], message: "A subscription contract needs at least one line", code: "INVALID_LINES" }],
      ["a first line on no plan", { ...createInput(), lines: [atomicLines()[1]] }, { field: ["input", "lines", "0", "line", "sellingPlanId"], message: "The first line of a new subscription contract names its selling plan", code: "PRESENCE" }],
    ];
    for (const [name, input, error] of atomicCases) {
      const before = await snapshot();
      const atomic = await gql(ATOMIC, { input });
      assert.deepEqual(atomic.subscriptionContractAtomicCreate, { contract: null, userErrors: [error] }, `atomic: ${name}`);
      assert.equal(await snapshot(), before, `${name} changes nothing`);
    }
    // A draft committed with no line.
    const empty = await gql(CREATE, { input: createInput() });
    const before = await snapshot();
    const commit = await gql(COMMIT, { d: empty.subscriptionContractCreate.draft.id });
    assert.deepEqual(commit.subscriptionDraftCommit, { contract: null, userErrors: [{ field: ["draftId"], message: "A subscription contract needs at least one line", code: "INVALID_LINES" }] });
    assert.equal(await snapshot(), before);

    // A shop on Stripe Tax makes the contract with Stripe's automatic tax (subscription-stripe-tax.test.ts), from a delivery address Stripe Tax can
    // place: one with no postal code is refused, and changes nothing.
    await w.t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    try {
      const taxed = await snapshot();
      const unplaced = createInput({}, { deliveryMethod: { shipping: { address: { ...ADDRESS, zip: null }, shippingOption: { title: "Standard" } } } });
      const error = { field: ["input", "contract", "deliveryMethod", "shipping", "address", "zip"], message: "On a Stripe Tax shop, a subscription's delivery address needs a postal code in CA", code: "INVALID" };
      assert.deepEqual((await gql(CREATE, { input: unplaced })).subscriptionContractCreate, { draft: null, userErrors: [error] });
      assert.deepEqual((await gql(ATOMIC, { input: { ...unplaced, lines: atomicLines() } })).subscriptionContractAtomicCreate, { contract: null, userErrors: [error] });
      assert.equal(await snapshot(), taxed, "a refused Stripe Tax call makes nothing");
    } finally {
      await w.t.db.update(shops).set({ taxMode: "none" }).where(eq(shops.orgId, w.shop.orgId));
    }
  });

  // An app holding write_own_subscription_contracts makes contracts of its own: src/admin-graphql/subscription-app-ownership.test.ts.
  test("an app without write_own_subscription_contracts is refused both mutations with ACCESS_DENIED and changes nothing", async () => {
    const scopes = ["read_own_subscription_contracts"];
    const appToken = await withTx(w.t.db, async (tx) => {
      const app = await createApp(tx, w.shop.orgId, { title: "Subscriptions app", kind: "custom", scopes }, "test");
      return (await installApp(tx, w.shop.orgId, app.id, scopes, { display: "test", keyId: null }, { merge: false })).token!.token;
    });
    const raw = async (document: string, variables: Json) => {
      const res = await w.app.request("/admin/api/2026-10/graphql.json", {
        method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": appToken }, body: JSON.stringify({ query: document, variables }),
      });
      assert.equal(res.status, 200);
      return (await res.json()) as { data?: any; errors?: { message: string; extensions?: { code?: string } }[] };
    };
    const before = await snapshot();
    const created = await raw(CREATE, { input: createInput() });
    assert.deepEqual([created.data?.subscriptionContractCreate, created.errors?.map((e) => e.extensions?.code)], [null, ["ACCESS_DENIED"]]);
    const atomic = await raw(ATOMIC, { input: { ...createInput(), lines: atomicLines() } });
    assert.deepEqual([atomic.data?.subscriptionContractAtomicCreate, atomic.errors?.map((e) => e.extensions?.code)], [null, ["ACCESS_DENIED"]]);
    assert.equal(await snapshot(), before, "a refused app changes nothing");
  });

  test("a contract bills in a currency an enabled market sells in at a stored rate; one no market sells in is still refused, naming the currencies billed", async () => {
    const market = await w.admin("/markets", { name: "United States", regions: [{ countryCode: "US" }], currencySettings: { baseCurrency: "USD" }, exchangeRate: { rate: "0.73", source: "test" } });
    assert.equal(market.status, 201, await market.text());
    const before = await snapshot();
    const refused = await gql(CREATE, { input: createInput({ currencyCode: "EUR" }) });
    assert.deepEqual(refused.subscriptionContractCreate, { draft: null, userErrors: [{ field: ["input", "currencyCode"], message: "The shop bills subscriptions in CAD, USD only", code: "CURRENCY_NOT_ENABLED" }] });
    assert.equal(await snapshot(), before, "the refusal changes nothing");
    const made = await gql(ATOMIC, { input: { ...createInput({ currencyCode: "USD" }), lines: atomicLines() } });
    assert.deepEqual(made.subscriptionContractAtomicCreate.userErrors, []);
    assert.deepEqual([made.subscriptionContractAtomicCreate.contract.currencyCode, made.subscriptionContractAtomicCreate.contract.deliveryPrice], ["USD", { amount: "3.0", currencyCode: "USD" }]);
    const items = (w.stripe.createdSubscriptions.at(-1)!.params as { items: { price_data: { currency: string; unit_amount: number } }[] }).items;
    assert.deepEqual(items.map((i) => [i.price_data.currency, i.price_data.unit_amount]), [["usd", 900], ["usd", 1250], ["usd", 300]], "Stripe bills the contract's own amounts in its currency");
  });

  test("erasing the customer wipes the address their new contracts and drafts keep", async () => {
    const holding = async () => (await w.t.pool.query(
      "select count(*)::int n from base.cm__subscription_contracts where org_id = $1 and delivery_method::text like '%King St%' union all select count(*)::int from base.cm__subscription_drafts where org_id = $1 and proposal::text like '%King St%'",
      [w.shop.orgId])).rows.map((r: { n: number }) => r.n);
    // The draft and contract of the first create, the three atomic calls (one in USD), and the draft the refusals left with no line.
    assert.deepEqual(await holding(), [4, 5], "four contracts and five drafts hold it before");
    // A contract's attributes may hold another customer's id (a gift's recipient), which db/0623 records as a second subject of the
    // create request. The request is still Ada's: her address, note and attributes go from it with her contract.
    const [boRow] = await w.t.db.select({ id: customers.id }).from(customers).where(and(eq(customers.orgId, w.shop.orgId), eq(customers.legacyId, BigInt(bo.split("/").pop()!))));
    const gift = [{ key: "gift_recipient_id", value: boRow.id }, { key: "gift_message", value: "Call Ada create164" }];
    assert.deepEqual((await gql(CREATE, { input: createInput({}, { customAttributes: gift }) })).subscriptionContractCreate.userErrors, []);
    assert.deepEqual((await gql(ATOMIC, { input: { ...createInput({}, { customAttributes: gift }), lines: atomicLines() } })).subscriptionContractAtomicCreate.userErrors, []);
    // Her requests: the ones recorded with her as a subject (the refusal cases' requests for Bo and Cy reuse her address and are theirs).
    const requests = async (text: string) => (await w.t.pool.query(`select action, subject_customer_ids::text[] subjects from base.cm__gov_requests
      where org_id = $1 and action like 'cm.subscription.%' and subject_customer_ids @> array[$3::uuid]
        and (params::text like $2 or coalesce(outcome::text, '') like $2 or coalesce(execution_result::text, '') like $2) order by action`,
    [w.shop.orgId, `%${text}%`, ada.id])).rows;
    assert.deepEqual((await requests("create164")).map((r) => [r.action, [...r.subjects].sort()]),
      [["cm.subscription.atomic_create", [ada.id, boRow.id].sort()], ["cm.subscription.create", [ada.id, boRow.id].sort()]], "the setup: both requests name Bo too");
    await withTx(w.t.db, (tx) => redactCustomer(tx, w.shop.orgId, ada.id, { by: "test", reason: "test" } as never, true, new Date()), { orgId: w.shop.orgId });
    assert.deepEqual(await holding(), [0, 0]);
    assert.deepEqual([await requests("create164"), await requests("King St"), await requests("Welcome back")], [[], [], []], "no request about her contracts keeps her words or address");
    const queued = async (text: string) => (await w.t.pool.query(`select (select count(*)::int from base.cm__outbox where org_id = $1 and payload::text like $2)
      + (select count(*)::int from base.cm__webhook_deliveries where org_id = $1 and coalesce(body::text, '') like $2) n`, [w.shop.orgId, `%${text}%`])).rows[0].n;
    assert.deepEqual([await queued("create164"), await queued("King St")], [0, 0], "no queued event or delivery about her contracts keeps them");
  });
});
