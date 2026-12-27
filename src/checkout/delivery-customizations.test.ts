import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, test, type TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { cartGid } from "../cart/cart.ts";
import { withOrg } from "../db/org-scope.ts";
import { checkouts, discountCodes, shippingRates, shippingZones } from "../db/schema.ts";
import { shutdownFunctionHost } from "../functions/host.ts";
import { branchWasm, staticOutputWasm } from "../functions/test-support.ts";
import type { Json } from "../orders/test-support.ts";
import { checkoutFunctionFixture } from "./function-test-support.ts";
import { newCart } from "./test-support.ts";

after(shutdownFunctionHost);

const fields = `cost { totalAmount { amount } }
  deliveryGroups(first:10) { nodes { id selectedDeliveryOption { handle title }
    deliveryOptions { handle title estimatedCost { amount } }
    discountAllocations { discountedAmount { amount } }
  } }`;
const query = "query { cart { deliveryGroups { deliveryOptions { handle title } } } }";
const hide = (deliveryOptionHandle: string) => ({ deliveryOptionHide: { deliveryOptionHandle } });
const rename = (deliveryOptionHandle: string, title: string) => ({ deliveryOptionRename: { deliveryOptionHandle, title } });
const move = (deliveryOptionHandle: string, index: number) => ({ deliveryOptionMove: { deliveryOptionHandle, index } });
const address = { country: "Canada", province: "Ontario", city: "Toronto", zip: "M5V 1A1", address1: "10 Main St" };

async function fixture(t: TestContext) {
  const base = await checkoutFunctionFixture(t, "delivery_customization");
  const { db, request, shop, upload, checkout } = base;
  const { orgId } = shop;
  const zoneId = randomUUIDv7();
  await db.insert(shippingZones).values({ id: zoneId, orgId, countries: ["CA"], name: "Canada" });
  async function rate(name: string, amountMinor: bigint, position: number, zone: string | null = zoneId) {
    const id = randomUUIDv7();
    await db.insert(shippingRates).values({ id, orgId, zoneId: zone, name, amountMinor, position, kind: zone ? "flat" : "pickup" });
    return id;
  }
  async function deploy(handle: string, operations: object[], enabled = true, needle?: string) {
    const wasm = needle
      ? branchWasm({ needle, then: { operations }, otherwise: { operations: [] } })
      : staticOutputWasm(JSON.stringify({ operations }));
    await upload(handle, wasm, query);
    const { deliveryCustomization } = await request(`mutation($rule:DeliveryCustomizationInput!) {
      result:deliveryCustomizationCreate(deliveryCustomization:$rule) {
        deliveryCustomization { id enabled functionId shopifyFunction { id } } userErrors { code message field }
      }
    }`, { rule: { functionHandle: handle, title: handle, enabled } }, true);
    assert.equal(deliveryCustomization.enabled, enabled);
    assert.equal(deliveryCustomization.functionId, deliveryCustomization.shopifyFunction.id);
    return deliveryCustomization.id as string;
  }
  const activate = (ids: string[], enabled: boolean) => request(`mutation($ids:[ID!]!, $enabled:Boolean!) {
    result:deliveryCustomizationActivation(ids:$ids,enabled:$enabled){ids userErrors{code message}}
  }`, { ids, enabled }, true);
  const read = (id: string) => request(`query($id:ID!) { result:cart(id:$id) { ${fields} } }`, { id });
  const pick = (id: string, group: string, handle: string) => request(`mutation($id:ID!, $picks:[CartSelectedDeliveryOptionInput!]!) {
    result:cartSelectedDeliveryOptionsUpdate(cartId:$id, selectedDeliveryOptions:$picks) {
      cart { ${fields} } userErrors { code field message }
    }
  }`, { id, picks: [{ deliveryGroupId: group, deliveryOptionHandle: handle }] });
  const express = async (action: "quote" | "session", shippingRateId?: string, status = 200) => {
    const res = await checkout.request("http://archway.test/checkout/express/" + action, {
      method: "POST", headers: { origin: "http://store.test", "content-type": "application/json" },
      body: JSON.stringify({ variantId: shop.B.gid, quantity: 1, shippingRateId,
        shippingAddress: { countryCode: "CA", provinceCode: "ON", city: "Toronto", postalCode: "M5V 1A1" } }),
    }, { incoming: { socket: { remoteAddress: "192.0.2.1" } } });
    const result = await res.json() as Json;
    assert.equal(res.status, status, JSON.stringify(result));
    return result;
  };
  return { ...base, rate, deploy, activate, read, pick, express };
}

test("a hidden option cannot be written or charged and deactivation restores it", async t => {
  const { shop, db, rate, deploy, activate, read, pick, saved, express, assertNoCheckout, runs } = await fixture(t);
  const standard = await rate("Ground", 500n, 0);
  const fast = await rate("Express", 1500n, 1);
  const id = await deploy("restrict-ground", [hide(standard), rename(fast, "Next day")], false);
  const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], [], "buyer@example.org", address);
  const gid = cartGid(cart);
  const group = (await read(gid)).deliveryGroups.nodes[0];
  assert.equal((await pick(gid, group.id, standard)).cart.cost.totalAmount.amount, "15.0");
  const before = await saved(cart.id);
  await activate([id], true);
  const after = (await read(gid)).deliveryGroups.nodes[0];
  assert.deepEqual(after.deliveryOptions, [{ handle: fast, title: "Next day", estimatedCost: { amount: "15.0" } }]);
  assert.equal(after.selectedDeliveryOption, null);
  const blocked = await pick(gid, group.id, standard);
  assert.equal(blocked.cart, null);
  assert.equal(blocked.userErrors[0].code, "INVALID_DELIVERY_OPTION");
  assert.deepEqual(blocked.userErrors[0].field, ["selectedDeliveryOptions", "0", "deliveryOptionHandle"]);
  assert.deepEqual(await saved(cart.id), before);
  assert.equal((await express("session", standard, 422)).error.code, "UNSHIPPABLE_ADDRESS");
  await assertNoCheckout();
  assert.equal((await pick(gid, group.id, fast)).cart.cost.totalAmount.amount, "25.0");
  const quote = await express("quote", fast);
  assert.equal(quote.totalMinor, "2500");
  assert.deepEqual(quote.shippingOptions, [{ id: fast, title: "Next day", amountMinor: "1500" }]);
  const history = await runs();
  assert.ok(history.length > 0);
  assert.ok(history.every(r => r.deliveryCustomizationId === id.split("/").at(-1) && r.fuelUsed > 0n));
  await activate([id], false);
  assert.equal((await read(gid)).deliveryGroups.nodes[0].deliveryOptions.length, 2);
  assert.equal((await express("quote", standard)).totalMinor, "1500");
  assert.deepEqual(await db.select().from(checkouts), []);
});

test("display order can move Express first without increasing the default charge", async t => {
  const { db, shop, rate, deploy, read, express, stripe } = await fixture(t);
  const ground = await rate("Ground", 500n, 0);
  const overnight = await rate("Overnight", 1500n, 1);
  await deploy("reorder", [move(overnight, 0), rename(overnight, "Next day")]);
  const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], [], "buyer@example.org", address);
  const group = (await read(cartGid(cart))).deliveryGroups.nodes[0];
  assert.deepEqual(group.deliveryOptions.map((o: Json) => o.handle), [overnight, ground]);
  const quote = await express("quote");
  assert.deepEqual(quote.shippingOptions.map((o: Json) => o.id), [overnight, ground]);
  assert.equal(quote.selectedShippingOptionId, ground);
  assert.equal(quote.totalMinor, "1500");
  const selected = await express("quote", overnight);
  assert.equal(selected.selectedShippingOptionId, overnight);
  assert.equal(selected.totalMinor, "2500");
  const session = await express("session", overnight);
  assert.deepEqual(session.totals, selected);
  const [checkout] = await db.select().from(checkouts).where(eq(checkouts.orgId, shop.orgId));
  assert.equal(checkout.shippingMinor, 1500n);
  assert.equal(checkout.totalMinor, 2500n);
  assert.equal(stripe.last().params.shipping_options?.[0].shipping_rate_data?.display_name, "Next day");
});

test("the final hidden method leaves no purchasable fallback, including local pickup", async t => {
  const { rate, deploy, activate, express, assertNoCheckout } = await fixture(t);
  const pickup = await rate("Pickup", 0n, 0, null);
  const shipping = await rate("Ground", 500n, 1);
  await deploy("hide-ship", [hide(shipping)]);
  assert.equal((await express("quote")).selectedShippingOptionId, pickup);
  const rule = await deploy("hide-pickup", [hide(pickup)]);
  for (const action of ["quote", "session"] as const) {
    assert.equal((await express(action, undefined, 422)).error.code, "UNSHIPPABLE_ADDRESS");
  }
  await assertNoCheckout();
  await activate([rule], false);
  assert.equal((await express("quote")).shippingMinor, "0");
});

test("a capped shipping discount credits only the buyer's selected rate", async t => {
  const { shop, db, rate, deploy, read, pick, checkout } = await fixture(t);
  const ground = await rate("Ground", 500n, 0);
  const express = await rate("Express", 1500n, 1);
  await deploy("display", [rename(express, "Rush")]);
  await db.insert(discountCodes).values({ orgId: shop.orgId, id: randomUUIDv7(), code: "SHIPFREE",
    kind: "free_shipping", class: "shipping", maxShippingMinor: 500n });
  const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], ["SHIPFREE"], "buyer@example.org", address);
  const id = cartGid(cart);
  const group = (await read(id)).deliveryGroups.nodes[0];
  const free = await pick(id, group.id, ground);
  assert.equal(free.cart.cost.totalAmount.amount, "10.0");
  assert.equal(free.cart.deliveryGroups.nodes[0].discountAllocations[0].discountedAmount.amount, "5.0");
  const rush = await pick(id, group.id, express);
  assert.equal(rush.cart.cost.totalAmount.amount, "25.0");
  assert.deepEqual(rush.cart.deliveryGroups.nodes[0].discountAllocations, []);
  const page = await withOrg(shop.orgId, () => checkout.request(`/checkout/${cart.token}?key=${cart.key}`));
  assert.ok([200, 303].includes(page.status), await page.text());
  const [row] = await db.select().from(checkouts).where(eq(checkouts.orgId, shop.orgId));
  assert.equal(row.totalMinor, 2500n);
  assert.equal(row.shippingMinor, 1500n);
  assert.deepEqual(row.shippingOptions?.discounts, []);
  assert.deepEqual(row.discountCodes, []);
  const [offer] = await db.select().from(discountCodes).where(eq(discountCodes.orgId, shop.orgId));
  assert.equal(offer.usedCount, 0);
});

test("a split shipment reprices the affected group and carries rate titles into checkout", async t => {
  const { db, shop, pool, checkout, rate, deploy, activate, read, pick } = await fixture(t);
  const org = shop.orgId;
  const productId = (await pool.query("insert into base.cm__products (org_id, id, legacy_id, handle, title) values ($1, gen_random_uuid(), 300, 'vase', 'Vase') returning id", [org])).rows[0].id;
  const variantId = (await pool.query("insert into base.cm__variants (org_id, id, legacy_id, product_id, title, position, price_minor, currency) values ($1, gen_random_uuid(), 31, $2, 'Default Title', 1, 1500, 'CAD') returning id", [org, productId])).rows[0].id;
  await pool.query("insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand) values ($1, $2, $3, 5)", [org, variantId, shop.locationId]);
  await pool.query("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, reason) values ($1, gen_random_uuid(), $2, $3, 5, 'seed')", [org, variantId, shop.locationId]);
  const fragile = (await pool.query("insert into base.cm__shipping_profiles (org_id, id, name) values ($1, gen_random_uuid(), 'Fragile') returning id", [org])).rows[0].id;
  await pool.query("insert into base.cm__shipping_profile_products (org_id, profile_id, product_id) values ($1, $2, $3)", [org, fragile, productId]);
  const standard = await rate("Standard", 600n, 0);
  const zone = randomUUIDv7();
  await db.insert(shippingZones).values({ orgId: org, id: zone, name: "Fragile", countries: ["CA"], profileId: fragile });
  const economy = await rate("Slow", 900n, 0, zone);
  const overnight = await rate("Overnight", 3000n, 1, zone);
  await deploy("fragile", [hide(economy), rename(overnight, "Padded")], true, economy);
  const lines = [{ variant: shop.A, quantity: 1 }, { variant: { gid: "gid://shopify/ProductVariant/31" }, quantity: 1 }];
  const cart = await newCart(shop, lines, [], "buyer@example.org", address);
  const id = cartGid(cart);
  const groups = (await read(id)).deliveryGroups.nodes;
  assert.equal(groups.length, 2);
  assert.deepEqual(groups[1].deliveryOptions, [{ handle: overnight, title: "Padded", estimatedCost: { amount: "30.0" } }]);
  assert.equal((await pick(id, groups[1].id, economy)).userErrors[0].code, "INVALID_DELIVERY_OPTION");
  assert.equal((await pick(id, groups[0].id, standard)).cart.cost.totalAmount.amount, "71.0");
  const pickup = await rate("Pickup", 0n, 0, null);
  const rule = await deploy("no-shipping", [hide(overnight)]);
  const fallback = (await read(id)).deliveryGroups.nodes;
  assert.equal(fallback.length, 1);
  assert.deepEqual(fallback[0].deliveryOptions.map((o: Json) => o.handle), [pickup]);
  const picked = await pick(id, fallback[0].id, pickup);
  assert.deepEqual(picked.userErrors, []);
  assert.equal(picked.cart.deliveryGroups.nodes[0].selectedDeliveryOption.handle, pickup);
  assert.equal(picked.cart.cost.totalAmount.amount, "35.0");
  await activate([rule], false);
  const restored = await read(id);
  assert.equal(restored.cost.totalAmount.amount, "35.0");
  assert.deepEqual(restored.deliveryGroups.nodes.flatMap((g: Json) => g.selectedDeliveryOption?.handle ?? []), [pickup]);
  const shipping = (await pick(id, groups[0].id, standard)).cart;
  assert.equal(shipping.cost.totalAmount.amount, "71.0");
  assert.deepEqual(shipping.deliveryGroups.nodes.flatMap((g: Json) => g.selectedDeliveryOption?.handle ?? []), [standard]);
  // A free alternative still receives the whole delivery allocation on its original price.
  const paidPickup = await rate("Remote pickup", 400n, 1, null);
  await db.insert(discountCodes).values({ orgId: org, id: randomUUIDv7(), code: "PICKUP",
    kind: "free_shipping", class: "shipping", maxShippingMinor: 400n });
  const second = await newCart(shop, lines, ["PICKUP"], "buyer@example.org", address);
  const secondId = cartGid(second);
  const alternatives = (await read(secondId)).deliveryGroups.nodes;
  const alternative = alternatives.find((g: Json) => g.deliveryOptions.some((o: Json) => o.handle === paidPickup));
  const free = (await pick(secondId, alternative.id, paidPickup)).cart;
  assert.equal(free.cost.totalAmount.amount, "35.0");
  assert.deepEqual(free.deliveryGroups.nodes.flatMap((g: Json) =>
    g.discountAllocations.map((a: Json) => [g.id, a.discountedAmount.amount])), [[alternative.id, "4.0"]]);

  const page = await withOrg(org, () => checkout.request(`/checkout/${cart.token}?key=${cart.key}`));
  assert.ok([200, 303].includes(page.status), await page.text());
  const [row] = await db.select().from(checkouts).where(eq(checkouts.orgId, org));
  assert.equal(row.shippingMinor, 3600n);
  assert.equal(row.totalMinor, 7100n);
  assert.equal(row.shippingOptions?.options[0].title, "Standard + Padded");
  assert.deepEqual(row.shippingOptions?.shipments?.map(s => s.selectedRateId), [standard, overnight]);
});
