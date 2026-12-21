// The Storefront API's cart took any phone ("x") on the buyer and on the delivery address, where every other door
// (the checkout page, UCP, ACP, a draft, a saved address) holds a phone to the checkout page's rule (consent.ts isPhone: at least 7 digits). The cart
// now refuses one that is not a phone, with a user error on the field, and keeps one that is. An empty phone clears it.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { agentHarness } from "../checkout/agent-harness.ts";
import { API_VERSION } from "../http/api-version.ts";

describe("the Storefront cart holds a phone to the phone rule", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => { h = await agentHarness("f4cartphone"); });
  after(async () => { await h.close(); });

  const gql = async (query: string, variables: Record<string, unknown>) => {
    const res = await h.app.request(`/api/${API_VERSION}/graphql.json`, { method: "POST",
      headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": h.token }, body: JSON.stringify({ query, variables }) });
    const json = await res.json() as { data?: any; errors?: unknown };
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    return json.data;
  };
  const CREATE = `mutation($input: CartInput!) { cartCreate(input: $input) {
    cart { id buyerIdentity { phone } delivery { addresses { address { ... on CartDeliveryAddress { phone } } } } } userErrors { field message code } } }`;
  const UPDATE = `mutation($cartId: ID!, $buyerIdentity: CartBuyerIdentityInput!) { cartBuyerIdentityUpdate(cartId: $cartId, buyerIdentity: $buyerIdentity) {
    cart { id buyerIdentity { phone } } userErrors { field message code } } }`;
  const lines = () => [{ merchandiseId: h.shop.A.gid, quantity: 1 }];
  const address = (phone: string) => ({ deliveryAddressPreferences: [{ deliveryAddress: { address1: "1 Main St", city: "Toronto", province: "ON", country: "CA", zip: "M5V 1A1", phone } }] });

  test("cartCreate refuses a buyer phone or a delivery phone that is not a phone", async () => {
    for (const phone of ["x", "12345", "call me"]) {
      const buyer = (await gql(CREATE, { input: { lines: lines(), buyerIdentity: { email: "ada@example.com", phone } } })).cartCreate;
      assert.equal(buyer.cart, null, `buyer phone ${JSON.stringify(phone)} made a cart: ${JSON.stringify(buyer)}`);
      assert.deepEqual(buyer.userErrors.map((e: any) => [e.field, e.code]), [[["input", "buyerIdentity", "phone"], "INVALID"]]);
      const delivery = (await gql(CREATE, { input: { lines: lines(), buyerIdentity: address(phone) } })).cartCreate;
      assert.equal(delivery.cart, null, `delivery phone ${JSON.stringify(phone)} made a cart: ${JSON.stringify(delivery)}`);
      assert.equal(delivery.userErrors.length, 1);
      assert.equal(delivery.userErrors[0].code, "INVALID");
      assert.deepEqual(delivery.userErrors[0].field.slice(-1), ["phone"]);
    }
  });

  test("a phone is kept, and cartBuyerIdentityUpdate holds the same rule", async () => {
    const made = (await gql(CREATE, { input: { lines: lines(), buyerIdentity: { phone: "+1 (416) 555-0177", ...address("416 555 0100") } } })).cartCreate;
    assert.deepEqual(made.userErrors, []);
    assert.equal(made.cart.buyerIdentity.phone, "+1 (416) 555-0177");
    assert.equal(made.cart.delivery.addresses[0].address.phone, "416 555 0100");
    const refused = (await gql(UPDATE, { cartId: made.cart.id, buyerIdentity: { phone: "x" } })).cartBuyerIdentityUpdate;
    assert.deepEqual(refused.userErrors.map((e: any) => [e.field, e.code]), [[["buyerIdentity", "phone"], "INVALID"]]);
    const cleared = (await gql(UPDATE, { cartId: made.cart.id, buyerIdentity: { phone: "" } })).cartBuyerIdentityUpdate;
    assert.deepEqual(cleared.userErrors, []);
    assert.equal(cleared.cart.buyerIdentity.phone, null);
  });
});
