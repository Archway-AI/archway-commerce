import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { after, test, type TestContext } from "node:test";
import { and, eq } from "drizzle-orm";
import { createApp as registerApp, installApp } from "../apps/store.ts";
import { cartGid } from "../cart/cart.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { carts, checkouts, functionRuns, orders, shippingRates, shippingZones, shops, variants } from "../db/schema.ts";
import { shutdownFunctionHost } from "../functions/host.ts";
import { branchWasm, staticOutputWasm } from "../functions/test-support.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import type { Json } from "../orders/test-support.ts";
import { createApp } from "../server.ts";
import { fakeDeps, FakeStripe, levelOf, newCart, seedShop, testApp, testDatabase, usedCount } from "./test-support.ts";

after(shutdownFunctionHost);

const errors = [
  { message: "Review <this> order", target: "$.cart" },
  { message: "Check the postal code", target: "$.cart.deliveryGroups[0].deliveryAddress.zip" },
];
const violations = errors.map(({ message }) => ({ code: "VALIDATION_CUSTOM", message }));
function assertMetadataOnly(run: typeof functionRuns.$inferSelect) {
  assert.equal(run.inputJson, null);
  assert.equal(run.outputJson, null);
  assert.equal(run.logs, "");
  assert.equal(run.errorMessage, null);
  assert.ok(run.fuelUsed > 0n);
}

const rejecting = (needle: string) => branchWasm({
  needle, then: { operations: [{ validationAdd: { errors } }] }, otherwise: { operations: [] },
});

async function fixture(t: TestContext) {
  const { db, drop } = await testDatabase("checkout_validation");
  t.after(drop);
  const shop = await seedShop(db);
  const { orgId } = shop;
  const stripe = new FakeStripe();
  const deps = fakeDeps(stripe, { paymentsShop: orgId });
  const api = await createApp(db, deps);
  const checkout = testApp(db, deps);
  const buyer = "validation-buyer";
  await db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(buyer).digest("hex") }).where(eq(shops.orgId, orgId));
  const owner = testKey("validation-deployer");
  await seedKey(db, orgId, owner);
  const { appId, token } = await withTx(db, async tx => {
    const scopes = ["write_validations"];
    const app = await registerApp(tx, orgId, { title: "Order checks", kind: "custom", scopes }, "owner");
    const grant = await installApp(tx, orgId, app.id, scopes, { display: "owner", keyId: null }, { merge: false });
    return { appId: app.id, token: grant.token!.token };
  });

  async function request(query: string, variables = {}, admin = false) {
    const auth: Record<string, string> = admin ? { "x-shopify-access-token": token } : { "x-shopify-storefront-access-token": buyer };
    const res = await api.request((admin ? "/admin" : "") + "/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", ...auth }, body: JSON.stringify({ query, variables }),
    });
    const body = await res.json() as Json;
    assert.equal(body.errors, undefined, JSON.stringify(body));
    if (admin) assert.deepEqual(body.data.result.userErrors, []);
    return body.data.result;
  }

  async function deploy(handle: string, wasm: Uint8Array, inputQuery = "query { buyerJourney { step } cart { lines { quantity } cost { totalAmount { amount } } } }") {
    const res = await api.request(`/admin/v1/orgs/${orgId}/functions`, {
      method: "POST", headers: { authorization: `Bearer ${owner}`, "content-type": "application/json" },
      body: JSON.stringify({
        appId, handle, apiType: "validation", target: "cart.validations.generate.run", title: handle,
        inputQuery,
        wasmBase64: Buffer.from(wasm).toString("base64"),
      }),
    });
    assert.equal(res.status, 201, await res.text());
    const result = await request(`mutation($handle:String!) {
      result:validationCreate(validation:{functionHandle:$handle,enable:true}) {
        validation { id enabled } userErrors { code message field }
      }
    }`, { handle }, true);
    assert.equal(result.validation.enabled, true);
    return result.validation.id as string;
  }
  const update = (id: string, enable: boolean, blockOnFailure = false) => request(`
    mutation($id:ID!, $input:ValidationUpdateInput!) {
      result:validationUpdate(id:$id, validation:$input) { validation { enabled blockOnFailure } userErrors { code message } }
    }`, { id, input: { enable, blockOnFailure } }, true);
  const runs = () => db.select().from(functionRuns).where(eq(functionRuns.orgId, orgId));
  const saved = async (id: string) => (await db.select().from(carts).where(and(eq(carts.orgId, orgId), eq(carts.id, id))))[0];
  const assertNoCheckout = async () => {
    assert.equal(stripe.sessions.size, 0);
    assert.deepEqual(await db.select().from(checkouts).where(eq(checkouts.orgId, orgId)), []);
    assert.deepEqual(await db.select().from(orders).where(eq(orders.orgId, orgId)), []);
    assert.equal((await levelOf(db, orgId, shop.B.id)).reserved, 0);
    assert.equal(await usedCount(db, orgId, "FREE"), 0);
  };
  return { db, shop, checkout, request, deploy, update, runs, saved, assertNoCheckout };
}

test("cart edits refuse all violations before saving, then accept a corrected quantity", async t => {
  const { shop, request, deploy, runs, saved } = await fixture(t);
  const id = await deploy("order-limit", rejecting('"quantity":3'));
  const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
  const before = await saved(cart.id);
  const add = (quantity: number) => request(`mutation($id:ID!, $lines:[CartLineInput!]!) {
    result:cartLinesAdd(cartId:$id, lines:$lines) { cart { totalQuantity } userErrors { code field message } }
  }`, { id: cartGid(cart), lines: [{ merchandiseId: shop.B.gid, quantity }] });
  assert.deepEqual(await add(2), { cart: null, userErrors: [
    { ...violations[0], field: ["cart"] },
    { ...violations[1], field: ["cart", "deliveryGroups", "0", "deliveryAddress", "zip"] },
  ] });
  assert.deepEqual(await saved(cart.id), before);
  const log = await runs();
  assert.equal(log.length, 2);
  assert.equal(log.filter(r => r.inputJson).length, 1);
  assertMetadataOnly(log.find(r => r.inputJson === null)!);
  assert.ok(log.every(r => r.status === "success" && r.validationId === id.split("/").at(-1) && r.fuelUsed > 0n));
  assert.deepEqual(await add(1), { cart: { totalQuantity: 2 }, userErrors: [] });
});

test("free preparation and completion evaluate the current rules, retry creates one order", async t => {
  const { db, shop, request, deploy, update, saved, assertNoCheckout } = await fixture(t);
  await db.update(variants).set({ requiresShipping: false }).where(and(eq(variants.orgId, shop.orgId), eq(variants.id, shop.B.id)));
  const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], ["FREE"], "buyer@example.com");
  const id = cartGid(cart);
  const pay = await request(`mutation($id: ID!, $input: CartPaymentInput!) {
    result:cartPaymentUpdate(cartId:$id, payment:$input) { userErrors { code message } }
  }`, { id, input: { amount: { amount: "0.00", currencyCode: "CAD" }, freePaymentMethod: {
    billingAddress: { country: "Canada", province: "ON", city: "Toronto", address1: "10 Billing Road", lastName: "Guest", zip: "M5V 1A1" },
  } } });
  assert.deepEqual(pay.userErrors, []);
  const before = await saved(cart.id);
  const prepare = async () => (await request(`mutation($id: ID!) @inContext(country: CA, language: FR) {
    result:cartPrepareForCompletion(cartId:$id) { result { __typename ... on CartStatusNotReady { errors { code message } } } }
  }`, { id })).result;
  const submit = async () => (await request(`mutation($id: ID!) @inContext(country: CA, language: FR) {
    result:cartSubmitForCompletion(cartId:$id,attemptToken:"retry") {
      result { __typename ... on SubmitSuccess { attemptId } ... on SubmitAlreadyAccepted { attemptId }
        ... on SubmitFailed { errors { code message } } }
    }
  }`, { id })).result;
  const interaction = await deploy("billing-review", rejecting('"step":"CHECKOUT_INTERACTION"'));
  assert.deepEqual(await prepare(), { __typename: "CartStatusNotReady", errors: violations });
  await update(interaction, false);
  assert.deepEqual(await prepare(), { __typename: "CartStatusReady" });
  const local = await deploy("language", rejecting('"language":{"isoCode":"FR"}'), "query { localization { language { isoCode } country { isoCode } } }");
  assert.deepEqual(await prepare(), { __typename: "CartStatusNotReady", errors: violations });
  assert.deepEqual(await submit(), { __typename: "SubmitFailed", errors: violations });
  await update(local, false);
  const completion = await deploy("review", rejecting('"step":"CHECKOUT_COMPLETION"'));
  assert.deepEqual(await submit(), { __typename: "SubmitFailed", errors: violations });
  assert.deepEqual(await saved(cart.id), before);
  await assertNoCheckout();
  await update(completion, false);
  const success = await submit();
  assert.equal(success.__typename, "SubmitSuccess");
  assert.deepEqual(await submit(), { __typename: "SubmitAlreadyAccepted", attemptId: success.attemptId });
  assert.equal(await usedCount(db, shop.orgId, "FREE"), 1);
  assert.equal((await db.select().from(orders).where(eq(orders.orgId, shop.orgId))).length, 1);
});

test("hosted and express checkout enforce validation before a payment or inventory hold", async t => {
  const { shop, checkout, deploy, update, assertNoCheckout, saved, runs } = await fixture(t);
  const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], [], "buyer@example.com");
  const before = await saved(cart.id);
  const express = async (action: string) => {
    const res = await checkout.request("http://archway.test/checkout/express/" + action, {
      method: "POST", headers: { origin: "http://store.test", "content-type": "application/json" },
      body: JSON.stringify({ variantId: shop.B.gid, quantity: 1,
        shippingAddress: { countryCode: "CA", provinceCode: "ON", city: "Toronto", postalCode: "M5V 1A1" } }),
    }, { incoming: { socket: { remoteAddress: "192.0.2.1" } } });
    assert.deepEqual(await res.json(), { error: { ...violations[0], errors } });
    assert.equal(res.status, 409);
  };
  const interaction = await deploy("interactive", rejecting('"step":"CHECKOUT_INTERACTION"'));
  await express("quote");
  const preview = await runs();
  assert.equal(preview.length, 1);
  assertMetadataOnly(preview[0]);
  await update(interaction, false);
  await deploy("submit", rejecting('"step":"CHECKOUT_COMPLETION"'));
  await express("session");
  const page = await withOrg(shop.orgId, () => checkout.request(`/checkout/${cart.token}?key=${cart.key}`));
  assert.equal(page.status, 409);
  const html = await page.text();
  assert.match(html, /Review &lt;this&gt; order/);
  assert.doesNotMatch(html, /Review <this> order/);
  assert.deepEqual(await saved(cart.id), before);
  await assertNoCheckout();
});

test("express validation uses the selected rate when it differs from the default", async t => {
  const { db, shop, checkout, deploy, assertNoCheckout } = await fixture(t);
  const { orgId } = shop;
  const zoneId = randomUUIDv7();
  const standard = randomUUIDv7();
  const overnight = randomUUIDv7();
  await db.insert(shippingZones).values({ orgId, id: zoneId, name: "Canada", countries: ["CA"], regions: [] });
  await db.insert(shippingRates).values([
    { orgId, id: standard, zoneId, name: "Standard", kind: "flat", amountMinor: 500n },
    { orgId, id: overnight, zoneId, name: "Overnight", kind: "flat", amountMinor: 1500n },
  ]);
  await deploy("no-overnight", rejecting('"title":"Overnight"'), "query { cart { deliveryGroups { selectedDeliveryOption { title } } } }");
  const send = (action: string, shippingRateId: string) => checkout.request("http://archway.test/checkout/express/" + action, {
    method: "POST", headers: { origin: "http://store.test", "content-type": "application/json" },
    body: JSON.stringify({ variantId: shop.B.gid, quantity: 1, shippingRateId,
      shippingAddress: { countryCode: "CA", provinceCode: "ON", city: "Toronto", postalCode: "M5V 1A1" } }),
  }, { incoming: { socket: { remoteAddress: "192.0.2.1" } } });
  const ordinary = await send("quote", standard);
  assert.equal((await ordinary.json()).selectedShippingOptionId, standard);
  for (const action of ["quote", "session"]) {
    const blocked = await send(action, overnight);
    assert.deepEqual(await blocked.json(), { error: { ...violations[0], errors } });
    assert.equal(blocked.status, 409);
  }
  await assertNoCheckout();
});

test("a guest failure blocks only when configured and never sends diagnostics to the buyer", async t => {
  const { shop, deploy, update, request, runs } = await fixture(t);
  const id = await deploy("malformed", staticOutputWasm("private diagnostic"));
  const create = () => request(`mutation($lines:[CartLineInput!]!) {
    result:cartCreate(input:{lines:$lines}) { cart { totalQuantity } userErrors { message code } }
  }`, { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }] });
  assert.deepEqual(await create(), { cart: { totalQuantity: 1 }, userErrors: [] });
  await update(id, true, true);
  const blocked = await create();
  assert.deepEqual(blocked, { cart: null, userErrors: [{ code: "VALIDATION_CUSTOM", message: "We couldn't validate your cart. Please try again." }] });
  const log = await runs();
  assert.deepEqual(log.map(r => r.status), ["failure", "failure"]);
  assertMetadataOnly(log.find(r => r.inputJson === null)!);
});
