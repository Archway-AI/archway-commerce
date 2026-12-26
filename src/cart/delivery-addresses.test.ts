import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { fakeDeps, FakeStripe, seedShop, testDatabase, type Shop } from "../checkout/test-support.ts";
import { shippingRates, shippingZones, shops } from "../db/schema.ts";
import { createApp } from "../server.ts";

describe("Storefront cart delivery address mutations", () => {
  let db: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Awaited<ReturnType<typeof createApp>>;
  const address = (fields: Record<string, unknown>) => ({ address: { deliveryAddress: fields } });
  const ca = address({ countryCode: "CA", provinceCode: "ON", city: "Ottawa", address1: "1 Main St", zip: "K1A 0B1" });
  const fields = `id delivery { addresses { id selected oneTimeUse address { ... on CartDeliveryAddress {
    address1 city countryCode provinceCode phone zip
  } } } } deliveryGroups(first: 2) { nodes { id deliveryAddress { countryCode } selectedDeliveryOption { handle } deliveryOptions { handle } } }`;
  const payload = `cart { ${fields} } userErrors { code field message } warnings { code }`;
  const call = async (query: string, variables: Record<string, unknown>, token = "cart-delivery-shop") => {
    const res = await app.request("/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": token },
      body: JSON.stringify({ query, variables }),
    });
    const body = await res.json() as { data: Record<string, any>; errors?: unknown };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const read = async (id: string) => (await call(`query($id: ID!) { cart(id: $id) { ${fields} } }`, { id })).cart;
  const create = async (addresses: unknown[] = []) => {
    const { cartCreate } = await call(`mutation($input: CartInput!) { cartCreate(input: $input) { ${payload} } }`,
      { input: { lines: [{ merchandiseId: shop.A.gid, quantity: 1 }], delivery: { addresses } } });
    assert.deepEqual(cartCreate.userErrors, []);
    return cartCreate.cart;
  };
  async function change(kind: "Add" | "Update" | "Replace" | "Remove", cartId: string, values: unknown[], token?: string) {
    const name = `cartDeliveryAddresses${kind}`;
    const type = kind === "Remove" ? "ID" : kind === "Update" ? "CartSelectableAddressUpdateInput" : "CartSelectableAddressInput";
    const argument = kind === "Remove" ? "addressIds" : "addresses";
    const query = `mutation($cartId: ID!, $values: [${type}!]!) { ${name}(cartId: $cartId, ${argument}: $values) { ${payload} } }`;
    return (await call(query, { cartId, values }, token))[name];
  }

  before(async () => {
    db = await testDatabase("cart_delivery_addresses");
    shop = await seedShop(db.db);
    const foreign = await seedShop(db.db);
    for (const [s, token] of [[shop, "cart-delivery-shop"], [foreign, "other-delivery-shop"]] as const) {
      await db.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(token).digest("hex") }).where(eq(shops.orgId, s.orgId));
    }
    const zoneId = randomUUIDv7();
    await db.db.insert(shippingZones).values({ orgId: shop.orgId, id: zoneId, name: "Domestic", countries: ["CA", "US"] });
    await db.db.insert(shippingRates).values({ orgId: shop.orgId, id: randomUUIDv7(), zoneId, name: "Standard", kind: "flat", amountMinor: 500n });
    app = await createApp(db.db, fakeDeps(new FakeStripe()));
  });
  after(async () => { await db?.drop(); });

  test("create, add, partial update, replace and remove persist the selected destination", async () => {
    const empty = await create();
    const added = await change("Add", empty.id, [{ ...ca, selected: true, validationStrategy: "STRICT" }]);
    assert.deepEqual(added.userErrors, []);
    const [entry] = added.cart.delivery.addresses;
    assert.equal(entry.selected, true);
    assert.equal(entry.oneTimeUse, false);
    assert.deepEqual(entry.address, { address1: "1 Main St", countryCode: "CA", provinceCode: "ON", city: "Ottawa", zip: "K1A 0B1", phone: null });
    const updated = await change("Update", empty.id, [{ id: entry.id.replace("shopify", "archway"), ...address({ zip: null, city: "Kingston" }) }]);
    assert.deepEqual(updated.userErrors, []);
    assert.deepEqual(updated.cart.delivery.addresses, [{ ...entry, address: { ...entry.address, zip: null, city: "Kingston" } }]);
    assert.deepEqual((await read(empty.id)).delivery, updated.cart.delivery);
    const replaced = await change("Replace", empty.id, [address({ countryCode: "US" })]);
    assert.deepEqual(replaced.userErrors, []);
    const [next] = replaced.cart.delivery.addresses;
    assert.notEqual(next.id, entry.id);
    const edit = await change("Update", empty.id, [{ id: entry.id, ...address({ city: "Stale" }) }]);
    assert.equal(edit.userErrors[0].code, "INVALID_DELIVERY_ADDRESS_ID");
    assert.equal((await change("Remove", empty.id, [entry.id])).userErrors[0].code, "INVALID_DELIVERY_ADDRESS_ID");
    assert.deepEqual((await read(empty.id)).delivery.addresses, [next]);
    assert.equal(next.address.city, null);
    assert.equal(next.address.countryCode, "US");
    assert.equal(replaced.cart.deliveryGroups.nodes[0].deliveryAddress.countryCode, "US");
    const removed = await change("Remove", empty.id, [next.id]);
    assert.deepEqual(removed.userErrors, []);
    assert.deepEqual(removed.cart.deliveryGroups.nodes, []);
    assert.deepEqual((await read(empty.id)).delivery.addresses, []);
    const readded = await change("Add", empty.id, [address({ countryCode: "US" })]);
    assert.notEqual(readded.cart.delivery.addresses[0].id, next.id);
    const staleEdit = await change("Update", empty.id, [{ id: next.id, ...address({ city: "Stale" }) }]);
    assert.equal(staleEdit.userErrors[0].code, "INVALID_DELIVERY_ADDRESS_ID");
    assert.equal((await change("Remove", empty.id, [next.id])).userErrors[0].code, "INVALID_DELIVERY_ADDRESS_ID");
  });

  test("a changed destination clears the picked rate, a contact edit retains it and formats the address", async () => {
    const cart = await create([ca]);
    const [group] = cart.deliveryGroups.nodes;
    const { handle } = group.deliveryOptions[0];
    const { cartSelectedDeliveryOptionsUpdate: picked } = await call(`mutation($id: ID!, $selection: [CartSelectedDeliveryOptionInput!]!) {
      cartSelectedDeliveryOptionsUpdate(cartId: $id, selectedDeliveryOptions: $selection) { ${payload} }
    }`, { id: cart.id, selection: [{ deliveryGroupId: group.id, deliveryOptionHandle: handle }] });
    assert.deepEqual(picked.userErrors, []);
    const id = cart.delivery.addresses[0].id;
    const contact = await change("Update", cart.id, [{ id, ...address({ firstName: "Ada", company: "Acme" }) }]);
    assert.equal(contact.cart.deliveryGroups.nodes[0].selectedDeliveryOption.handle, handle);
    const shown = await call(`query($id: ID!) { cart(id: $id) { delivery { addresses(selected: true) { address { ... on CartDeliveryAddress {
      formattedArea formatted personal: formatted(withCompany: false, withName: true)
    } } } } } }`, { id: cart.id });
    assert.deepEqual(shown.cart.delivery.addresses[0].address, {
      formattedArea: "Ottawa, ON, Canada", formatted: ["Acme", "1 Main St", "Ottawa, ON K1A 0B1", "Canada"],
      personal: ["Ada", "1 Main St", "Ottawa, ON K1A 0B1", "Canada"],
    });
    const moved = await change("Update", cart.id, [{ id, ...address({ city: "Kingston" }) }]);
    assert.equal(moved.cart.deliveryGroups.nodes[0].selectedDeliveryOption, null);
    assert.equal((await read(cart.id)).deliveryGroups.nodes[0].selectedDeliveryOption, null);
  });

  test("foreign address, shop or cart credentials cannot change a destination", async () => {
    const cart = await create([ca]);
    const other = await create([ca]);
    const id = cart.delivery.addresses[0].id;
    const otherId = other.delivery.addresses[0].id;
    const foreign = await change("Update", cart.id, [{ id: otherId, ...address({ city: "Not here" }) }]);
    assert.equal(foreign.userErrors[0].code, "INVALID_DELIVERY_ADDRESS_ID");
    assert.equal((await change("Remove", cart.id, [otherId])).userErrors[0].code, "INVALID_DELIVERY_ADDRESS_ID");
    for (const reply of [await change("Remove", cart.id, [id], "other-delivery-shop"), await change("Remove", cart.id + "x", [id])]) {
      assert.equal(reply.cart, null);
      assert.deepEqual(reply.userErrors[0].field, ["cartId"]);
    }
    assert.deepEqual((await read(cart.id)).delivery, cart.delivery);
  });

  test("validation failures are atomic and a second destination is never silently dropped", async () => {
    const cart = await create([ca]);
    const id = cart.delivery.addresses[0].id;
    assert.equal((await change("Add", cart.id, [ca])).userErrors[0].code, "TOO_MANY_DELIVERY_ADDRESSES");
    assert.equal((await change("Replace", cart.id, [ca, ca])).userErrors[0].code, "TOO_MANY_DELIVERY_ADDRESSES");
    for (const [entry, code] of [
      [address({ city: "No country" }), "ADDRESS_FIELD_IS_REQUIRED"],
      [address({ countryCode: "CA", phone: "bad" }), "INVALID"],
      [address({ countryCode: "CA", city: "x".repeat(256) }), "ADDRESS_FIELD_IS_TOO_LONG"],
      [{ ...address({ countryCode: "CA" }), validationStrategy: "STRICT" }, "ADDRESS_FIELD_IS_REQUIRED"],
      [{ ...ca, oneTimeUse: true }, "INVALID"], [{ ...ca, selected: false }, "INVALID"],
      [{ address: { copyFromCustomerAddressId: "gid://shopify/MailingAddress/1" } }, "INVALID_DELIVERY_ADDRESS_ID"],
    ]) {
      const reply = await change("Replace", cart.id, [entry]);
      assert.equal(reply.cart, null);
      assert.equal(reply.userErrors[0].code, code);
    }
    const invalid = await change("Update", cart.id, [{ id, ...address({ countryCode: null }) }]);
    assert.equal(invalid.userErrors[0].code, "ADDRESS_FIELD_IS_REQUIRED");
    assert.deepEqual((await read(cart.id)).delivery, cart.delivery);
    const cleared = await change("Replace", cart.id, []);
    assert.deepEqual(cleared.cart.delivery.addresses, []);
  });
});
