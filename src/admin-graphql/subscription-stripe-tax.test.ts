// A subscription contract made through the Admin API on a shop that charges tax with Stripe Tax. Its Stripe subscription has
// automatic tax on, as a checkout's has: tax-exclusive prices and Stripe's shipping tax code on the shipping item, so each renewal invoice bills tax
// and the renewal order carries what Stripe charged. Through the real Admin GraphQL route with FakeStripe. Expected values are written out by hand:
// the Tee in Large at 9.00, two of them, weekly, 3.00 delivery by "Standard" to 12 King St W in Toronto, on Ada's saved card on Stripe customer cus_test_1.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { SHIPPING_TAX_CODE } from "../checkout/start.ts";
import { stripeEvent } from "../checkout/test-support.ts";
import { customerPaymentMethods, customers, orderLines, orders, products, sellingPlans, shops, subscriptionContracts, subscriptionDrafts } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, IDS, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

const DAY = 86_400_000;
const NEXT = new Date(Math.floor((Date.now() + 10 * DAY) / 1000) * 1000);
const ADDRESS = { firstName: "Ada", lastName: "Lovelace", address1: "12 King St W", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5H 1A1" };
const CALGARY = { firstName: "Ada", lastName: "Lovelace", address1: "100 7 Ave SW", city: "Calgary", provinceCode: "AB", countryCode: "CA", zip: "T2P 1J9" };
/** Where Ada's Stripe customer is: Toronto, as her first checkout set it. Stripe Tax taxes her subscriptions there, whatever their delivery address. */
const TORONTO_AT_STRIPE = { country: "CA", state: "ON", postalCode: "M5H 1A1" };

describe("Admin GraphQL: a new subscription contract on a Stripe Tax shop", () => {
  let w: World;
  let restoreLog: () => void;
  let ada: string;
  let card: string;
  let planGid: string;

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
  const createInput = (address: Json = ADDRESS) => ({
    customerId: ada, nextBillingDate: NEXT.toISOString(), currencyCode: "CAD",
    contract: { paymentMethodId: card, billingPolicy: { interval: "WEEK", intervalCount: 1 }, deliveryPolicy: { interval: "WEEK", intervalCount: 1 }, deliveryPrice: "3.00",
      deliveryMethod: { shipping: { address, shippingOption: { title: "Standard" } } } },
  });
  const lines = () => [{ line: { productVariantId: w.shop.B.gid, quantity: 2, currentPrice: "9.00", sellingPlanId: planGid } }];
  const CREATE = `mutation($input: SubscriptionContractCreateInput!) { subscriptionContractCreate(input: $input) { draft { id } ${ERRORS} } }`;
  const ATOMIC = `mutation($input: SubscriptionContractAtomicCreateInput!) { subscriptionContractAtomicCreate(input: $input) { contract { id } ${ERRORS} } }`;
  const LINE_ADD = `mutation($d: ID!, $input: SubscriptionLineInput!) { subscriptionDraftLineAdd(draftId: $d, input: $input) { lineAdded { quantity } ${ERRORS} } }`;
  const COMMIT = `mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { contract { id } ${ERRORS} } }`;
  const counts = async () => ({
    contracts: (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId))).length,
    drafts: (await w.t.db.select().from(subscriptionDrafts).where(eq(subscriptionDrafts.orgId, w.shop.orgId))).length,
    subscriptions: w.stripe.createdSubscriptions.length,
  });

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("agqlstax", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    planGid = `gid://shopify/SellingPlan/${plan.legacyId}`;
    // Ada, from an earlier checkout contract, and her saved card.
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: planGid }], "ada@example.com"));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "ada@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id))).status, 200);
    const [first] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId));
    const [row] = await w.t.db.select().from(customers).where(and(eq(customers.orgId, w.shop.orgId), eq(customers.id, first.customerId)));
    ada = `gid://shopify/Customer/${row.legacyId}`;
    const pm = { id: "pm_card_ada", object: "payment_method", type: "card", created: 1_900_000_000, customer: IDS.customer, billing_details: { name: "Ada Lovelace" },
      card: { brand: "visa", last4: "4242", exp_month: 8, exp_year: 2031 } };
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("payment_method.attached", pm, "evt_pm_ada"))).status, 200);
    const [method] = await w.t.db.select().from(customerPaymentMethods).where(eq(customerPaymentMethods.orgId, w.shop.orgId));
    card = `gid://shopify/CustomerPaymentMethod/${method.id}`;
    await w.t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    w.stripe.customerAddresses.set(IDS.customer, { address: TORONTO_AT_STRIPE });
  });
  after(async () => {
    await settleBackgroundEmails();
    restoreLog();
    await w.t.drop();
  });

  test("the contract is made with Stripe's automatic tax: tax-exclusive prices, and the shipping item carries Stripe's shipping tax code", async () => {
    const productsBefore = w.stripe.products.length;
    const out = (await gql(ATOMIC, { input: { ...createInput(), lines: lines() } })).subscriptionContractAtomicCreate;
    assert.deepEqual(out.userErrors, []);
    const made = w.stripe.createdSubscriptions.at(-1)!;
    assert.deepEqual(made.params.automatic_tax, { enabled: true });
    const items = made.params.items as { quantity: number; price_data: { unit_amount: number; tax_behavior?: string } }[];
    assert.deepEqual(items.map((i) => [i.quantity, i.price_data.unit_amount, i.price_data.tax_behavior]), [[2, 900, "exclusive"], [1, 300, "exclusive"]]);
    assert.deepEqual(w.stripe.products.slice(productsBefore).map((p) => (p.params as { tax_code?: string }).tax_code ?? null), [null, SHIPPING_TAX_CODE]);
  });

  test("its renewal order carries the tax Stripe charged on the cycle's invoice, the lines' and the shipping's, with nothing to review", async () => {
    const subscription = w.stripe.createdSubscriptions.at(-1)!.id;
    const [contract] = await w.t.db.select().from(subscriptionContracts).where(and(eq(subscriptionContracts.orgId, w.shop.orgId), eq(subscriptionContracts.stripeSubscriptionId, subscription)));
    // 2 x 9.00 + 3.00 shipping = 21.00, and 13 percent HST: 2.34 on the Tee and 0.39 on the shipping. 23.73 in all.
    const invoice = invoiceObject(w, null, { id: "in_stax_cycle_1", subscription, reason: "subscription_cycle", total: 2373, tax: 273, intent: "pi_stax_cycle_1", periodEnd: NEXT.getTime() / 1000 + 7 * 86400 });
    invoice.lines = { data: [
      { id: "il_stax_tee", amount: 1800, quantity: 2, description: "2 × Tee (at $9.00 / week)", taxes: [{ amount: 234, tax_behavior: "exclusive" }] },
      { id: "il_stax_ship", amount: 300, quantity: 1, description: "1 × Standard (at $3.00 / week)", taxes: [{ amount: 39, tax_behavior: "exclusive" }] },
    ] } as never;
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", invoice, "evt_stax_cycle_1"))).status, 200);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.subscriptionContractId, contract.id)));
    assert.deepEqual({ subtotal: order.subtotalMinor, shipping: order.shippingMinor, shippingTax: order.shippingTaxMinor, tax: order.taxMinor, total: order.totalMinor, attention: order.attentionReason, hold: order.holdReason },
      { subtotal: 1800n, shipping: 300n, shippingTax: 39n, tax: 273n, total: 2373n, attention: null, hold: null });
    const taxed = await w.t.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id))).orderBy(asc(orderLines.unitPriceMinor));
    assert.deepEqual(taxed.map((l) => [l.quantity, l.unitPriceMinor, l.taxMinor, l.taxReference]), [[2, 900n, 234n, "il_stax_tee"]]);
  });

  test("a delivery address Stripe Tax cannot place is refused before anything is made: a country, and a postal code where the country has one", async () => {
    const before = await counts();
    const at = ["input", "contract", "deliveryMethod", "shipping", "address"];
    for (const [address, field] of [
      [{ ...ADDRESS, zip: null }, "zip"],
      [{ ...ADDRESS, countryCode: null, provinceCode: null }, "countryCode"],
    ] as const) {
      const created = (await gql(CREATE, { input: createInput(address) })).subscriptionContractCreate;
      assert.equal(created.draft, null);
      assert.deepEqual(created.userErrors.map((e: Json) => [e.field, e.code]), [[[...at, field], "INVALID"]]);
      assert.match(created.userErrors[0].message, /Stripe Tax/);
      const atomic = (await gql(ATOMIC, { input: { ...createInput(address), lines: lines() } })).subscriptionContractAtomicCreate;
      assert.deepEqual(atomic, { contract: null, userErrors: created.userErrors });
    }
    assert.deepEqual(await counts(), before, "nothing is made");
  });

  test("when Stripe cannot place the customer for tax (customer_tax_location_invalid), the call is refused with a clear userError and makes nothing", async () => {
    const before = await counts();
    w.stripe.refuseSubscriptionCreate = { code: "customer_tax_location_invalid", message: "The customer's location isn't recognized." };
    try {
      const atomic = (await gql(ATOMIC, { input: { ...createInput(), lines: lines() } })).subscriptionContractAtomicCreate;
      assert.equal(atomic.contract, null);
      assert.deepEqual(atomic.userErrors.map((e: Json) => [e.field, e.code]), [[["input", "contract", "paymentMethodId"], "INVALID"]]);
      assert.match(atomic.userErrors[0].message, /Stripe Tax cannot tell where this customer is/);
    } finally {
      w.stripe.refuseSubscriptionCreate = null;
    }
    assert.deepEqual(await counts(), before, "no contract, no draft, no subscription");
  });

  test("a tax-exempt customer's contract is made without Stripe's automatic tax, as their checkout is (tax mode none)", async () => {
    const [row] = await w.t.db.select().from(customers).where(and(eq(customers.orgId, w.shop.orgId), eq(customers.legacyId, BigInt(ada.split("/").at(-1)!))));
    await w.t.db.update(customers).set({ taxExempt: true }).where(and(eq(customers.orgId, w.shop.orgId), eq(customers.id, row.id)));
    try {
      const out = (await gql(ATOMIC, { input: { ...createInput(), lines: lines() } })).subscriptionContractAtomicCreate;
      assert.deepEqual(out.userErrors, []);
      const made = w.stripe.createdSubscriptions.at(-1)!;
      assert.equal(made.params.automatic_tax, undefined);
      const items = made.params.items as { price_data: { tax_behavior?: string } }[];
      assert.deepEqual(items.map((i) => i.price_data.tax_behavior), [undefined, undefined]);
      // Its renewal invoice charges no tax, and the renewal order takes that with nothing to review or hold.
      const [contract] = await w.t.db.select().from(subscriptionContracts).where(and(eq(subscriptionContracts.orgId, w.shop.orgId), eq(subscriptionContracts.stripeSubscriptionId, made.id)));
      const invoice = invoiceObject(w, null, { id: "in_exempt_cycle_1", subscription: made.id, reason: "subscription_cycle", total: 2100, tax: 0, intent: "pi_exempt_cycle_1", periodEnd: NEXT.getTime() / 1000 + 7 * 86400 });
      invoice.lines = { data: [
        { id: "il_exempt_tee", amount: 1800, quantity: 2, description: "2 × Tee (at $9.00 / week)", taxes: [] },
        { id: "il_exempt_ship", amount: 300, quantity: 1, description: "1 × Standard (at $3.00 / week)", taxes: [] },
      ] } as never;
      assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", invoice, "evt_exempt_cycle_1"))).status, 200);
      const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.subscriptionContractId, contract.id)));
      assert.deepEqual({ tax: order.taxMinor, shippingTax: order.shippingTaxMinor, total: order.totalMinor, attention: order.attentionReason, hold: order.holdReason },
        { tax: 0n, shippingTax: 0n, total: 2100n, attention: null, hold: null });
    } finally {
      await w.t.db.update(customers).set({ taxExempt: false }).where(and(eq(customers.orgId, w.shop.orgId), eq(customers.id, row.id)));
    }
  });

  test("a delivery address in another province than the one Stripe taxes the customer at is refused before anything is made, and the Stripe customer is only read", async () => {
    const before = await counts();
    const reads = w.stripe.customerTaxAddressCalls.length;
    const atomic = (await gql(ATOMIC, { input: { ...createInput(CALGARY), lines: lines() } })).subscriptionContractAtomicCreate;
    assert.equal(atomic.contract, null);
    assert.deepEqual(atomic.userErrors.map((e: Json) => [e.field, e.code]), [[["input", "contract", "deliveryMethod", "shipping", "address"], "INVALID"]]);
    assert.match(atomic.userErrors[0].message, /Stripe Tax/);
    assert.match(atomic.userErrors[0].message, /province/);
    // The Stripe customer is shared: the message must not send staff to change it, which would re-tax every other subscription of the customer.
    assert.match(atomic.userErrors[0].message, /shared/);
    assert.match(atomic.userErrors[0].message, /every other subscription/);
    assert.doesNotMatch(atomic.userErrors[0].message, /change it in Stripe/);
    assert.deepEqual(w.stripe.customerTaxAddressCalls.slice(reads), [{ customerId: IDS.customer, paymentMethodId: "pm_card_ada" }]);
    assert.deepEqual(await counts(), before, "no contract, no draft, no subscription");
    assert.deepEqual(w.stripe.customerAddresses.get(IDS.customer), { address: TORONTO_AT_STRIPE }, "the shared Stripe customer is not changed");
  });

  test("on the draft path the draft is made and its commit is refused on draftId, the field the commit has; nothing is made at Stripe", async () => {
    const created = (await gql(CREATE, { input: createInput(CALGARY) })).subscriptionContractCreate;
    assert.deepEqual(created.userErrors, []);
    const added = (await gql(LINE_ADD, { d: created.draft.id, input: lines()[0].line })).subscriptionDraftLineAdd;
    assert.deepEqual(added.userErrors, []);
    const before = await counts();
    const committed = (await gql(COMMIT, { d: created.draft.id })).subscriptionDraftCommit;
    assert.equal(committed.contract, null);
    assert.deepEqual(committed.userErrors.map((e: Json) => [e.field, e.code]), [[["draftId"], "INVALID"]]);
    assert.match(committed.userErrors[0].message, /province/);
    assert.deepEqual(await counts(), before);
  });

  test("Stripe's order decides: its shipping address first, then its address, then the card's billing address; with none the contract is refused", async () => {
    const atomic = async (address: Json) => (await gql(ATOMIC, { input: { ...createInput(address), lines: lines() } })).subscriptionContractAtomicCreate;
    try {
      // Its shipping address is in Alberta: a Toronto delivery is refused, a Calgary one made (postal codes compared without case or spaces).
      w.stripe.customerAddresses.set(IDS.customer, { shipping: { country: "CA", state: "AB", postalCode: "t2p1j9" }, address: TORONTO_AT_STRIPE });
      assert.match((await atomic(ADDRESS)).userErrors[0]?.message ?? "", /Stripe Tax/);
      assert.deepEqual((await atomic(CALGARY)).userErrors, []);
      // Only the card's billing address: it decides.
      w.stripe.customerAddresses.delete(IDS.customer);
      w.stripe.paymentMethodAddresses.set("pm_card_ada", TORONTO_AT_STRIPE);
      assert.deepEqual((await atomic(ADDRESS)).userErrors, []);
      assert.match((await atomic({ ...ADDRESS, zip: "M5V 2T6" })).userErrors[0]?.message ?? "", /postal code/);
      // No address at all: refused on the card, before Stripe is asked to make anything.
      w.stripe.paymentMethodAddresses.delete("pm_card_ada");
      const before = await counts();
      const none = await atomic(ADDRESS);
      assert.deepEqual(none.userErrors.map((e: Json) => [e.field, e.code]), [[["input", "contract", "paymentMethodId"], "INVALID"]]);
      assert.match(none.userErrors[0].message, /Stripe Tax cannot tell where this customer is/);
      assert.deepEqual(await counts(), before);
    } finally {
      w.stripe.paymentMethodAddresses.delete("pm_card_ada");
      w.stripe.customerAddresses.set(IDS.customer, { address: TORONTO_AT_STRIPE });
    }
  });

  // Stripe keeps a state as it was typed. "Ontario" at Stripe and "ON" on the contract are one province; Alberta is another.
  test("Stripe's state is compared as a province, by its code or its name", async () => {
    const atomic = async (address: Json) => (await gql(ATOMIC, { input: { ...createInput(address), lines: lines() } })).subscriptionContractAtomicCreate;
    try {
      w.stripe.customerAddresses.set(IDS.customer, { address: { ...TORONTO_AT_STRIPE, state: "Ontario" } });
      assert.deepEqual((await atomic(ADDRESS)).userErrors, []);
      assert.match((await atomic(CALGARY)).userErrors[0]?.message ?? "", /province/);
    } finally {
      w.stripe.customerAddresses.set(IDS.customer, { address: TORONTO_AT_STRIPE });
    }
  });

  // Stripe taxed the renewal where the shared Stripe customer is, for the contract's Toronto address. Moved to Calgary it would ship
  // where it was not taxed, so the move is refused (REST and Admin GraphQL, two copies at once included); a move within Ontario is an ordinary edit.
  test("a renewal order of a Stripe Tax contract refuses a shipping address in another province or country, and takes one in the same province", async () => {
    const orgId = w.shop.orgId;
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.stripeInvoiceId, "in_stax_cycle_1")));
    assert.equal((order.shippingAddress as Json).provinceCode, "ON", "the setup: the renewal ships to the contract's Toronto address");
    const state = async (id = order.id) => (await w.t.pool.query(`select shipping_address, version, tax_minor::text tax, total_minor::text total,
      (select count(*)::int from base.cm__order_comments c where c.org_id = o.org_id and c.order_id = o.id) comments from base.cm__orders o where org_id = $1 and id = $2`, [orgId, id])).rows[0];
    const before = await state();
    const patch = (address: Json, number = order.number) => w.admin(`/orders/${number}`, { shippingAddress: address }, "PATCH");
    const UPDATE = `mutation($input: OrderInput!) { orderUpdate(input: $input) { order { id } userErrors { field message } } }`;

    const both = await Promise.all([patch(CALGARY), patch(CALGARY)]);
    for (const res of both) {
      assert.equal(res.status, 409);
      const { error } = (await res.json()) as { error: string };
      assert.match(error, /Stripe Tax/);
      assert.match(error, /ON, CA/);
    }
    const seattle = { ...ADDRESS, address1: "400 Broad St", city: "Seattle", provinceCode: "WA", countryCode: "US", zip: "98109" };
    assert.equal((await patch(seattle)).status, 409, "another country is refused too");
    const graphql = (await gql(UPDATE, { input: { id: `gid://shopify/Order/${order.legacyId}`, shippingAddress: CALGARY } })).orderUpdate;
    assert.equal(graphql.order, null);
    assert.match(graphql.userErrors[0].message, /Stripe Tax/);
    assert.deepEqual(await state(), before, "nothing changed: address, version, tax, total and timeline");

    const bay = { ...ADDRESS, address1: "200 Bay St", zip: "M5J 2J5" };
    const moved = await patch(bay);
    assert.equal(moved.status, 200, await moved.clone().text());
    const after = await state();
    assert.deepEqual([after.shipping_address.address1, after.version, after.tax, after.total, after.comments], ["200 Bay St", before.version + 1, "273", "2373", before.comments + 1]);

    // A tax-exempt customer's contract has no automatic tax (the test above): its renewal is an ordinary order and may move to Calgary.
    const [exempt] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.stripeInvoiceId, "in_exempt_cycle_1")));
    const [contract] = await w.t.db.select().from(subscriptionContracts).where(and(eq(subscriptionContracts.orgId, orgId), eq(subscriptionContracts.id, exempt.subscriptionContractId!)));
    await w.t.db.update(customers).set({ taxExempt: true }).where(and(eq(customers.orgId, orgId), eq(customers.id, contract.customerId)));
    try {
      const res = await patch(CALGARY, exempt.number);
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal((await state(exempt.id)).shipping_address.provinceCode, "AB");
    } finally {
      await w.t.db.update(customers).set({ taxExempt: false }).where(and(eq(customers.orgId, orgId), eq(customers.id, contract.customerId)));
    }
  });

  test("a product's tax code goes on its Stripe product when the contract is made and again when a contract edit rebuilds the items", async () => {
    const productOf = eq(products.id, w.product.id);
    const setCode = (taxCode: string | null) => w.t.db.update(products).set({ taxCode }).where(and(eq(products.orgId, w.shop.orgId), productOf));
    const codes = (from: number) => w.stripe.products.slice(from).map((p) => (p.params as { tax_code?: string }).tax_code ?? null);
    await setCode("txcd_99999999");
    try {
      const atCreate = w.stripe.products.length;
      const out = (await gql(ATOMIC, { input: { ...createInput(), lines: lines() } })).subscriptionContractAtomicCreate;
      assert.deepEqual(out.userErrors, []);
      assert.deepEqual(codes(atCreate), ["txcd_99999999", SHIPPING_TAX_CODE]);

      // Stripe holds the two items the create made, tax-exclusive. Three Tees instead of two: the commit makes new products for the items.
      const made = w.stripe.createdSubscriptions.at(-1)!;
      const [tee, ship] = w.stripe.products.slice(atCreate);
      const item = (i: number, product: string, quantity: number, unit: number) => ({ id: `si_tc_${i}`, object: "subscription_item", quantity,
        price: { id: `price_tc_${i}`, product, unit_amount: unit, currency: "cad", tax_behavior: "exclusive" } });
      w.stripe.subscriptionObjects.set(made.id, { id: made.id, object: "subscription", status: "active",
        items: { object: "list", data: [item(0, tee.id, 2, 900), item(1, ship.id, 1, 300)], has_more: false } });
      const opened = (await gql(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } ${ERRORS} } }`, { id: out.contract.id })).subscriptionContractUpdate;
      assert.deepEqual(opened.userErrors, []);
      const draft = opened.draft.id;
      const line = (await gql(`query($id: ID!) { subscriptionDraft(id: $id) { lines(first: 1) { nodes { id } } } }`, { id: draft })).subscriptionDraft.lines.nodes[0].id;
      assert.deepEqual((await gql(`mutation($d: ID!, $l: ID!) { subscriptionDraftLineUpdate(draftId: $d, lineId: $l, input: { quantity: 3 }) { ${ERRORS} } }`, { d: draft, l: line })).subscriptionDraftLineUpdate.userErrors, []);
      const atEdit = w.stripe.products.length;
      assert.deepEqual((await gql(COMMIT, { d: draft })).subscriptionDraftCommit.userErrors, []);
      assert.deepEqual(codes(atEdit), ["txcd_99999999", SHIPPING_TAX_CODE]);
    } finally {
      await setCode(null);
    }
  });
});
