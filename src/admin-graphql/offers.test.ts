import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { getDiscount } from "../admin/pricing.ts";
import { createApp, installApp } from "../apps/store.ts";
import { writeCart } from "../cart/cart.ts";
import { priceCart } from "../cart/pricing.ts";
import { loadDiscounts } from "../cart/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { products } from "../db/schema.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, world, type World, type Json } from "../subscriptions/test-support.ts";
import { adminGid } from "./gids.ts";

const shipping = `maximumShippingPrice { amount currencyCode }
  destinationSelection { ... on DiscountCountryAll { allCountries } ... on DiscountCountries { countries } }
  minimumRequirement { ... on DiscountMinimumSubtotal { greaterThanOrEqualToSubtotal { amount } } }`;
const items = `items { ... on AllDiscountItems { allItems } ... on DiscountProducts { products(first: 5) { nodes { id } } } }`;
const bxgy = `customerBuys { ${items} value { ... on DiscountQuantity { quantity } } }
  customerGets { ${items} value { ... on DiscountOnQuantity {
    quantity { quantity } effect { ... on DiscountPercentage { percentage } }
  } } }`;

function operations(method: "Code" | "Automatic", kind: "FreeShipping" | "Bxgy", arg: string) {
  const type = `Discount${method}${kind}`;
  const name = method.toLowerCase() + "Discount";
  const node = `node: ${name}Node { id createdAt discount: ${name} { __typename ... on ${type} {
    createdAt updatedAt ${kind === "FreeShipping" ? "appliesOnOneTimePurchase appliesOnSubscription" : "usesPerOrderLimit customerBuys { isSubscription isOneTimePurchase } customerGets { appliesOnSubscription appliesOnOneTimePurchase }"}
    title discountClasses status ${method === "Code" ? "codes(first: 1) { nodes { code } }" : ""}
    ${kind === "Bxgy" ? bxgy : shipping}
  } } } userErrors { code field message }`;
  return {
    create: `mutation($i: ${type}Input!) { result: discount${method}${kind}Create(${arg}: $i) { ${node} } }`,
    update: `mutation($id: ID!, $i: ${type}Input!) { result: discount${method}${kind}Update(id: $id, ${arg}: $i) { ${node} } }`,
    remove: `mutation($id: ID!) { result: discount${method}Delete(id: $id) { userErrors { code field message } } }`,
  };
}

const codeShip = operations("Code", "FreeShipping", "freeShippingCodeDiscount");
const autoShip = operations("Automatic", "FreeShipping", "freeShippingAutomaticDiscount");
const codeBxgy = operations("Code", "Bxgy", "bxgyCodeDiscount");
const autoBxgy = operations("Automatic", "Bxgy", "automaticBxgyDiscount");
const base = { title: "Promotion", startsAt: "2026-01-01T00:00:00Z", context: { all: "ALL" } };
const canada = { ...base, destination: { countries: { add: ["CA"] } }, maximumShippingPrice: "5.50" };
const buys = { items: { all: true }, value: { quantity: "2" } };
const gets = { items: { all: true }, value: { discountOnQuantity: { quantity: "1", effect: { percentage: 1 } } } };

describe("Free shipping and buy-X-get-Y through Admin GraphQL", () => {
  let w: World;
  let restore: () => void;
  before(async () => {
    restore = setLogSink(() => {});
    w = await world("admin_offers", { adminBucketSize: 20_000 });
  });
  after(async () => { restore(); await w.t.drop(); });

  async function call(query: string, variables: Json, token = ADMIN_TOKEN, key: string = crypto.randomUUID()) {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, "idempotency-key": key },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as Json;
    return { result: body.data?.result, errors: body.errors, request: res.headers.get("x-governance-request") };
  }

  async function ok(query: string, variables: Json, key?: string) {
    const { result, errors } = await call(query, variables, ADMIN_TOKEN, key);
    assert.equal(errors, undefined, JSON.stringify(errors));
    assert.deepEqual(result.userErrors ?? [], []);
    if (result.node) {
      const { createdAt, discount } = result.node;
      assert.equal(discount.createdAt, createdAt);
      assert.ok(discount.updatedAt >= createdAt);
      if (discount.customerBuys) {
        assert.equal(discount.usesPerOrderLimit, null);
        assert.equal(discount.customerBuys.isSubscription, true);
        assert.equal(discount.customerBuys.isOneTimePurchase, true);
      }
      const target = discount.customerGets ?? discount;
      assert.equal(target.appliesOnSubscription, true);
      assert.equal(target.appliesOnOneTimePurchase, true);
    }
    return result;
  }

  async function quote(quantity: number, code?: string, countryCode?: string) {
    const { cart, userErrors } = await writeCart(w.shop.ctx, {
      kind: "create", input: {
        lines: [{ merchandiseId: w.shop.B.gid, quantity }], discountCodes: code ? [code] : [],
        buyerIdentity: countryCode ? { deliveryAddressPreferences: [{ deliveryAddress: { countryCode } }] } : undefined,
      },
    });
    assert.ok(cart, JSON.stringify(userErrors));
    return cart.pricing.engine;
  }

  test("a shipping code requires the right country, subtotal and shipping rate on a real cart", async () => {
    const i = { ...canada, code: "POST", minimumRequirement: { subtotal: { greaterThanOrEqualToSubtotal: "15.50" } } };
    const key = crypto.randomUUID();
    const made = await ok(codeShip.create, { i }, key);
    const { id, discount } = made.node;
    assert.equal(discount.__typename, "DiscountCodeFreeShipping");
    assert.deepEqual(discount.discountClasses, ["SHIPPING"]);
    assert.deepEqual(discount.maximumShippingPrice, { amount: "5.5", currencyCode: "CAD" });
    assert.equal(discount.minimumRequirement.greaterThanOrEqualToSubtotal.amount, "15.5");
    assert.equal(discount.codes.nodes[0].code, "POST");
    assert.equal((await quote(2, "POST", "CA")).shippingDiscountMinor, 500n);
    assert.equal((await quote(1, "POST", "CA")).shippingDiscountMinor, 0n);
    assert.equal((await quote(2, "POST", "US")).shippingDiscountMinor, 0n);
    // No delivery address still leaves this cart with a CA buyer. With no country at all the quote must reject POST.
    assert.equal((await quote(2, "POST")).shippingDiscountMinor, 500n);
    const codes = await withTx(w.t.db, (tx) => loadDiscounts(tx, w.shop.orgId, ["POST"]));
    const missing = priceCart([{ id: "tee", quantity: 2, unitMinor: 1000n }], codes, "CAD", { shipping: { fallbackFlatMinor: 500n } });
    assert.equal(missing.engine.shippingDiscountMinor, 0n);
    assert.equal(missing.engine.discounts[0].reason, "DISCOUNT_CURRENTLY_INACTIVE");
    const change = { id, i: { destination: { countries: { add: ["US"], remove: ["CA"] } }, maximumShippingPrice: "4.99" } };
    const revised = (await ok(codeShip.update, change)).node.discount;
    assert.deepEqual(revised.destinationSelection, { countries: ["US"] });
    assert.equal((await quote(2, "POST", "US")).shippingDiscountMinor, 0n);
    await ok(codeShip.update, { id, i: { maximumShippingPrice: null } });
    assert.equal((await quote(2, "POST", "US")).shippingDiscountMinor, 500n);
    const lookup = await ok(`{ result: codeDiscountNodeByCode(code:"post") {
      id codeDiscount { ... on DiscountCodeFreeShipping { ${shipping} } }
    } }`, {});
    assert.equal(lookup.id, id);
    assert.equal(lookup.codeDiscount.maximumShippingPrice, null);
    assert.deepEqual(lookup.codeDiscount.destinationSelection, { countries: ["US"] });
    await ok(codeShip.remove, { id });
    assert.equal((await ok(codeShip.create, { i }, key)).node.id, id);
    assert.equal((await quote(2, "POST", "CA")).shippingDiscountMinor, 0n);
  });

  test("restricted automatic shipping never widens to all countries through an invalid delta", async () => {
    const { id } = (await ok(autoShip.create, { i: canada })).node;
    assert.equal((await quote(1, undefined, "CA")).shippingDiscountMinor, 500n);
    assert.equal((await quote(1, undefined, "US")).shippingDiscountMinor, 0n);
    const native = () => getDiscount(w.t.db, w.shop.orgId, id.split("/").at(-1)!);
    const initial = await native();
    for (const i of [
      { destination: { countries: { remove: ["CA"] } } }, { destination: { countries: { add: ["CA"], remove: ["CA"] } } },
      { destination: { all: true, countries: { add: ["US"] } } }, { destination: null }, { maximumShippingPrice: "-2" },
    ]) {
      const denied = await call(autoShip.update, { id, i: { ...i, title: "Invalid" } });
      assert.equal(denied.result.node, null);
      assert.equal(denied.result.userErrors[0].field[0], "freeShippingAutomaticDiscount");
      assert.equal(denied.request, null);
    }
    assert.deepEqual(await native(), initial);
    const revised = await ok(autoShip.update, { id, i: { destination: { all: true } } });
    assert.equal(revised.node.discount.destinationSelection.allCountries, true);
    assert.equal((await quote(1, undefined, "US")).shippingDiscountMinor, 500n);
    await ok(autoShip.remove, { id });
  });

  test("the same pool needs X plus Y units and discounts each completed set", async () => {
    const { id, discount } = (await ok(autoBxgy.create, { i: { ...base, customerBuys: buys, customerGets: gets } })).node;
    assert.equal(discount.customerBuys.value.quantity, "2");
    assert.equal(discount.customerGets.value.quantity.quantity, "1");
    assert.equal(discount.customerGets.value.effect.percentage, 1);
    assert.equal((await quote(2)).discountMinor, 0n);
    assert.equal((await quote(3)).discountMinor, 1000n);
    assert.equal((await quote(6)).discountMinor, 2000n);
    await ok(autoBxgy.update, { id, i: { customerBuys: { value: { quantity: "1" } } } });
    assert.equal((await quote(2)).discountMinor, 1000n);
    await ok(autoBxgy.remove, { id });
  });

  test("buy and reward lists resolve real products and reject partial overlaps, wrong kinds and unsupported promises", async () => {
    const other = crypto.randomUUID();
    await w.t.db.insert(products).values({ id: other, orgId: w.shop.orgId, legacyId: 444n, title: "Hat", handle: "hat" });
    const items = { products: { productsToAdd: [adminGid("Product", 100)] } };
    const i = { ...base, code: "DEAL", customerBuys: { ...buys, items }, customerGets: { ...gets, items } };
    const { id, discount } = (await ok(codeBxgy.create, { i })).node;
    assert.equal(discount.customerGets.items.products.nodes[0].id, adminGid("Product", 100));
    assert.equal((await quote(3, "DEAL")).discountMinor, 1000n);
    for (const bad of [
      { customerGets: { items: { products: { productsToAdd: [adminGid("Product", other)] } } } },
      { customerGets: { value: { percentage: 0.25 } } },
      { customerGets: { value: { discountOnQuantity: { quantity: "1", effect: { amount: "5" } } } } },
    ]) {
      const denied = await call(codeBxgy.update, { id, i: bad });
      assert.equal(denied.result.userErrors[0].field[0], "bxgyCodeDiscount");
      assert.equal(denied.request, null);
    }
    const wrong = await call(codeShip.update, { id, i: { title: "No" } });
    assert.deepEqual(wrong.result.userErrors[0].field, ["id"]);
    for (const unsupported of [{ usesPerOrderLimit: 1 }, { customerBuys: { ...buys, isSubscription: true } }]) {
      const rejected = await call(codeBxgy.create, { i: { ...i, ...unsupported } });
      assert.ok(rejected.errors?.length);
      assert.equal(rejected.request, null);
    }
    const value = { discountOnQuantity: { quantity: "1", effect: { percentage: 0.25 } } };
    const changed = await ok(codeBxgy.update, { id, i: { customerGets: { value } } });
    assert.equal(changed.node.discount.customerGets.value.effect.percentage, 0.25);
    assert.equal((await quote(3, "DEAL")).discountMinor, 250n);
    for (const query of ["type:bxgy", "discount_type:bogo"]) {
      const match = await ok(`query($query: String!) { result: discountNodes(first: 5, query:$query) { nodes { id discount { __typename } } } }`, { query });
      assert.deepEqual(match.nodes, [{ id, discount: { __typename: "DiscountCodeBxgy" } }]);
    }
    const replace = { products: { productsToAdd: [adminGid("Product", other)], productsToRemove: [adminGid("Product", 100)] } };
    const disjoint = await ok(codeBxgy.update, { id, i: { customerGets: { items: replace } } });
    assert.equal(disjoint.node.discount.customerGets.items.products.nodes[0].id, adminGid("Product", 444));
    assert.equal((await quote(3, "DEAL")).discountMinor, 0n);
    await ok(codeBxgy.remove, { id });
  });

  test("foreign shops, read-only apps and stale approvals cannot overwrite shipping restrictions", async () => {
    const { id } = (await ok(autoShip.create, { i: canada })).node;
    const other = await seedShop(w.t.db);
    const token = testKey("offers-other");
    await seedKey(w.t.db, other.orgId, token);
    const change = { id, i: { title: "Foreign" } };
    const wrong = await call(autoShip.update, change, token);
    assert.deepEqual(wrong.result.userErrors[0].field, ["id"]);
    assert.equal(wrong.request, null);
    const tokenWith = (scope: string) => withTx(w.t.db, async (tx) => {
      const scopes = [scope];
      const app = await createApp(tx, w.shop.orgId, { title: scope, kind: "custom", scopes }, "test");
      return (await installApp(tx, w.shop.orgId, app.id, scopes, { display: "test", keyId: null }, { merge: false })).token!.token;
    });
    const reader = await tokenWith("read_discounts");
    assert.equal((await call(autoShip.update, change, reader)).errors?.[0].extensions.code, "ACCESS_DENIED");
    const writer = await tokenWith("write_discounts");
    const proposed = { id, i: { destination: { countries: { add: ["US"] } } } };
    const key = crypto.randomUUID();
    const pending = await call(autoShip.update, proposed, writer, key);
    assert.equal(pending.result.userErrors[0].code, "PENDING_APPROVAL");
    assert.ok(pending.request);
    await ok(autoShip.update, { id, i: { destination: { countries: { add: ["DE"] } } } });
    assert.equal((await call(autoShip.update, proposed, writer, key)).request, pending.request);
    assert.equal((await w.admin(`/approvals/${pending.request}/approve`)).status, 200);
    const saved = await getDiscount(w.t.db, w.shop.orgId, id.split("/").at(-1)!);
    assert.deepEqual(saved.countries, ["CA", "DE"]);
    await ok(autoShip.remove, { id });
  });
});
