// ADMINFIX1: an order keeps its addresses in one shape, Shopify's MailingAddress, whichever way the order came in (checkout, draft order, import),
// and every reader of an order shows the address from it. Real routes against a real Postgres; the checkout order is the one Stripe's signed event makes.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { adminGraphqlRoutes } from "../admin-graphql/routes.ts";
import { createKey } from "../governance/keys.ts";
import { ADDRESS_KEYS } from "./address.ts";
import { LOSSY, NORMAL_FLAT, lostLeaves } from "./address-shapes.ts";
import { runtimeFor } from "../governance/runtime.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import { orderWorld } from "./test-support.ts";
import type { OrderWorld } from "./test-support.ts";

// What test-support's Stripe session carries: a shipping address with a state, a billing address without one, and the buyer's name and phone.
const SHIPPING = {
  name: "Ada Lovelace", firstName: "Ada", lastName: "Lovelace", company: null, address1: "1 Main St", address2: null, city: "Toronto",
  province: null, provinceCode: "ON", zip: "M5V 1A1", country: "Canada", countryCode: "CA", phone: null,
};
const BILLING = { ...SHIPPING, provinceCode: null };
const KEYS = Object.keys(SHIPPING).sort();

describe("an order's addresses are Shopify's MailingAddress, wherever the order came from", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("addrshape"); });
  after(async () => { await w.done(); });

  test("an order paid at checkout stores and returns Shopify's shape, not Stripe's nested one", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const { order: detail } = await w.ok("GET", `/orders/${order.number}`, undefined);
    assert.deepEqual(detail.shippingAddress, SHIPPING);
    assert.deepEqual(detail.billingAddress, BILLING);
    const [stored] = (await w.t.pool.query("select shipping_address as s, billing_address as b from base.cm__orders where id = $1", [order.id])).rows;
    assert.deepEqual(Object.keys(stored.s).sort(), KEYS);
    assert.equal("address" in stored.s || "address" in stored.b, false, "no nested Stripe `address` object is stored");
  });

  test("Admin GraphQL shows that order's street, city, region and country", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const res = await graphql(w, `{ order(id: "gid://shopify/Order/${order.legacyId}") {
      shippingAddress { name address1 city provinceCode countryCodeV2 country zip formatted(withName: true) }
      billingAddress { address1 city zip countryCodeV2 }
    } }`);
    assert.deepEqual(res.data.order.shippingAddress, {
      name: "Ada Lovelace", address1: "1 Main St", city: "Toronto", provinceCode: "ON", countryCodeV2: "CA", country: "Canada", zip: "M5V 1A1",
      formatted: ["Ada Lovelace", "1 Main St", "Toronto ON M5V 1A1", "Canada"],
    });
    assert.deepEqual(res.data.order.billingAddress, { address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", countryCodeV2: "CA" });
  });

  test("a draft order's addresses, given in Shopify's input shape, are kept in the same stored shape, and completing it carries them to the order", async () => {
    const input = { firstName: "Grace", lastName: "Hopper", company: "Navy", address1: "9 Pier Rd", address2: "Unit 2", city: "Halifax", provinceCode: "NS", zip: "B3H 1A1", countryCode: "ca", phone: "+19025550100" };
    const draft = (await w.ok("POST", "/draft-orders", { email: "grace@example.com", lines: [{ variantId: w.shop.B.id, quantity: 1 }], shippingAddress: input, billingAddress: input }, 201)).draftOrder;
    const expected = {
      name: "Grace Hopper", firstName: "Grace", lastName: "Hopper", company: "Navy", address1: "9 Pier Rd", address2: "Unit 2", city: "Halifax", province: null, provinceCode: "NS",
      zip: "B3H 1A1", country: "Canada", countryCode: "CA", phone: "+19025550100",
    };
    assert.deepEqual(draft.shippingAddress, expected);
    const done = await w.ok("POST", `/draft-orders/${draft.id}/complete`, { expectedVersion: draft.version }, 201);
    const number = done.order?.number ?? done.draftOrder.orderNumber;
    const { order } = await w.ok("GET", `/orders/${number}`, undefined);
    assert.deepEqual(order.shippingAddress, expected);
    assert.deepEqual(order.billingAddress, expected);
  });

  test("a draft order refuses what it cannot keep: a flag or a list where text belongs, a name no address has, two values for one field, or no object", async () => {
    const bad = (shippingAddress: unknown) => w.admin("POST", "/draft-orders", { email: "x@example.com", lines: [{ variantId: w.shop.B.id, quantity: 1 }], shippingAddress });
    assert.equal((await bad({ address1: true, countryCode: "CA" })).status, 400);
    assert.equal((await bad({ address1: ["1 Main St"], countryCode: "CA" })).status, 400);
    assert.equal((await bad({ address1: "1 Main St", delivery: { notes: ["gate code 4711"] } })).status, 400);
    assert.equal((await bad({ address1: "1 Main St", deliveryNotes: "leave at the door" })).status, 400, "a value in a field no address has is refused, not dropped");
    assert.equal((await bad({ zip: "M5V 1A1", postcode: "K1A 0B1" })).status, 400, "two values for the one field are refused, not one dropped");
    assert.equal((await bad({ firstName: "Ada", first_name: "Grace" })).status, 400);
    assert.equal((await bad("1 Main St, Toronto")).status, 400);
    const refused = await bad({ address1: "1 Main St", deliveryNotes: "leave at the door" });
    assert.doesNotMatch(JSON.stringify(refused.json), /leave at the door/, "the refusal does not echo the value");
    // Nothing in an address: no address, as before.
    for (const none of [{}, { address1: "", city: "  ", phone: null }]) {
      const made = await w.ok("POST", "/draft-orders", { email: "none@example.com", lines: [{ variantId: w.shop.B.id, quantity: 1 }], shippingAddress: none }, 201);
      assert.equal(made.draftOrder.shippingAddress, null, JSON.stringify(none));
    }
  });

  test("a stored draft is read and written back whole: its read-only keys are ignored and a country code 0519 kept is accepted (read-then-write PATCH)", async () => {
    const made = await w.ok("POST", "/draft-orders", { email: "rt@example.com", lines: [{ variantId: w.shop.B.id, quantity: 1 }], shippingAddress: { address1: "1 Main St", city: "Toronto", countryCode: "CA" } }, 201);
    // What a draft holds after 0519 kept a stored "CAN", and an address output's keys that no write can set.
    const stored = { ...made.draftOrder.shippingAddress, countryCode: "CAN", country: "CAN", id: "gid://shopify/MailingAddress/1", legacyResourceId: "1", isDefault: true, latitude: 43.65, longitude: -79.38, country_name: "Canada" };
    await w.t.pool.query("update base.cm__draft_orders set shipping_address = $1 where id = $2", [JSON.stringify(stored), made.draftOrder.id]);
    const read = (await w.ok("GET", `/draft-orders/${made.draftOrder.id}`, undefined)).draftOrder;
    const patched = await w.ok("PATCH", `/draft-orders/${made.draftOrder.id}`, { expectedVersion: read.version, shippingAddress: read.shippingAddress, billingAddress: read.shippingAddress });
    assert.equal(patched.draftOrder.shippingAddress.countryCode, "CAN");
    assert.equal(patched.draftOrder.shippingAddress.address1, "1 Main St");
    assert.deepEqual(Object.keys(patched.draftOrder.shippingAddress).sort(), [...ADDRESS_KEYS].sort(), "the read-only keys are not stored");
  });

  test("a draft order keeps every value it is given: the shapes a merchant sends, partial ones and foreign names included, with all thirteen keys, and completing it carries them to the order", async () => {
    for (const shape of [...LOSSY, ...NORMAL_FLAT]) {
      const made = await w.ok("POST", "/draft-orders", { email: "keep@example.com", lines: [{ variantId: w.shop.B.id, quantity: 1 }], shippingAddress: shape.input, billingAddress: shape.input }, 201);
      for (const column of ["shippingAddress", "billingAddress"] as const) {
        const got = made.draftOrder[column];
        assert.ok(got, `${shape.id}: ${column} is kept`);
        assert.deepEqual(Object.keys(got).sort(), [...ADDRESS_KEYS].sort(), `${shape.id}: all thirteen keys`);
        assert.deepEqual(lostLeaves(shape.input, got), [], `${shape.id}: ${column} lost a value`);
      }
      const done = await w.ok("POST", `/draft-orders/${made.draftOrder.id}/complete`, { expectedVersion: made.draftOrder.version }, 201);
      const { order } = await w.ok("GET", `/orders/${done.order?.number ?? done.draftOrder.orderNumber}`, undefined);
      assert.deepEqual(order.shippingAddress, made.draftOrder.shippingAddress, `${shape.id}: the order has the draft's address`);
    }
  });

  test("a draft with only a zip, a province code and a phone shows all three on the order in REST and in Admin GraphQL", async () => {
    const made = await w.ok("POST", "/draft-orders", { email: "partial@example.com", lines: [{ variantId: w.shop.B.id, quantity: 1 }], shippingAddress: LOSSY[0].input }, 201);
    const done = await w.ok("POST", `/draft-orders/${made.draftOrder.id}/complete`, { expectedVersion: made.draftOrder.version }, 201);
    const number = done.order?.number ?? done.draftOrder.orderNumber;
    const { order } = await w.ok("GET", `/orders/${number}`, undefined);
    assert.equal(order.shippingAddress.zip, "M5V 1A1");
    assert.equal(order.shippingAddress.provinceCode, "ON");
    assert.equal(order.shippingAddress.phone, "+14165550100");
    const res = await graphql(w, `{ order(id: "gid://shopify/Order/${order.legacyId}") { shippingAddress { zip provinceCode phone formatted } } }`);
    assert.deepEqual(res.data.order.shippingAddress, { zip: "M5V 1A1", provinceCode: "ON", phone: "+14165550100", formatted: ["ON M5V 1A1"] });
  });

  test("a draft with a country name and no code keeps the country, province and zip, and a number is kept as text", async () => {
    const made = await w.ok("POST", "/draft-orders", { email: "name@example.com", lines: [{ variantId: w.shop.B.id, quantity: 1 }], shippingAddress: LOSSY[1].input, billingAddress: LOSSY[2].input }, 201);
    assert.deepEqual(made.draftOrder.shippingAddress, { name: null, firstName: null, lastName: null, company: null, address1: null, address2: null, city: null, province: "Ontario", provinceCode: null, zip: "M5V 1A1", country: "Canada", countryCode: null, phone: null });
    assert.equal(made.draftOrder.billingAddress.zip, "12345");
    assert.equal(made.draftOrder.billingAddress.phone, "4165550100");
    assert.equal(made.draftOrder.billingAddress.country, "Canada");
    // The same draft, completed: REST and Admin GraphQL show what the draft held.
    const done = await w.ok("POST", `/draft-orders/${made.draftOrder.id}/complete`, { expectedVersion: made.draftOrder.version }, 201);
    const { order } = await w.ok("GET", `/orders/${done.order?.number ?? done.draftOrder.orderNumber}`, undefined);
    assert.deepEqual([order.shippingAddress.country, order.shippingAddress.province, order.shippingAddress.zip], ["Canada", "Ontario", "M5V 1A1"]);
    const res = await graphql(w, `{ order(id: "gid://shopify/Order/${order.legacyId}") { shippingAddress { country countryCodeV2 province provinceCode zip formatted } billingAddress { zip phone } } }`);
    assert.deepEqual(res.data.order.shippingAddress, { country: "Canada", countryCodeV2: null, province: "Ontario", provinceCode: null, zip: "M5V 1A1", formatted: ["Ontario M5V 1A1", "Canada"] });
    assert.deepEqual(res.data.order.billingAddress, { zip: "12345", phone: "4165550100" });
  });

  test("postcode, region and address3 are read as zip, province and a second line of address2", async () => {
    const made = await w.ok("POST", "/draft-orders", { email: "foreign@example.com", lines: [{ variantId: w.shop.B.id, quantity: 1 }], shippingAddress: LOSSY[3].input }, 201);
    const a = made.draftOrder.shippingAddress;
    assert.equal(a.zip, "M5V 1A1");
    assert.equal(a.province, "Ontario");
    assert.equal(a.address2, "Apt 2, Floor 3");
  });

  test("an imported order's address gets the same shape, with its name and country", async () => {
    const address = { firstName: "Ada", lastName: "Lovelace", address1: "12 Analytical Row", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 2T6", phone: "+15550001111" };
    const made = await w.ok("POST", "/orders/import", {
      sourceIdentifier: "addr shape 1", name: "#9921", email: "imp@example.com", currency: "CAD", processedAt: "2026-11-01T00:00:00Z", financialStatus: "PAID",
      totalMinor: 1000, shippingAddress: address, lineItems: [{ title: "old shop item", quantity: 1, priceMinor: 1000 }],
    }, 201);
    const { order } = await w.ok("GET", `/orders/${made.order?.number ?? 9921}`, undefined);
    assert.deepEqual(order.shippingAddress, {
      name: "Ada Lovelace", firstName: "Ada", lastName: "Lovelace", company: null, address1: "12 Analytical Row", address2: null, city: "Toronto", province: null, provinceCode: "ON",
      zip: "M5V 2T6", country: "Canada", countryCode: "CA", phone: "+15550001111",
    });
  });
});

/** A query to the Admin GraphQL endpoint, as an owner's key. */
async function graphql(w: OrderWorld, query: string): Promise<{ data: any; errors?: unknown }> {
  const owner = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Olive" });
  const app = adminGraphqlRoutes(w.db, { runtime: runtimeFor(w.db, standaloneGovernance(w.db), {}) });
  const res = await app.request("/admin/api/2026-10/graphql.json", {
    method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": owner.key }, body: JSON.stringify({ query }),
  });
  return await res.json() as { data: any; errors?: unknown };
}
