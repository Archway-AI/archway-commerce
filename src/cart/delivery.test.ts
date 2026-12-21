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
