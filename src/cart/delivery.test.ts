// The cart's pricing fields as the Storefront API answers them: gift cards, delivery groups and options, automatic discounts, sale prices.
// Through the real GraphQL route, on a real Postgres.
import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { discountCodes, scheduledPrices, shippingRates, shippingZones, shops } from "../db/schema.ts";
import { createApp } from "../server.ts";
import { fakeDeps, FakeStripe, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";

let token = "";
let counter = 0;

describe("cart pricing fields", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Awaited<ReturnType<typeof createApp>>;

  const FIELDS = `id lines(first: 10) { nodes { id quantity cost { amountPerQuantity { amount } compareAtAmountPerQuantity { amount } totalAmount { amount } }
      discountAllocations(lineLevelOnly: false) { __typename discountedAmount { amount } targetType ... on CartAutomaticDiscountAllocation { title } ... on CartCodeDiscountAllocation { code } } } }
    discountCodes { code applicable }
    discountApplications { __typename targetType allocationMethod ... on CartAutomaticDiscountApplication { title } ... on CartCodeDiscountApplication { code } }
    cost { subtotalAmount { amount } totalAmount { amount } }
    appliedGiftCards { id lastCharacters }
    delivery { addresses { id selected oneTimeUse address { ... on CartDeliveryAddress { countryCode provinceCode zip } } } }
    buyerIdentity { deliveryAddressPreferences { ... on MailingAddress { countryCode provinceCode country } } }
    deliveryGroups(first: 5) { nodes { groupType deliveryAddress { countryCode provinceCode } selectedDeliveryOption { handle }
      deliveryOptions { handle title deliveryMethodType estimatedCost { amount currencyCode } } cartLines(first: 10) { nodes { id } }
      discountAllocations { __typename discountedAmount { amount } targetType } } }`;
  const call = async (query: string, variables: Record<string, unknown> = {}) => {
    const res = await app.request("/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": token }, body: JSON.stringify({ query, variables }),
    });
    const json = (await res.json()) as { data?: any; errors?: unknown };
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    return json.data;
  };
  const create = async (input: Record<string, unknown>) => (await call(`mutation($input: CartInput!) { cartCreate(input: $input) { cart { ${FIELDS} } userErrors { field message code } } }`, { input })).cartCreate;
  const lineOf = (variant: { gid: string }, quantity = 1) => ({ merchandiseId: variant.gid, quantity });
  const zone = async (countries: string[]) => { const id = randomUUIDv7(); await t.db.insert(shippingZones).values({ orgId: shop.orgId, id, name: countries.join(), countries }); return id; };
  const rate = (zoneId: string | null, name: string, amountMinor: bigint) =>
    t.db.insert(shippingRates).values({ orgId: shop.orgId, id: randomUUIDv7(), zoneId, name, kind: zoneId ? "flat" : "pickup", amountMinor });

  before(async () => { t = await testDatabase("dlv"); });
  after(async () => { await t.drop(); });
  beforeEach(async () => {
    shop = await seedShop(t.db, { stockA: 5 });
    token = `storefront-token-for-delivery-tests-${++counter}`;
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(token).digest("hex") }).where(eq(shops.orgId, shop.orgId));
    app = await createApp(t.db, fakeDeps(new FakeStripe()));
  });

  test("a cart answers appliedGiftCards, delivery and deliveryGroups with no address: empty lists, never null", async () => {
    const { cart, userErrors } = await create({ lines: [lineOf(shop.A)] });
    assert.deepEqual(userErrors, []);
    assert.deepEqual(cart.appliedGiftCards, []);
    assert.deepEqual(cart.delivery, { addresses: [] });
    assert.deepEqual(cart.deliveryGroups, { nodes: [] });
    assert.deepEqual(cart.buyerIdentity.deliveryAddressPreferences, []);
  });

  test("with a delivery address the cart has one group with the zone's options, and nothing selected", async () => {
    const ca = await zone(["CA"]);
    await rate(ca, "Standard", 600n);
    await rate(ca, "Express", 1500n);
    await rate(null, "Pick up", 0n);
    const { cart } = await create({
      lines: [lineOf(shop.A, 2)],
      buyerIdentity: { deliveryAddressPreferences: [{ deliveryAddress: { country: "Canada", province: "ON", zip: "K1A 0B1" } }] },
    });
    assert.equal(cart.deliveryGroups.nodes.length, 1);
    const [group] = cart.deliveryGroups.nodes;
    assert.equal(group.groupType, "ONE_TIME_PURCHASE");
    assert.deepEqual(group.deliveryAddress, { countryCode: "CA", provinceCode: "ON" });
    assert.equal(group.selectedDeliveryOption, null);
    assert.deepEqual(group.deliveryOptions.map((o: any) => [o.title, o.deliveryMethodType, o.estimatedCost.amount]).sort(), [["Express", "SHIPPING", "15.0"], ["Pick up", "PICK_UP", "0.0"], ["Standard", "SHIPPING", "6.0"]]);
    assert.equal(group.cartLines.nodes.length, 1);
    assert.deepEqual(cart.delivery.addresses.map((a: any) => [a.selected, a.oneTimeUse, a.address]), [[true, false, { countryCode: "CA", provinceCode: "ON", zip: "K1A 0B1" }]]);
    assert.deepEqual(cart.buyerIdentity.deliveryAddressPreferences, [{ countryCode: "CA", provinceCode: "ON", country: "Canada" }]);
  });

  test("the destination picks the zone, and a cart with nothing to ship has no group", async () => {
    await rate(await zone(["CA"]), "Canada Post", 700n);
    await rate(await zone(["US"]), "USPS", 1200n);
    const us = await create({ lines: [lineOf(shop.A)], buyerIdentity: { deliveryAddressPreferences: [{ deliveryAddress: { country: "US" } }] } });
    assert.deepEqual(us.cart.deliveryGroups.nodes[0].deliveryOptions.map((o: any) => o.title), ["USPS"]);
    const { variants } = await import("../db/schema.ts");
    await t.db.update(variants).set({ requiresShipping: false }).where(eq(variants.id, shop.B.id));
    const digital = await create({ lines: [lineOf(shop.B)], buyerIdentity: { deliveryAddressPreferences: [{ deliveryAddress: { country: "US" } }] } });
    assert.deepEqual(digital.cart.deliveryGroups.nodes, []);
  });

  test("an address with no country is a user error, not a stored cart", async () => {
    const { cart, userErrors } = await create({ lines: [lineOf(shop.A)], buyerIdentity: { deliveryAddressPreferences: [{ deliveryAddress: { city: "Nowhere" } }] } });
    assert.equal(cart, null);
    assert.equal(userErrors[0].code, "ADDRESS_FIELD_IS_REQUIRED");
  });

  const pick = async (cartId: string, picks: { deliveryGroupId: string; deliveryOptionHandle: string }[]) => (await call(`mutation($cartId: ID!, $picks: [CartSelectedDeliveryOptionInput!]!) {
    cartSelectedDeliveryOptionsUpdate(cartId: $cartId, selectedDeliveryOptions: $picks) { cart { ${FIELDS} } userErrors { field message code } } }`, { cartId, picks })).cartSelectedDeliveryOptionsUpdate;

  test("cartSelectedDeliveryOptionsUpdate picks an option, keeps it on the cart, and puts its cost in the total; an unknown group or option is a user error", async () => {
    const ca = await zone(["CA"]);
    await rate(ca, "Standard", 600n);
    await rate(ca, "Express", 1500n);
    const { cart } = await create({ lines: [lineOf(shop.A)], buyerIdentity: { deliveryAddressPreferences: [{ deliveryAddress: { country: "CA" } }] } });
    assert.equal(cart.cost.totalAmount.amount, "20.0", "nothing picked yet: the items only");
    assert.equal(cart.deliveryGroups.nodes[0].selectedDeliveryOption, null, "nothing picked yet");
    const [group] = cart.deliveryGroups.nodes;
    const express = group.deliveryOptions.find((o: any) => o.title === "Express").handle;
    const groupId = (await call(`query($id: ID!) { cart(id: $id) { deliveryGroups(first: 5) { nodes { id } } } }`, { id: cart.id })).cart.deliveryGroups.nodes[0].id;
    const picked = await pick(cart.id, [{ deliveryGroupId: groupId, deliveryOptionHandle: express }]);
    assert.deepEqual(picked.userErrors, []);
    assert.equal(picked.cart.deliveryGroups.nodes[0].selectedDeliveryOption.handle, express);
    assert.equal(picked.cart.cost.totalAmount.amount, "35.0", "20.00 of items and 15.00 of Express");
    const read = (await call(`query($id: ID!) { cart(id: $id) { ${FIELDS} } }`, { id: cart.id })).cart;
    assert.equal(read.deliveryGroups.nodes[0].selectedDeliveryOption.handle, express, "the pick is stored");
    const wrongGroup = await pick(cart.id, [{ deliveryGroupId: "gid://shopify/CartDeliveryGroup/nope", deliveryOptionHandle: express }]);
    assert.deepEqual([wrongGroup.cart, wrongGroup.userErrors.map((e: any) => [e.code, e.field])], [null, [["INVALID_DELIVERY_GROUP", ["selectedDeliveryOptions", "0", "deliveryGroupId"]]]]);
    const wrongOption = await pick(cart.id, [{ deliveryGroupId: groupId, deliveryOptionHandle: "no-such-rate" }]);
    assert.deepEqual(wrongOption.userErrors.map((e: any) => e.code), ["INVALID_DELIVERY_OPTION"]);
  });

  test("a cart in two shipping profiles has a group per profile with its own lines and rates, and a pick per group sets the total", async () => {
    const org = shop.orgId;
    const productId = (await t.pool.query("insert into base.cm__products (org_id, id, legacy_id, handle, title) values ($1, gen_random_uuid(), 300, 'vase', 'Vase') returning id", [org])).rows[0].id;
    const variantId = (await t.pool.query("insert into base.cm__variants (org_id, id, legacy_id, product_id, title, position, price_minor, currency) values ($1, gen_random_uuid(), 31, $2, 'Default Title', 1, 1500, 'CAD') returning id", [org, productId])).rows[0].id;
    await t.pool.query("insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand) values ($1, $2, $3, 5)", [org, variantId, shop.locationId]);
    await t.pool.query("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, reason) values ($1, gen_random_uuid(), $2, $3, 5, 'seed')", [org, variantId, shop.locationId]);
    const fragile = (await t.pool.query("insert into base.cm__shipping_profiles (org_id, id, name) values ($1, gen_random_uuid(), 'Fragile') returning id", [org])).rows[0].id;
    await t.pool.query("insert into base.cm__shipping_profile_products (org_id, profile_id, product_id) values ($1, $2, $3)", [org, fragile, productId]);
    const general = await zone(["CA"]);
    await rate(general, "Standard", 600n);
    await rate(general, "Express", 1500n);
    const fragileZone = randomUUIDv7();
    await t.db.insert(shippingZones).values({ orgId: org, id: fragileZone, name: "CA fragile", countries: ["CA"], profileId: fragile });
    for (const [name, amount] of [["Standard", 900n], ["Overnight", 3000n]] as const) {
      await t.db.insert(shippingRates).values({ orgId: org, id: randomUUIDv7(), zoneId: fragileZone, name, kind: "flat", amountMinor: amount });
    }
    const { cart, userErrors } = await create({ lines: [lineOf(shop.A), { merchandiseId: "gid://shopify/ProductVariant/31", quantity: 1 }], buyerIdentity: { deliveryAddressPreferences: [{ deliveryAddress: { country: "CA" } }] } });
    assert.deepEqual(userErrors, []);
    const ids = (await call(`query($id: ID!) { cart(id: $id) { deliveryGroups(first: 5) { nodes { id } } } }`, { id: cart.id })).cart.deliveryGroups.nodes.map((g: any) => g.id);
    const groups = cart.deliveryGroups.nodes;
    const lineIds = cart.lines.nodes.map((l: any) => l.id);
    // A group's rates come in the engine's order (position, then id): rates of one position made in the same millisecond have no fixed order.
    const byTitle = (g: any, title: string) => g.deliveryOptions.find((o: any) => o.title === title);
    assert.deepEqual(groups.map((g: any) => [g.cartLines.nodes.map((l: any) => lineIds.indexOf(l.id)), g.deliveryOptions.map((o: any) => [o.title, o.estimatedCost.amount]).sort(), g.selectedDeliveryOption]), [
      [[lineIds.findIndex((_: any, i: number) => cart.lines.nodes[i].cost.amountPerQuantity.amount === "20.0")], [["Express", "15.0"], ["Standard", "6.0"]], null],
      [[lineIds.findIndex((_: any, i: number) => cart.lines.nodes[i].cost.amountPerQuantity.amount === "15.0")], [["Overnight", "30.0"], ["Standard", "9.0"]], null],
    ]);
    const express = byTitle(groups[0], "Express").handle, overnight = byTitle(groups[1], "Overnight").handle;
    const picked = await pick(cart.id, [
      { deliveryGroupId: ids[0], deliveryOptionHandle: express },
      { deliveryGroupId: ids[1], deliveryOptionHandle: overnight },
    ]);
    assert.deepEqual(picked.userErrors, []);
    assert.deepEqual(picked.cart.deliveryGroups.nodes.map((g: any) => g.selectedDeliveryOption.handle), [express, overnight]);
    assert.equal(picked.cart.cost.totalAmount.amount, "80.0", "35.00 of items, 15.00 Express and 30.00 Overnight");
    const crossed = await pick(cart.id, [{ deliveryGroupId: ids[0], deliveryOptionHandle: overnight }]);
    assert.deepEqual(crossed.userErrors.map((e: any) => e.code), ["INVALID_DELIVERY_OPTION"], "a group takes only its own rates");
  });

  test("a free-shipping code shows as a discount on the delivery group", async () => {
    await rate(await zone(["CA"]), "Standard", 600n);
    await t.db.insert(discountCodes).values({ orgId: shop.orgId, id: randomUUIDv7(), code: "SHIPFREE", kind: "free_shipping", class: "shipping" });
    const { cart } = await create({
      lines: [lineOf(shop.A)], discountCodes: ["SHIPFREE"],
      buyerIdentity: { deliveryAddressPreferences: [{ deliveryAddress: { country: "CA" } }] },
    });
    assert.deepEqual(cart.discountCodes, [{ code: "SHIPFREE", applicable: true }]);
    const [group] = cart.deliveryGroups.nodes;
    assert.deepEqual(group.deliveryOptions.map((o: any) => o.estimatedCost.amount), ["0.0"]);
    assert.deepEqual(group.discountAllocations.map((a: any) => [a.__typename, a.discountedAmount.amount, a.targetType]), [["CartCodeDiscountAllocation", "6.0", "SHIPPING_LINE"]]);
    assert.equal(cart.cost.totalAmount.amount, "20.0", "shipping is not part of the cart's cost");
  });

  test("an automatic discount is an automatic allocation and application; a sale price shows the list price as the compare-at price", async () => {
    await t.db.insert(discountCodes).values({ orgId: shop.orgId, id: randomUUIDv7(), method: "automatic", code: null, title: "Summer sale", kind: "percentage", percentOff: "10.00" });
    await t.db.insert(scheduledPrices).values({ orgId: shop.orgId, id: randomUUIDv7(), variantId: shop.A.id, priceMinor: 1500n, startsAt: new Date(Date.now() - 3_600_000) });
    const { cart } = await create({ lines: [lineOf(shop.A, 2)] });
    const [line] = cart.lines.nodes;
    assert.deepEqual([line.cost.amountPerQuantity.amount, line.cost.compareAtAmountPerQuantity.amount], ["15.0", "20.0"]);
    // 2 x 15.00 = 30.00, 10% off = 3.00.
    assert.deepEqual([cart.cost.subtotalAmount.amount, cart.cost.totalAmount.amount], ["30.0", "27.0"]);
    assert.deepEqual(line.discountAllocations.map((a: any) => [a.__typename, a.title, a.discountedAmount.amount]), [["CartAutomaticDiscountAllocation", "Summer sale", "3.0"]]);
    assert.deepEqual(cart.discountApplications.map((a: any) => [a.__typename, a.title]), [["CartAutomaticDiscountApplication", "Summer sale"]]);
    assert.deepEqual(cart.discountCodes, [], "an automatic discount is not a code");
  });
});
