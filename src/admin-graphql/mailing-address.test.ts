import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { customerAddresses, customers } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";
import { adminGid } from "./gids.ts";

const fields = `id createdAt coordinatesValidated country countryCodeV2 formattedArea formatted
  personal: formatted(withName: true, withCompany: false)`;
const lookup = `query($id: ID!) {
  node(id: $id) { ... on MailingAddress { ${fields} } }
  nodes(ids: [$id]) { ... on MailingAddress { ${fields} } }
}`;

describe("Admin mailing addresses", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("mailingaddr"); });
  after(async () => { await w.done(); });

  async function post(query: string, id: string, token = ADMIN_TOKEN) {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token },
      body: JSON.stringify({ query, variables: { id } }),
    });
    assert.equal(res.status, 200);
    return await res.json() as Json;
  }

  async function read(query: string, id: string, token = ADMIN_TOKEN) {
    const body = await post(query, id, token);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  }

  async function saved(number: number, erased = false) {
    const orgId = w.shop.orgId;
    const customerId = randomUUID();
    await w.db.insert(customers).values({
      orgId, id: customerId, legacyId: BigInt(number), email: `mailing-${number}@example.com`, redactedAt: erased ? new Date() : null,
    });
    await w.db.insert(customerAddresses).values({
      orgId, customerId, id: randomUUID(), legacyId: BigInt(number), isDefault: true,
      firstName: "Pat", lastName: "Lee", company: "Example Co", address1: "9 Pier Rd", city: "Halifax",
      zoneCode: "NS", zip: "B3H 1A1", countryCode: "CA", createdAt: new Date("2026-10-14T04:11:12Z"),
    });
    return { id: adminGid("MailingAddress", number), customer: adminGid("Customer", number) };
  }

  test("saved customer addresses use their own creation time and consistent area and name options on each read", async () => {
    const { id, customer } = await saved(8021);
    const expected = {
      id, createdAt: "2026-10-14T04:11:12Z", coordinatesValidated: false, country: "Canada", countryCodeV2: "CA",
      formattedArea: "Halifax, NS, Canada", formatted: ["Example Co", "9 Pier Rd", "Halifax NS B3H 1A1", "Canada"],
      personal: ["Pat Lee", "9 Pier Rd", "Halifax NS B3H 1A1", "Canada"],
    };
    const data = await read(`query($id: ID!) { customer(id: $id) {
      defaultAddress { ${fields} } addressesV2(first: 1) { nodes { ${fields} } }
    } }`, customer);
    assert.deepEqual(data.customer, { defaultAddress: expected, addressesV2: { nodes: [expected] } });
    assert.deepEqual(await read(lookup, id), { node: expected, nodes: [expected] });
  });

  test("order snapshots have no saved address creation time and omit absent area components", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const data = await read(`query($id: ID!) { order(id: $id) {
      shippingAddress { coordinatesValidated createdAt formattedArea } billingAddress { coordinatesValidated createdAt formattedArea }
    } }`, adminGid("Order", order.legacyId));
    assert.deepEqual(data.order, {
      shippingAddress: { coordinatesValidated: false, createdAt: null, formattedArea: "Toronto, ON, Canada" },
      billingAddress: { coordinatesValidated: false, createdAt: null, formattedArea: "Toronto, Canada" },
    });
  });

  test("draft address areas prefer a recorded region name and are null without locality data", async () => {
    const { draftOrder } = await w.ok("POST", "/draft-orders", {
      email: "draft@example.com", lines: [{ variantId: w.shop.B.id, quantity: 1 }],
      shippingAddress: { city: "London", province: "Ontario", provinceCode: "ON", countryCode: "CA" },
      billingAddress: { address1: "9 Pier Rd" },
    }, 201);
    const data = await read(`query($id: ID!) { draftOrder(id: $id) {
      shippingAddress { coordinatesValidated createdAt formattedArea } billingAddress { coordinatesValidated createdAt formattedArea }
    } }`, adminGid("DraftOrder", draftOrder.id));
    assert.deepEqual(data.draftOrder, {
      shippingAddress: { coordinatesValidated: false, createdAt: null, formattedArea: "London, Ontario, Canada" },
      billingAddress: { coordinatesValidated: false, createdAt: null, formattedArea: null },
    });
  });

  test("a legacy country outside the CountryCode enum keeps its display name without breaking the address", async () => {
    const { draftOrder } = await w.ok("POST", "/draft-orders", {
      email: "legacy@example.com", lines: [{ variantId: w.shop.B.id, quantity: 1 }],
      shippingAddress: { name: "Pat B Lee", firstName: "Pat", lastName: "Lee", city: "London", country: "Canada", countryCode: "CAN" },
    }, 201);
    const data = await read(`query($id: ID!) { draftOrder(id: $id) {
      shippingAddress { country countryCodeV2 formattedArea formatted(withName: true) }
    } }`, adminGid("DraftOrder", draftOrder.id));
    assert.deepEqual(data.draftOrder.shippingAddress, {
      country: "Canada", countryCodeV2: null, formattedArea: "London, Canada", formatted: ["Pat B Lee", "London", "Canada"],
    });
  });

  test("direct mailing address nodes respect the shop, customer erasure, personal access and app scopes", async () => {
    const { id } = await saved(8022);
    const orgId = w.shop.orgId;
    const owner = await createKey(w.db, { orgId, kind: "person", role: "owner", display: "Owner" });
    const agent = await createKey(w.db, { orgId, kind: "agent", display: "Limited", onBehalfOf: owner.id });
    const other = await seedShop(w.db);
    const stranger = await createKey(w.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Another shop" });
    const hidden = { node: null, nodes: [null] };
    assert.deepEqual(await read(lookup, id, stranger.key), hidden);
    assert.deepEqual(await read(lookup, id, agent.key), hidden);
    assert.deepEqual(await read(lookup, (await saved(8023, true)).id), hidden);
    const token = (scope: string) => withTx(w.db, async tx => {
      const app = await createApp(tx, orgId, { title: `Address ${scope}`, kind: "custom", scopes: [scope] }, "test");
      return (await installApp(tx, orgId, app.id, [scope], { display: "Owner", keyId: owner.id }, { merge: false })).token!.token;
    });
    const denied = await post(lookup, id, await token("read_products"));
    assert.deepEqual(denied.data, hidden);
    assert.deepEqual(denied.errors.map((e: Json) => e.extensions.code), ["ACCESS_DENIED", "ACCESS_DENIED"]);
    assert.equal((await read(lookup, id, await token("read_customers"))).node.id, id);
  });
});
