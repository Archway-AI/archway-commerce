import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { FakeStripe } from "../checkout/test-support.ts";
import { govRequests, orders, outbox, shippingRates, shippingZones, shopSettingsRows, subscriptionContracts } from "../db/schema.ts";
import { withTx } from "../db/client.ts";
import { governanceFromEnv, runtimeFor } from "../governance/runtime.ts";
import { setLogSink } from "../ops/log.ts";
import { billMitCycle, claimMitCycle } from "../subscriptions/mit-scheduler.ts";
import { selectDelivery } from "../subscriptions/customer-delivery.ts";
import { fixture } from "../subscriptions/p2c-support.ts";
import { customerApp, newClient, query, signIn } from "./test-support.ts";

const address = { firstName: "June", lastName: "Buyer", address1: "10 Main St", city: "Kingston", zip: "K7L 1A1", zoneCode: "ON", countryCode: "CA" };

async function setup(t: TestContext) {
  t.after(setLogSink(() => {}));
  const f = await fixture(t);
  const { admin, orgId, contract } = f;
  t.mock.timers.enable({ apis: ["Date"], now: f.signup.getTime() + 60_000 });
  const app = customerApp(admin, new FakeStripe());
  app.clock.now = Date.now();
  app.deps.runtime = runtimeFor(admin, governanceFromEnv({}, admin), {});
  const client = await newClient(admin, orgId);
  const me = (await signIn(app, client, "mit@example.com")).tokens.access_token;
  const other = (await signIn(app, client, "other@example.com")).tokens.access_token;
  const zoneId = randomUUID();
  const rateId = randomUUID();
  await admin.insert(shippingZones).values({ orgId, id: zoneId, name: "Ontario", countries: ["CA"], regions: ["CA-ON"] });
  await admin.insert(shippingRates).values([
    { orgId, id: randomUUID(), zoneId, name: "Express", kind: "flat", amountMinor: 1000n },
    { orgId, id: rateId, zoneId, name: "Postal", kind: "flat", amountMinor: 700n },
  ]);
  const id = `gid://shopify/SubscriptionContract/${contract.legacyId}`;
  const run = async (doc: string, args: Record<string, unknown>, token: string) => {
    const result = await query(app, token, doc, { id, ...args });
    assert.equal(result.status, 200);
    assert.deepEqual(result.json.errors, undefined);
    return result.json.data.result;
  };
  const fetch = (where: Partial<typeof address> | null = address, token = me) => run(`mutation($id: ID!, $address: CustomerAddressInput) {
    result: subscriptionContractFetchDeliveryOptions(subscriptionContractId:$id, address:$address) {
      deliveryOptionsResult {
        ... on SubscriptionDeliveryOptionsResultSuccess { token deliveryOptions {
          ... on SubscriptionShippingOption { __typename code title presentmentTitle phoneRequired description price { amount currencyCode } }
        } }
        ... on SubscriptionDeliveryOptionsResultFailure { message }
      }
      userErrors { code field message }
    }
  }`, { address: where }, token);
  const select = (quote: string, method: object = { shipping: { shippingAddress: address } }, token = me) => run(`mutation($id: ID!, $quote: String!, $method: SubscriptionDeliveryMethodInput!) {
    result: subscriptionContractSelectDeliveryMethod(subscriptionContractId:$id, subscriptionDeliveryOptionsResultToken:$quote, deliveryMethodInput:$method) {
      contract { id revisionId deliveryPrice { amount currencyCode } deliveryMethod {
        ... on SubscriptionDeliveryMethodShipping { shippingOption { title } address { address1 city provinceCode countryCode } }
      } }
      userErrors { code field message }
    }
  }`, { quote, method }, token);
  const read = async () => (await admin.select().from(subscriptionContracts).where(eq(subscriptionContracts.id, contract.id)))[0];
  return { ...f, fetch, select, other, rateId, zoneId, read };
}

test("a signed-in buyer selects shipping once and the next renewal uses the new destination and rate", async t => {
  const f = await setup(t);
  const offered = await f.fetch();
  assert.deepEqual(offered.userErrors, []);
  const { token, deliveryOptions } = offered.deliveryOptionsResult;
  assert.deepEqual(deliveryOptions, [{
    __typename: "SubscriptionShippingOption", code: f.rateId, title: "Postal", presentmentTitle: "Postal", description: null,
    phoneRequired: false, price: { amount: "7.0", currencyCode: "CAD" },
  }]);
  assert.equal((await f.read()).version, f.contract.version);
  const updates = async () => (await f.admin.select().from(outbox).where(eq(outbox.topic, "subscription_contracts/update"))).length;
  const before = await updates();
  const oldQuote = (await f.fetch(null)).deliveryOptionsResult.token;
  const changed = await f.select(token);
  assert.deepEqual(changed.userErrors, []);
  assert.equal(changed.contract.deliveryPrice.amount, "7.0");
  assert.equal(changed.contract.deliveryMethod.shippingOption.title, "Postal");
  assert.equal(changed.contract.deliveryMethod.address.city, "Kingston");
  assert.deepEqual(await f.select(token), changed);
  assert.equal(await updates(), before + 1);
  const persisted = await f.read();
  assert.equal(persisted.deliveryPriceMinor, 700n);
  assert.equal(persisted.billingRevision, f.contract.billingRevision + 1);
  assert.equal(persisted.version, f.contract.version + 1);
  const requests = await f.admin.select().from(govRequests).where(eq(govRequests.action, "cm.subscription.select_delivery"));
  assert.deepEqual(requests.map(r => r.status), ["executed"]);
  assert.ok(requests[0].subjectCustomerIds?.includes(f.customerId));
  assert.equal((await f.select(oldQuote, { shipping: {} })).userErrors[0].code, "INVALID");
  assert.equal(await updates(), before + 1);
  await billMitCycle(f.db, f.orgId, f.contract.id, f.gateway, f.now);
  assert.equal(f.requests.length, 1);
  const [order] = await f.admin.select().from(orders).where(eq(orders.orgId, f.orgId));
  assert.equal(order.shippingMinor, 700n);
  assert.equal(order.totalMinor, 2700n);
  assert.equal(order.shippingAddress?.address1, address.address1);
  assert.equal((order.shippingMethod as { title: string }).title, "Postal");
});

test("other customers, changed rates, unsupported methods and expired offers cannot alter renewal terms", async t => {
  const f = await setup(t);
  assert.equal((await f.fetch(address, f.other)).userErrors[0].code, "SUBSCRIPTION_CONTRACT_DOES_NOT_EXIST");
  assert.equal((await f.fetch({ ...address, zoneCode: "BC" })).deliveryOptionsResult.token, undefined);
  assert.equal((await f.fetch({ ...address, address1: "" })).userErrors[0].code, "INVALID");
  const { token } = (await f.fetch()).deliveryOptionsResult;
  const wrongId = `customer:${randomUUID()}`;
  const params = { customerId: f.customerId, contractId: f.contract.id };
  for (const actor of [
    { kind: "person", role: "owner", id: randomUUID(), display: "Person", orgId: f.orgId },
    { kind: "agent", role: "agent", id: wrongId, onBehalfOf: wrongId, display: "Other", orgId: f.orgId },
  ] as const) {
    await assert.rejects(withTx(f.admin, tx => selectDelivery(tx, f.orgId, params, randomUUID(), actor), { orgId: f.orgId }), /Customer identity required/);
  }
  assert.equal((await f.select(token, undefined, f.other)).userErrors[0].code, "SUBSCRIPTION_CONTRACT_DOES_NOT_EXIST");
  for (const method of [{}, { pickup: { locationId: "1" } }, { shipping: {}, pickup: { locationId: "1" } },
    { shipping: { shippingAddress: { ...address, city: "Toronto" } } }]) {
    assert.equal((await f.select(token, method)).userErrors[0].code, "INVALID");
  }
  assert.equal((await f.select(token + "bad")).userErrors[0].code, "INVALID");
  await f.admin.update(shippingRates).set({ amountMinor: 900n }).where(eq(shippingRates.id, f.rateId));
  for (let attempt = 0; attempt < 2; attempt++) {
    const [error] = (await f.select(token)).userErrors;
    assert.equal(error.code, "INVALID");
    assert.match(error.message, /fetch them again/i);
  }
  const current = (await f.fetch(null)).deliveryOptionsResult.token;
  t.mock.timers.tick(16 * 60_000);
  assert.equal((await f.select(current, { shipping: {} })).userErrors[0].code, "INVALID");
  assert.deepEqual(await f.read(), f.contract);
  assert.equal(f.requests.length, 0);
});

test("a ready renewal is repriced after the buyer chooses another shipping rate", async t => {
  const f = await setup(t);
  const first = await claimMitCycle(f.db, f.orgId, f.contract.id, f.now);
  assert.ok(first);
  const { token } = (await f.fetch(null)).deliveryOptionsResult;
  const changed = await f.select(token, { shipping: {} });
  assert.deepEqual(changed.userErrors, []);
  await billMitCycle(f.db, f.orgId, f.contract.id, f.gateway, f.now);
  assert.equal(f.requests.length, 1);
  const [order] = await f.admin.select().from(orders).where(eq(orders.orgId, f.orgId));
  assert.equal(order.shippingMinor, 700n);
  assert.equal(order.shippingAddress?.city, "Toronto");
});


test("an in-flight recurring payment freezes delivery before the provider returns", async t => {
  const f = await setup(t);
  const { token } = (await f.fetch()).deliveryOptionsResult;
  const send = f.gateway.chargeMit;
  let refused = false;
  f.gateway.chargeMit = async (...args) => {
    const result = await f.select(token);
    refused = result.contract === null && result.userErrors[0]?.code === "INVALID";
    return send(...args);
  };
  await billMitCycle(f.db, f.orgId, f.contract.id, f.gateway, f.now);
  assert.ok(refused);
  assert.equal(f.requests.length, 1);
  const [order] = await f.admin.select().from(orders).where(eq(orders.orgId, f.orgId));
  assert.equal(order.shippingMinor, 500n);
  assert.equal(order.shippingAddress?.city, "Toronto");
  assert.equal((await f.read()).deliveryPriceMinor, 500n);
});

for (const fallback of ["no zones", "rest of world"]) {
  test(`subscription shipping with ${fallback} applies checkout country restrictions at quote and selection`, async t => {
    const f = await setup(t);
    const { admin, orgId, zoneId } = f;
    const shippingCountries = (value: string) => {
      const settings = { "checkout.shippingCountries": value };
      return admin.insert(shopSettingsRows).values({ orgId, settings }).onConflictDoUpdate({ target: shopSettingsRows.orgId, set: { settings } });
    };
    const ny = { ...address, city: "New York", zip: "10001", countryCode: "US", zoneCode: "NY" };
    await admin.update(shippingZones).set({ active: fallback !== "no zones", countries: ["*"], regions: [] }).where(eq(shippingZones.id, zoneId));
    const updates = async () => (await admin.select().from(outbox).where(eq(outbox.topic, "subscription_contracts/update"))).length;
    const count = await updates();

    // Without an explicit list the Canadian shop ships only to its own country.
    assert.ok((await f.fetch()).deliveryOptionsResult.token);
    assert.ok((await f.fetch(ny)).deliveryOptionsResult.message);
    await shippingCountries("ca, us");
    const { token } = (await f.fetch(ny)).deliveryOptionsResult;
    assert.ok(token);
    await shippingCountries("CA");
    assert.ok((await f.fetch(ny)).deliveryOptionsResult.message);
    const denied = await f.select(token, { shipping: { shippingAddress: ny } });
    assert.equal(denied.contract, null);
    assert.equal(denied.userErrors[0].code, "INVALID");
    assert.deepEqual(await f.read(), f.contract);
    assert.equal(await updates(), count);
    assert.equal(f.requests.length, 0);

    // As at checkout, a named zone takes priority over the fallback country setting.
    await admin.update(shippingZones).set({ active: true, countries: ["US"] }).where(eq(shippingZones.id, zoneId));
    const explicit = (await f.fetch(ny)).deliveryOptionsResult;
    assert.ok(explicit.token);
    const changed = await f.select(explicit.token, { shipping: { shippingAddress: ny } });
    assert.deepEqual(changed.userErrors, []);
    assert.equal(changed.contract.deliveryMethod.address.countryCode, "US");
  });
}
