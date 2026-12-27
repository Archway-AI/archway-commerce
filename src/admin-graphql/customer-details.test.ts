import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { customerAddresses, customers, govRequests } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

const addressFields = "id firstName lastName address1 address2 city provinceCode countryCodeV2 zip phone";
const customerFields = `id taxExempt taxExemptions defaultAddress { ${addressFields} } addressesV2(first: 10) { nodes { ${addressFields} } }`;
const errors = "userErrors { field message }";
const create = `mutation ($id: ID!, $address: MailingAddressInput!, $makeDefault: Boolean) {
  result: customerAddressCreate(customerId: $id, address: $address, setAsDefault: $makeDefault) { address { ${addressFields} } ${errors} }
}`;
const update = `mutation ($id: ID!, $addressId: ID!, $address: MailingAddressInput!, $makeDefault: Boolean) {
  result: customerAddressUpdate(customerId: $id, addressId: $addressId, address: $address, setAsDefault: $makeDefault) {
    address { ${addressFields} } ${errors}
  }
}`;
const remove = `mutation ($id: ID!, $addressId: ID!) {
  result: customerAddressDelete(customerId: $id, addressId: $addressId) { deletedAddressId ${errors} }
}`;
const read = `query ($id: ID!) { customer(id: $id) { ${customerFields} } }`;
const exemptions = (operation: "Add" | "Remove" | "Replace") => `mutation ($id: ID!, $values: [TaxExemption!]!) {
  result: customer${operation}TaxExemptions(customerId: $id, taxExemptions: $values) { customer { id taxExempt taxExemptions } ${errors} }
}`;
const home = {
  firstName: "Pat", lastName: "Drew", address1: "1 Example Street", address2: "Apt 7", city: "Toronto",
  provinceCode: "ON", countryCode: "CA", zip: "M5V 1A1", phone: "+14165550123",
};

describe("Admin customer address book and regional tax exemptions", () => {
  let w: World;
  let restore: () => void;
  before(async () => {
    restore = setLogSink(() => {});
    w = await world("agqldetail", { adminBucketSize: 10000 });
  });
  after(async () => {
    restore();
    await w.t.drop();
  });

  const seed = async (number: number, erased = false) => {
    await w.t.db.insert(customers).values({
      orgId: w.shop.orgId, id: randomUUID(), legacyId: BigInt(number), email: `test-${number}@example.com`,
      redactedAt: erased ? new Date() : null,
    });
    return `gid://shopify/Customer/${number}`;
  };
  const post = async (query: string, variables: Json, token = ADMIN_TOKEN, key?: string) => {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, ...(key ? { "idempotency-key": key } : {}) },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(response.status, 200);
    return await response.json() as Json;
  };
  const gql = async (query: string, variables: Json, token = ADMIN_TOKEN, key?: string) => {
    const body = await post(query, variables, token, key);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };

  test("writes and rereads addresses, preserves omitted fields, rejects duplicate and default deletion, and safely retries", async () => {
    const id = await seed(811);
    const first = (await gql(create, { id, address: home }, ADMIN_TOKEN, "home-create")).result;
    assert.deepEqual(first.userErrors, []);
    const one = first.address;
    assert.match(one.id, /^gid:\/\/shopify\/MailingAddress\/\d+$/);
    assert.equal(one.countryCodeV2, "CA");
    assert.equal(one.provinceCode, home.provinceCode);
    assert.equal(one.phone, home.phone);
    assert.deepEqual((await gql(create, { id, address: home }, ADMIN_TOKEN, "home-create")).result, first);
    assert.equal((await gql(create, { id, address: home })).result.address, null);
    assert.deepEqual((await gql(read, { id })).customer.defaultAddress, one);
    const other = { ...home, address1: "2 Other Street" };
    const second = (await gql(create, { id, address: other })).result.address;
    const patch = { id, addressId: second.id, address: { city: "London", address2: null }, makeDefault: true };
    const moved = (await gql(update, patch, ADMIN_TOKEN, "address-patch")).result;
    assert.deepEqual(moved, { address: { ...second, city: "London", address2: null }, userErrors: [] });
    assert.deepEqual((await gql(update, patch, ADMIN_TOKEN, "address-patch")).result, moved);
    const blocked = (await gql(remove, { id, addressId: second.id })).result;
    assert.equal(blocked.deletedAddressId, null);
    assert.match(blocked.userErrors[0].message, /default address/i);
    const twoChanges = await gql(`mutation ($id: ID!, $one: ID!, $two: ID!) {
      first: customerUpdateDefaultAddress(customerId: $id, addressId: $one) { customer { defaultAddress { id } } ${errors} }
      second: customerUpdateDefaultAddress(customerId: $id, addressId: $two) { customer { defaultAddress { id } } ${errors} }
    }`, { id, one: one.id, two: second.id });
    assert.equal(twoChanges.first.customer.defaultAddress.id, one.id);
    assert.equal(twoChanges.second.customer.defaultAddress.id, second.id);
    const target = { id, addressId: one.id };
    for (let i = 0; i < 2; i++) {
      assert.deepEqual((await gql(remove, target, ADMIN_TOKEN, "home-delete")).result, { deletedAddressId: one.id, userErrors: [] });
    }
    // The create receipt must never revive the deleted address, even within the same shop.
    assert.equal((await gql(create, { id, address: home }, ADMIN_TOKEN, "home-create")).result.address, null);
    assert.deepEqual((await gql(read, { id })).customer.addressesV2.nodes, [moved.address]);
  });

  test("add, remove and atomic replacement keep taxExempt independent and never replay a stale list", async () => {
    const id = await seed(812);
    const ca = "CA_STATUS_CARD_EXEMPTION";
    const us = "US_TX_RESELLER_EXEMPTION";
    const eu = "EU_REVERSE_CHARGE_EXEMPTION_RULE";
    const add = (await gql(exemptions("Add"), { id, values: [ca, us, ca] })).result;
    assert.deepEqual(add, { customer: { id, taxExempt: false, taxExemptions: [ca, us] }, userErrors: [] });
    const removed = (await gql(exemptions("Remove"), { id, values: [ca] })).result;
    assert.deepEqual(removed.customer.taxExemptions, [us]);
    const patch = { id, values: [eu, ca] };
    const replaced = (await gql(exemptions("Replace"), patch, ADMIN_TOKEN, "replace-exemptions")).result;
    assert.deepEqual(replaced, { customer: { id, taxExempt: false, taxExemptions: [eu, ca] }, userErrors: [] });
    const [receipt] = await w.t.db.select().from(govRequests).where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.idempotencyKey, "replace-exemptions")));
    assert.equal(receipt.action, "cm.customer.update");
    const clear = (await gql(exemptions("Replace"), { id, values: [] })).result;
    assert.deepEqual(clear.customer.taxExemptions, []);
    assert.deepEqual((await gql(exemptions("Replace"), patch, ADMIN_TOKEN, "replace-exemptions")).result.customer.taxExemptions, []);
    assert.equal((await gql(exemptions("Replace"), { id, values: [us] }, ADMIN_TOKEN, "replace-exemptions")).result.customer, null);
    assert.ok((await post(exemptions("Add"), { id, values: ["UNKNOWN"] })).errors);
    assert.deepEqual((await gql(read, { id })).customer.taxExemptions, []);
  });

  test("denies unscoped, cross-customer, erased and foreign targets before governance, including app requests", async () => {
    const orgId = w.shop.orgId;
    const id = await seed(813);
    const another = await seed(814);
    const erased = await seed(815, true);
    const addressId = (await gql(create, { id, address: home })).result.address.id;
    const values = ["CA_STATUS_CARD_EXEMPTION"];
    await gql(exemptions("Add"), { id, values });
    const owner = await createKey(w.t.db, { orgId, kind: "person", role: "owner", display: "Install" });
    const agent = (await createKey(w.t.db, { orgId, kind: "agent", display: "Assistant", onBehalfOf: owner.id })).key;
    const foreign = await seedShop(w.t.db);
    const outsider = (await createKey(w.t.db, { orgId: foreign.orgId, kind: "person", role: "owner", display: "Other shop" })).key;
    const install = (title: string, scopes: string[]) => withTx(w.t.db, async tx => {
      const app = await createApp(tx, orgId, { title, kind: "custom", scopes }, "test");
      const result = await installApp(tx, orgId, app.id, scopes, { display: "Install", keyId: owner.id }, { merge: false });
      return result.token!.token;
    });
    const reader = await install("Reader", ["read_customers"]);
    const writer = await install("Editor", ["write_customers"]);
    const before = await w.t.db.select().from(govRequests);
    const privateRead = (await gql(read, { id }, agent)).customer;
    assert.equal(privateRead.defaultAddress, null);
    assert.deepEqual(privateRead.addressesV2.nodes, []);
    assert.deepEqual(privateRead.taxExemptions, []);
    for (const [document, variables] of [[create, { id, address: home }], [exemptions("Remove"), { id, values }]] as const) {
      assert.equal((await post(document, variables, reader)).errors[0].extensions.code, "ACCESS_DENIED");
      assert.match((await gql(document, variables, agent)).result.userErrors[0].message, /Customer data access/);
      assert.match((await gql(document, variables, outsider)).result.userErrors[0].message, /Customer not found/);
      assert.match((await gql(document, { ...variables, id: erased })).result.userErrors[0].message, /Customer not found/);
    }
    const profile = await gql(`mutation ($id: ID!) {
      customerUpdate(input: { id: $id, taxExemptions: [] }) { customer { id } userErrors { message } }
    }`, { id }, agent);
    assert.equal(profile.customerUpdate.customer, null);
    assert.ok(profile.customerUpdate.userErrors.length);
    const bad = (await gql(update, { id, addressId, address: { provinceCode: "ZZ", phone: "bad" } })).result;
    assert.deepEqual(bad.userErrors.map((e: Json) => e.field[1]).sort(), ["phone", "provinceCode"]);
    assert.equal((await gql(remove, { id: another, addressId })).result.deletedAddressId, null);
    assert.equal((await gql(remove, { id, addressId: id })).result.deletedAddressId, null);
    assert.equal((await w.t.db.select().from(govRequests)).length, before.length);
    const result = (await gql(create, { id: another, address: home }, writer)).result;
    assert.deepEqual(result.userErrors, []);
    assert.equal(result.address.address1, home.address1);
    assert.equal((await gql(read, { id: another }, reader)).customer.defaultAddress.id, result.address.id);
    const [stored] = await w.t.db.select().from(customerAddresses).where(and(eq(customerAddresses.orgId, orgId), eq(customerAddresses.legacyId, BigInt(addressId.split("/").at(-1)!))));
    assert.equal(stored.phone, home.phone);
  });
});
