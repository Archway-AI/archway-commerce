import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { test, type TestContext } from "node:test";
import { and, eq } from "drizzle-orm";
import { seedShop, stripeEvent } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { makeAppRole } from "../db/rls-test-support.ts";
import { customerPaymentMethods, customers, localDeliveryZones, marketCountries, markets, orders, outbox, sellingPlans, shippingRates, shippingZones, shops, subscriptionContracts, subscriptionDrafts, variants } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, IDS, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world, type Json } from "../subscriptions/test-support.ts";
import { quoteOrderTax } from "../tax/order-tax.ts";

const address = { firstName: "Ada", lastName: "Lovelace", address1: "55 King St", city: "Vancouver", provinceCode: "BC", countryCode: "CA", zip: "V6B 1A1" };
const deliveryMethod = { shipping: { address } };
const selection = `deliveryMethod { ... on SubscriptionDeliveryMethodShipping {
  address { firstName lastName address1 city provinceCode countryCode: countryCodeV2 zip } shippingOption { title }
} }`;
const errors = "userErrors { field message code }";

async function subscribe(t: TestContext, taxMode: "none" | "stripe_tax" = "none", canadaMarket = false) {
  const restore = setLogSink(() => {});
  t.after(restore);
  const w = await world("agqladdress");
  t.after(settleBackgroundEmails);
  const { orgId } = w.shop;
  const { db } = w.t;
  if (taxMode === "stripe_tax") await db.update(shops).set({ taxMode }).where(eq(shops.orgId, orgId));
  if (canadaMarket) {
    await db.update(shops).set({ currency: "USD", country: "US" }).where(eq(shops.orgId, orgId));
    await db.update(variants).set({ currency: "USD" }).where(eq(variants.orgId, orgId));
    assert.equal((await w.admin("/markets", {
      name: "Canada", regions: [{ countryCode: "CA" }], currencySettings: { baseCurrency: "CAD" }, exchangeRate: { rate: "1.00", source: "test" },
    })).status, 201);
  }
  const zoneId = randomUUIDv7();
  await db.insert(shippingZones).values({ orgId, id: zoneId, name: "Canada", countries: canadaMarket ? ["CA", "US"] : ["CA"], regions: [] });
  await db.insert(shippingRates).values({ orgId, id: randomUUIDv7(), zoneId, name: "Courier", kind: "flat", amountMinor: 500n });
  assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
  const [weekly] = await db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
  const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: `gid://shopify/SellingPlan/${weekly.legacyId}` }]));
  const session = subscriptionSessionEvent(w, started);
  if (taxMode === "stripe_tax") {
    assert.deepEqual(started.session.params.automatic_tax, { enabled: true });
    Object.assign(session.data.object, { automatic_tax: { enabled: true, status: "complete" }, total_details: { amount_tax: 0, amount_discount: 0, amount_shipping: 0 } });
  }
  assert.equal((await deliver(w.app, orgId, session)).status, 200);
  assert.equal((await deliver(w.app, orgId, subscriptionEvent(w, "created", started.checkout.id))).status, 200);
  const row = async () => (await db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, orgId)))[0];
  const original = await row();
  const id = `gid://shopify/SubscriptionContract/${original.legacyId}`;
  const gql = async (query: string, variables: Json, headers: Record<string, string> = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN, ...headers }, body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data: Json; errors?: unknown };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const open = async () => {
    const { subscriptionContractUpdate: result } = await gql(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } ${errors} } }`, { id });
    assert.deepEqual(result.userErrors, []);
    return result.draft.id as string;
  };
  const edit = async (d: string, i: Json, headers = {}) => (await gql(`mutation($d: ID!, $i: SubscriptionDraftInput!) {
    subscriptionDraftUpdate(draftId: $d, input: $i) { draft { ${selection} } ${errors} }
  }`, { d, i }, headers)).subscriptionDraftUpdate;
  const commit = async (d: string, headers = {}) => (await gql(`mutation($d: ID!) {
    subscriptionDraftCommit(draftId: $d) { contract { id ${selection} } ${errors} }
  }`, { d }, headers)).subscriptionDraftCommit;
  // A cycle's invoice for the contract's 900 line and 500 shipping, untaxed; its renewal order.
  let cycle = 0;
  const renew = async () => {
    const invoice = invoiceObject(w, original.checkoutId, { id: `in_address_${++cycle}`, total: 1400, periodEnd: 1_900_000_000 + cycle * 604_800 });
    const period = invoice.lines.data[0].period;
    const lines = { data: [{ id: `il_item_${cycle}`, amount: 900, quantity: 1, period }, { id: `il_ship_${cycle}`, amount: 500, quantity: 1, period }] };
    assert.equal((await deliver(w.app, orgId, stripeEvent("invoice.paid", { ...invoice, lines }))).status, 200);
    const [renewal] = await db.select().from(orders).where(eq(orders.stripeInvoiceId, invoice.id));
    assert.ok(renewal, `renewal of ${invoice.id}`);
    return renewal;
  };
  return { w, db, orgId, checkout: started.checkout, weekly, original, row, id, gql, open, edit, commit, renew };
}

/** A staged address edit committed in one go: the commit's result. */
async function move(s: Awaited<ReturnType<typeof subscribe>>, to: Json, extra: Json = {}) {
  const d = await s.open();
  assert.deepEqual((await s.edit(d, { deliveryMethod: { shipping: { address: to } }, ...extra })).userErrors, []);
  return s.commit(d);
}

test("an address-only edit keeps the checkout option and changes the renewal and its tax destination, leaving checkout intact", async (t) => {
  const { w, db, orgId, original, row, id, gql, open, edit, commit } = await subscribe(t);
  t.after(() => w.t.drop());
  const origin = async () => (await db.select({ address: orders.shippingAddress, method: orders.shippingMethod }).from(orders).where(eq(orders.id, original.originOrderId!)))[0];
  const before = await origin();
  assert.equal(before.address?.city, "Toronto");
  assert.equal((before.method as Json).title, "Courier");
  const updates = () => db.select({ id: outbox.id }).from(outbox).where(and(eq(outbox.orgId, orgId), eq(outbox.topic, "subscription_contracts/update")));
  const count = (await updates()).length;
  const d = await open();
  const expected = { deliveryMethod: { address, shippingOption: { title: "Courier" } } };
  assert.deepEqual(await edit(d, { deliveryMethod }), { draft: expected, userErrors: [] });
  assert.deepEqual((await gql(`query($d: ID!) { subscriptionDraft(id: $d) { ${selection} } }`, { d })).subscriptionDraft, expected);
  assert.deepEqual(await row(), original);
  const key = { "idempotency-key": randomUUID() };
  for (let i = 0; i < 2; i++) assert.deepEqual(await commit(d, key), { contract: { id, ...expected }, userErrors: [] });
  assert.deepEqual((await gql(`query($id: ID!) { subscriptionContract(id: $id) { ${selection} } }`, { id })).subscriptionContract, expected);
  const saved = await row();
  assert.equal(saved.version, original.version + 1);
  assert.equal(saved.deliveryMethod?.title, "Courier");
  assert.equal((await updates()).length, count + 1);
  assert.deepEqual(await origin(), before);

  // Stripe already collected the tax on invoice.paid. Commerce keeps that breakdown and uses the renewal address for subsequent tax quotes.
  const invoice = invoiceObject(w, original.checkoutId, { total: 1568, tax: 168 });
  const period = invoice.lines.data[0].period;
  const lines = { data: [
    { id: "il_item", amount: 900, quantity: 1, period, taxes: [{ amount: 108, tax_behavior: "exclusive" }] },
    { id: "il_ship", amount: 500, quantity: 1, period, taxes: [{ amount: 60, tax_behavior: "exclusive" }] },
  ] };
  assert.equal((await deliver(w.app, orgId, stripeEvent("invoice.paid", { ...invoice, lines }))).status, 200);
  const [renewal] = await db.select().from(orders).where(eq(orders.stripeInvoiceId, invoice.id));
  assert.deepEqual(renewal.shippingAddress, saved.deliveryMethod?.address);
  assert.deepEqual(renewal.shippingMethod, { ...before.method as Json, title: "Courier", amountMinor: "500" });
  assert.deepEqual([renewal.taxMinor, renewal.shippingTaxMinor, renewal.attentionReason], [168n, 60n, null]);
  await db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, orgId));
  await quoteOrderTax(db, w.stripe, renewal, [{ reference: "il_item", quantity: 1, amountMinor: 900n }], "renewal");
  assert.deepEqual(w.stripe.taxCalls.at(-1)?.customer_details?.address, { country: "CA", state: "BC", postal_code: address.zip, city: address.city, line1: address.address1 });
  const move = (shippingAddress: Json) => w.admin(`/orders/${renewal.number}`, { shippingAddress }, "PATCH");
  assert.equal((await move(before.address!)).status, 409, "the renewal was taxed in BC, not the origin's ON");
  assert.equal((await move({ ...address, address1: "56 King St" })).status, 200);
  assert.deepEqual(await origin(), before);
});

test("a retry after a lost pause response cannot overwrite a competing draft's address, even when both paused", async (t) => {
  const { w, row, open, edit, commit } = await subscribe(t);
  t.after(() => w.t.drop());
  const a = await open();
  const b = await open();
  assert.deepEqual((await edit(a, { status: "PAUSED", deliveryMethod })).userErrors, []);
  assert.deepEqual((await edit(b, { status: "PAUSED", deliveryMethod: { shipping: { address: { ...address, address1: "2 Other St" } } } })).userErrors, []);
  const key = { "idempotency-key": randomUUID() };
  w.stripe.beforeSubscriptionUpdate = async (_key, params) => {
    if (params.pause_collection) {
      w.stripe.subscriptionFault = "timeout_after";
      w.stripe.failRetrieveSubscription = true;
    }
  };
  try {
    assert.match((await commit(b, key)).userErrors[0].message, /outcome is unknown/);
  } finally {
    w.stripe.beforeSubscriptionUpdate = null;
    w.stripe.failRetrieveSubscription = false;
    w.stripe.subscriptionFault = null;
  }
  assert.deepEqual((await commit(a)).userErrors, []);
  const saved = await row();
  assert.deepEqual([saved.status, saved.deliveryMethod?.address.address1], ["paused", address.address1]);
  assert.equal((await commit(b, key)).userErrors[0].code, "STALE_CONTRACT");
  assert.deepEqual(await row(), saved);
});

test("only valid shipping edits can change the option, and another tenant cannot read or change the draft", async (t) => {
  const { w, db, orgId, open, edit, commit } = await subscribe(t);
  // makeAppRole drops w.t after it removes its role.
  const { roleDb } = await makeAppRole(t, w.t, { grantAll: true });
  const d = await open();
  for (const invalid of [{ pickup: {} }, { localDelivery: {} }, {}, { shipping: {} }, { shipping: { address: {} } }, { shipping: { address: { address1: "  " } } }]) {
    const result = await edit(d, { deliveryMethod: invalid });
    assert.equal(result.draft, null);
    assert.deepEqual(result.userErrors[0].field.slice(0, 2), ["input", "deliveryMethod"]);
    assert.ok(result.userErrors[0].message);
  }
  const badZone = await edit(d, { deliveryMethod: { shipping: { address: { ...address, provinceCode: "XX" } } } });
  assert.deepEqual(badZone.userErrors[0].field, ["input", "deliveryMethod", "shipping", "address", "provinceCode"]);
  const renamed = { shipping: { address, shippingOption: { title: "  Express  " } } };
  assert.deepEqual((await edit(d, { deliveryMethod: renamed })).userErrors, []);
  const other = await seedShop(db);
  const owner = await createKey(db, { orgId: other.orgId, kind: "person", role: "owner", display: "Owner" });
  const headers = { "x-shopify-access-token": owner.key };
  assert.match((await edit(d, { deliveryMethod }, headers)).userErrors[0].message, /does not exist/);
  assert.match((await commit(d, headers)).userErrors[0].message, /does not exist/);
  const read = (orgId: string) => withTx(roleDb.db, async tx => tx.select({ method: subscriptionDrafts.deliveryMethod }).from(subscriptionDrafts), { orgId });
  assert.deepEqual(await read(other.orgId), []);
  assert.equal((await read(orgId))[0].method?.title, "Express");
  assert.equal((await commit(d)).contract.deliveryMethod.shippingOption.title, "Express");
  const next = await open();
  assert.equal((await edit(next, { deliveryMethod: { shipping: { address, shippingOption: {} } } })).draft.deliveryMethod.shippingOption.title, "Express");
});

test("a Stripe Tax checkout accepts an address change only when Stripe will tax the new destination", async (t) => {
  const { w, original, row, open, edit, commit } = await subscribe(t, "stripe_tax");
  t.after(() => w.t.drop());
  assert.deepEqual([original.stripeCustomerId, original.stripePaymentMethodId], [IDS.customer, null]);
  const toronto = { shipping: { country: "CA", state: "ON", postalCode: "M5V 1A1" } };
  w.stripe.customerAddresses.set(IDS.customer, toronto);
  const d = await open();
  assert.deepEqual((await edit(d, { deliveryMethod })).userErrors, []);
  const refused = await commit(d);
  assert.equal(refused.contract, null);
  assert.match(refused.userErrors[0].message, /Stripe Tax.*postal code/);
  assert.deepEqual([refused.userErrors[0].field, refused.userErrors[0].code], [["draftId"], "INVALID"], "subscriptionDraftCommit takes only draftId");
  assert.deepEqual(await row(), original);
  assert.deepEqual(w.stripe.customerAddresses.get(IDS.customer), toronto);
  w.stripe.customerAddresses.set(IDS.customer, { shipping: { country: "CA", state: "BC", postalCode: address.zip } });
  assert.deepEqual((await commit(d)).userErrors, []);
  assert.equal((await row()).deliveryMethod?.address.zip, address.zip);
});

const toronto = { ...address, address1: "2 King St W", city: "Toronto", provinceCode: "ON", zip: "M5V 2B2" };
const deliverySelection = `deliveryMethod {
  __typename
  ... on SubscriptionDeliveryMethodLocalDelivery {
    address { address1 city country countryCodeV2 zip formatted formattedArea createdAt coordinatesValidated }
    localDeliveryOption { title presentmentTitle }
  }
  ... on SubscriptionDeliveryMethodPickup { pickupOption { title presentmentTitle } }
  ... on SubscriptionDeliveryMethodShipping { shippingOption { title } }
}`;

test("a local delivery contract moves within its zone and keeps local delivery; a move outside it is refused, and a renewal after the zone shrank is held", async (t) => {
  const s = await subscribe(t);
  const { w, db, orgId, original, row } = s;
  t.after(() => w.t.drop());
  const downtown = randomUUIDv7();
  await w.t.pool.query("insert into base.cm__locations (org_id, id, name, is_default, fulfillment_priority) values ($1, $2, 'Downtown', false, 100)", [orgId, downtown]);
  await w.t.pool.query("insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand) values ($1, $2, $3, 50)", [orgId, w.shop.B.id, downtown]);
  await w.t.pool.query("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, reason) values ($1, gen_random_uuid(), $2, $3, 50, 'seed')", [orgId, w.shop.B.id, downtown]);
  assert.equal((await w.admin(`/locations/${downtown}/local-delivery`, { enabled: true }, "PUT")).status, 200);
  const zone = await w.admin(`/locations/${downtown}/local-delivery/zones`, { name: "Downtown", kind: "postcodes", country: "CA", postcodes: ["M5V*"], priceMinor: 500 });
  assert.equal(zone.status, 201);
  const zoneId = ((await zone.json()) as { zone: { id: string } }).zone.id;
  const method = { title: "Downtown", amountMinor: "500", kind: "local_delivery", rateId: `local:${zoneId}` };
  await db.update(orders).set({ shippingMethod: method }).where(eq(orders.id, original.originOrderId!));

  const outside = await move(s, address);
  assert.equal(outside.contract, null);
  assert.deepEqual(outside.userErrors, [{ field: ["draftId"], code: "INVALID", message: "This subscription is delivered locally, and CA-BC V6B 1A1 is outside the local delivery zone it was priced for" }]);
  assert.deepEqual(await row(), original);

  assert.deepEqual((await move(s, toronto)).userErrors, []);
  assert.equal((await row()).deliveryMethod?.address.zip, toronto.zip);
  const document = `query($id: ID!) { subscriptionContract(id: $id) { ${deliverySelection} } }`;
  const { deliveryMethod: local } = (await s.gql(document, { id: s.id })).subscriptionContract;
  assert.equal(local.__typename, "SubscriptionDeliveryMethodLocalDelivery");
  assert.deepEqual(local.localDeliveryOption, { title: "Downtown", presentmentTitle: "Downtown" });
  assert.deepEqual([local.address.address1, local.address.zip], [toronto.address1, toronto.zip]);
  assert.deepEqual([local.address.formattedArea, local.address.createdAt, local.address.coordinatesValidated], ["Toronto, ON, Canada", null, false]);
  const owner = await createKey(db, { orgId, kind: "person", role: "owner", display: "Owner" });
  const agent = await createKey(db, { orgId, kind: "agent", display: "Limited", onBehalfOf: owner.id });
  const restricted = await s.gql(document, { id: s.id }, { "x-shopify-access-token": agent.key });
  assert.deepEqual(restricted.subscriptionContract.deliveryMethod, {
    __typename: "SubscriptionDeliveryMethodLocalDelivery",
    localDeliveryOption: { title: null, presentmentTitle: null },
    address: {
      address1: null, city: null, country: null, countryCodeV2: null, zip: null, formatted: [],
      formattedArea: null, createdAt: null, coordinatesValidated: false,
    },
  });
  const inZone = await s.renew();
  assert.deepEqual([inZone.holdReason, inZone.shippingAddress?.zip, inZone.shippingMethod], [null, toronto.zip, { ...method, amountMinor: "500" }]);

  await db.update(localDeliveryZones).set({ postcodes: ["M5A*"] }).where(eq(localDeliveryZones.id, zoneId));
  const shrunk = await s.renew();
  assert.match(shrunk.holdReason ?? "", /outside the local delivery zone/);
  assert.match(shrunk.attentionReason ?? "", /outside the local delivery zone/);
});

test("a pickup contract has no shipping address for a draft to move", async (t) => {
  const s = await subscribe(t);
  t.after(() => s.w.t.drop());
  await s.db.update(orders).set({ shippingMethod: { title: "Pickup", amountMinor: "0", kind: "pickup", rateId: "pickup_main" } }).where(eq(orders.id, s.original.originOrderId!));
  const expected = { __typename: "SubscriptionDeliveryMethodPickup", pickupOption: { title: "Pickup", presentmentTitle: "Pickup" } };
  const document = `query($id: ID!) { subscriptionContract(id: $id) { ${deliverySelection} } }`;
  assert.deepEqual((await s.gql(document, { id: s.id })).subscriptionContract.deliveryMethod, expected);
  await s.db.update(orders).set({ shippingAddress: null }).where(eq(orders.id, s.original.originOrderId!));
  const draft = await s.gql(`query($id: ID!) { subscriptionDraft(id: $id) {
    ${deliverySelection} lines(first: 1) { nodes { pricingPolicy { basePrice { amount } cycleDiscounts { afterCycle } } } }
  } }`, { id: await s.open() });
  assert.deepEqual(draft.subscriptionDraft.deliveryMethod, expected);
  assert.deepEqual(draft.subscriptionDraft.lines.nodes, [{ pricingPolicy: { basePrice: { amount: "9.0" }, cycleDiscounts: [] } }]);
  const result = await move(s, toronto);
  assert.deepEqual(result.userErrors, [{ field: ["draftId"], code: "INVALID", message: "This subscription is picked up in store: it has no shipping address to change" }]);
  assert.deepEqual(await s.row(), s.original);
});

test("a contract cannot inherit a destination from an order no longer belonging to its customer", async (t) => {
  const s = await subscribe(t);
  t.after(() => s.w.t.drop());
  await s.db.update(orders).set({ customerId: null }).where(eq(orders.id, s.original.originOrderId!));
  const result = await s.gql(`query($id: ID!) { subscriptionContract(id: $id) { ${deliverySelection} } }`, { id: s.id });
  assert.equal(result.subscriptionContract.deliveryMethod, null);
});

test("a move stays inside the priced shipping zone and the contract's market; a renewal after the shop's zones or markets change is held", async (t) => {
  const s = await subscribe(t);
  const { w, db, orgId, original, row } = s;
  t.after(() => w.t.drop());
  const seattle = { ...address, address1: "1 Pike St", city: "Seattle", provinceCode: "WA", countryCode: "US", zip: "98101" };
  const abroad = await move(s, seattle);
  assert.deepEqual(abroad.userErrors, [{ field: ["draftId"], code: "INVALID", message: "The shipping address is in US, outside the zone this subscription's shipping was priced for" }]);
  assert.deepEqual(await row(), original);

  // A market for Canada that bills in another currency: no Canadian address can take a CAD contract into it.
  const market = randomUUIDv7();
  await db.insert(markets).values({ orgId, id: market, legacyId: 900n, handle: "canada-usd", name: "Canada USD", currency: "USD" });
  await db.insert(marketCountries).values({ orgId, country: "CA", marketId: market });
  const priced = await move(s, address);
  assert.deepEqual(priced.userErrors, [{ field: ["draftId"], code: "INVALID", message: "The shipping address is in CA, which another market serves: this subscription bills in CAD at its own market's prices" }]);
  await db.delete(markets).where(eq(markets.id, market));

  assert.deepEqual((await move(s, address)).userErrors, [], "a domestic move inside the zone and market");
  assert.equal((await s.renew()).holdReason, null);

  await db.insert(markets).values({ orgId, id: market, legacyId: 900n, handle: "canada-usd", name: "Canada USD", currency: "USD" });
  await db.insert(marketCountries).values({ orgId, country: "CA", marketId: market });
  assert.match((await s.renew()).holdReason ?? "", /which another market serves/);
  await db.delete(markets).where(eq(markets.id, market));

  await db.update(shippingZones).set({ countries: ["US"] }).where(eq(shippingZones.orgId, orgId));
  const uncovered = await s.renew();
  assert.match(uncovered.holdReason ?? "", /The shop does not ship to CA-BC: none of its shipping zones covers it/);
});

test("a tax-exempt customer's checkout contract moves under Stripe Tax without a Stripe location check", async (t) => {
  const s = await subscribe(t, "stripe_tax");
  t.after(() => s.w.t.drop());
  s.w.stripe.customerAddresses.set(IDS.customer, { shipping: { country: "CA", state: "ON", postalCode: "M5V 1A1" } });
  await s.db.update(customers).set({ taxExempt: true }).where(eq(customers.id, s.original.customerId));
  assert.deepEqual((await move(s, address)).userErrors, []);
  assert.equal((await s.row()).deliveryMethod?.address.zip, address.zip);
});

test("a cancelling draft cannot also move the contract, and a pure cancel is not held to Stripe Tax's address check", async (t) => {
  const s = await subscribe(t, "stripe_tax");
  t.after(() => s.w.t.drop());
  s.w.stripe.customerAddresses.set(IDS.customer, { shipping: { country: "CA", state: "ON", postalCode: "M5V 1A1" } });
  const both = await move(s, address, { status: "CANCELLED" });
  assert.deepEqual(both.userErrors, [{ field: ["draftId"], code: "INVALID", message: "A draft that cancels the contract cannot also change its delivery address" }]);
  assert.deepEqual(await s.row(), s.original);
  const d = await s.open();
  assert.deepEqual((await s.edit(d, { status: "CANCELLED" })).userErrors, []);
  assert.deepEqual((await s.commit(d)).userErrors, []);
  const cancelled = await s.row();
  assert.deepEqual([cancelled.status, cancelled.deliveryMethod], ["cancelled", null]);
});

test("a contract created through the Admin API renews to its merchant-supplied address outside active shipping zones", async (t) => {
  // The earlier checkout supplies the customer and Stripe identity for the saved card.
  const { w, db, orgId, original, weekly, gql, commit } = await subscribe(t);
  t.after(() => w.t.drop());
  await db.update(shippingZones).set({ countries: ["US"] }).where(eq(shippingZones.orgId, orgId));
  const [customer] = await db.select().from(customers).where(eq(customers.id, original.customerId));
  const pm = { id: "pm_card_ada", object: "payment_method", type: "card", created: 1_900_000_000, customer: IDS.customer,
    billing_details: { name: "Ada Lovelace" }, card: { brand: "visa", last4: "4242", exp_month: 8, exp_year: 2031 } };
  assert.equal((await deliver(w.app, orgId, stripeEvent("payment_method.attached", pm))).status, 200);
  const [card] = await db.select().from(customerPaymentMethods).where(eq(customerPaymentMethods.stripePaymentMethodId, pm.id));
  const policy = { interval: "WEEK", intervalCount: 1 };
  const next = Math.floor(Date.now() / 1000) + 10 * 86400;
  const input = {
    customerId: `gid://shopify/Customer/${customer.legacyId}`, nextBillingDate: new Date(next * 1000).toISOString(), currencyCode: "CAD",
    contract: { paymentMethodId: `gid://shopify/CustomerPaymentMethod/${card.id}`, billingPolicy: policy, deliveryPolicy: policy,
      deliveryPrice: "5.00", deliveryMethod: { shipping: { address, shippingOption: { title: "Courier" } } } },
  };
  const { subscriptionContractCreate: created } = await gql(`mutation($input: SubscriptionContractCreateInput!) {
    subscriptionContractCreate(input: $input) { draft { id } ${errors} }
  }`, { input });
  assert.deepEqual(created.userErrors, []);
  const d = created.draft.id;
  const { subscriptionDraftLineAdd: added } = await gql(`mutation($d: ID!, $input: SubscriptionLineInput!) {
    subscriptionDraftLineAdd(draftId: $d, input: $input) { ${errors} }
  }`, { d, input: { productVariantId: w.shop.B.gid, quantity: 1, currentPrice: "9.00", sellingPlanId: `gid://shopify/SellingPlan/${weekly.legacyId}` } });
  assert.deepEqual(added.userErrors, []);
  assert.deepEqual((await commit(d)).userErrors, []);

  const subscription = w.stripe.createdSubscriptions.at(-1)!.id;
  const [contract] = await db.select().from(subscriptionContracts).where(eq(subscriptionContracts.stripeSubscriptionId, subscription));
  assert.equal(contract.originOrderId, null);
  const invoice = invoiceObject(w, null, { subscription, total: 1400, periodEnd: next + 7 * 86400 });
  assert.equal((await deliver(w.app, orgId, stripeEvent("invoice.paid", invoice))).status, 200);
  const [renewal] = await db.select().from(orders).where(eq(orders.stripeInvoiceId, invoice.id));
  assert.equal(renewal.subscriptionContractId, contract.id);
  assert.equal(renewal.shippingAddress?.zip, address.zip);
  assert.equal(renewal.holdReason, null);
  assert.equal(renewal.attentionReason, null);
});

test("a CAD checkout in the Canadian market moves from ON to BC but cannot move to the US even within its shipping zone", async (t) => {
  const s = await subscribe(t, "none", true);
  t.after(() => s.w.t.drop());
  const [ca] = await s.db.select().from(marketCountries).where(eq(marketCountries.country, "CA"));
  assert.equal(s.checkout.marketId, ca.marketId);
  assert.equal(s.checkout.shopCurrency, "USD");
  assert.equal(s.original.currency, "CAD");
  const [origin] = await s.db.select().from(orders).where(eq(orders.id, s.original.originOrderId!));
  assert.equal(origin.shippingAddress?.provinceCode, "ON");
  assert.deepEqual((await move(s, address)).userErrors, []);
  const renewal = await s.renew();
  assert.equal(renewal.shippingAddress?.provinceCode, "BC");
  assert.equal(renewal.currency, "CAD");
  assert.equal(renewal.holdReason, null);
  const abroad = await move(s, { ...address, city: "Seattle", provinceCode: "WA", countryCode: "US", zip: "98101" });
  assert.deepEqual(abroad.userErrors.map((e: Json) => e.field), [["draftId"]]);
  // Checkout restricts its offer to CA. Removing CA from the market isolates the market check from that offer.
  await s.db.delete(marketCountries).where(eq(marketCountries.marketId, ca.marketId));
  const removed = await move(s, toronto);
  assert.match(removed.userErrors[0].message, /No active market serves the shipping address in CA/);
});

test("an active zone without active rates cannot cover a draft address", async (t) => {
  const s = await subscribe(t);
  t.after(() => s.w.t.drop());
  await s.db.update(shippingRates).set({ active: false }).where(eq(shippingRates.orgId, s.orgId));
  const result = await move(s, address);
  assert.deepEqual(result.userErrors, [{ field: ["draftId"], code: "INVALID", message: "The shop does not ship to CA-BC: none of its shipping zones covers it" }]);
  await s.db.update(shippingZones).set({ active: false }).where(eq(shippingZones.orgId, s.orgId));
  assert.deepEqual((await move(s, address)).userErrors, []);
});
