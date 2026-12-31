// Storefront cart parity tests:
// 1. CartLine.merchandise and lineComponents[].merchandise honor the cart's resolved market currency/pricing even when @inContext differs.
// 2. ComponentizableCartLine.lineComponents[].merchandise returns a complete ProductVariant fallback when a component product is unpublished.
// 3. presentCart caps applied gift cards at gift-card-eligible totals (excluding gift-card products) even before shipping is picked.
// 4. Lazy Intl.DisplayNames initialization in cart/resolvers.ts and catalog/locations.ts resolves country names without eager startup cost.
import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { execFileSync } from "node:child_process";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { fakeDeps, FakeStripe, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import {
  bundleComponents,
  exchangeRates,
  inventoryLevels,
  marketCountries,
  marketPrices,
  markets,
  products,
  shippingRates,
  shippingZones,
  shops,
  variants,
} from "../db/schema.ts";
import { gid } from "../format.ts";
import { codeHash, issueGiftCard } from "../giftcards/store.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";

const TOKEN = "storefront-token-cart-parity";

describe("Storefront cart market pricing, unpublished components, and gift-card cap", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Awaited<ReturnType<typeof createApp>>;
  let restoreLog: () => void;

  const call = async <T>(query: string, variables: Record<string, unknown> = {}): Promise<T> => {
    const res = await app.request("/api/2026-10/graphql.json", {
      method: "POST",
      headers: { "content-type": "application/json", "x-shopify-storefront-access-token": TOKEN },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { data?: T; errors?: unknown };
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    return json.data as T;
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("cart_parity");
    shop = await seedShop(t.db, { stockA: 10, stockB: 10 });
    await t.db.update(shops)
      .set({ currency: "USD", country: "US", storefrontTokenSha256: createHash("sha256").update(TOKEN).digest("hex") })
      .where(eq(shops.orgId, shop.orgId));
    await t.db.update(variants).set({ currency: "USD", compareAtMinor: 2500n }).where(eq(variants.id, shop.A.id));
    await t.db.update(variants).set({ currency: "USD", compareAtMinor: 1500n }).where(eq(variants.id, shop.B.id));
    app = await createApp(t.db, fakeDeps(new FakeStripe()));
  });

  after(async () => {
    restoreLog();
    await t.drop();
  });

  test("CartLine.merchandise and lineComponents[].merchandise use the cart's resolved market currency when @inContext differs", async () => {
    const usMarketId = randomUUIDv7();
    const caMarketId = randomUUIDv7();
    await t.db.insert(markets).values([
      { orgId: shop.orgId, id: usMarketId, legacyId: 1n, handle: "us", name: "United States", currency: "USD", isPrimary: true, rounding: "none" },
      { orgId: shop.orgId, id: caMarketId, legacyId: 2n, handle: "ca", name: "Canada", currency: "CAD", isPrimary: false, rounding: "none" },
    ]);
    await t.db.insert(marketCountries).values([
      { orgId: shop.orgId, country: "US", marketId: usMarketId },
      { orgId: shop.orgId, country: "CA", marketId: caMarketId },
    ]);
    await t.db.insert(exchangeRates).values({
      orgId: shop.orgId, id: randomUUIDv7(), baseCurrency: "USD", quoteCurrency: "CAD", rate: "1.5000000000", source: "test", fetchedAt: new Date(),
    });

    // Fixed bundle product containing shop.B (fixed CAD market price 18.00) and a second component (FX-converted)
    const past = new Date("2025-01-01T00:00:00Z");
    const bundleProdId = randomUUIDv7();
    const bundleVarId = randomUUIDv7();
    await t.db.insert(products).values({
      orgId: shop.orgId, id: bundleProdId, legacyId: 4001n, handle: "starter-kit", title: "Starter Kit", status: "active", publishedAt: past,
    });
    await t.db.insert(variants).values({
      orgId: shop.orgId, id: bundleVarId, legacyId: 4101n, productId: bundleProdId, title: "Kit",
      position: 1, priceMinor: 3000n, compareAtMinor: 4000n, currency: "USD", inventoryTracked: true, inventoryPolicy: "deny",
    });
    await t.db.insert(bundleComponents).values([
      { orgId: shop.orgId, bundleVariantId: bundleVarId, componentVariantId: shop.B.id, quantity: 1, position: 0 },
    ]);
    await t.db.insert(marketPrices).values({
      orgId: shop.orgId, marketId: caMarketId, variantId: shop.B.id, priceMinor: 1800n, compareAtMinor: 2200n,
    });

    const createdCa = await call<{ cartCreate: { cart: { id: string } } }>(
      `mutation($input: CartInput!) { cartCreate(input: $input) { cart { id } userErrors { message } } }`,
      {
        input: {
          buyerIdentity: { countryCode: "CA" },
          lines: [
            { merchandiseId: shop.A.gid, quantity: 1 },
            { merchandiseId: gid("ProductVariant", 4101n), quantity: 1 },
          ],
        },
      },
    );
    const caCartId = createdCa.cartCreate.cart.id;

    // Query CA cart under @inContext(country: US): merchandise prices MUST reflect CAD (cart market), not USD (@inContext)!
    const readUnderUs = await call<{
      cart: {
        cost: { subtotalAmount: { amount: string; currencyCode: string } };
        lines: {
          nodes: {
            __typename: string;
            merchandise: {
              price: { amount: string; currencyCode: string };
              compareAtPrice: { amount: string; currencyCode: string } | null;
            };
            lineComponents?: {
              merchandise: {
                price: { amount: string; currencyCode: string };
                compareAtPrice: { amount: string; currencyCode: string } | null;
              };
            }[];
          }[];
        };
      };
    }>(
      `query($id: ID!) @inContext(country: US) {
        cart(id: $id) {
          cost { subtotalAmount { amount currencyCode } }
          lines(first: 10) {
            nodes {
              __typename
              merchandise {
                ... on ProductVariant {
                  price { amount currencyCode }
                  compareAtPrice { amount currencyCode }
                }
              }
              ... on ComponentizableCartLine {
                lineComponents {
                  merchandise {
                    ... on ProductVariant {
                      price { amount currencyCode }
                      compareAtPrice { amount currencyCode }
                    }
                  }
                }
              }
            }
          }
        }
      }`,
      { id: caCartId },
    );

    assert.equal(readUnderUs.cart.cost.subtotalAmount.currencyCode, "CAD");
    const regularLine = readUnderUs.cart.lines.nodes.find((n) => n.__typename === "CartLine")!;
    const bundleLine = readUnderUs.cart.lines.nodes.find((n) => n.__typename === "ComponentizableCartLine")!;
    // shop.A: $20 USD * 1.5 = 30.0 CAD; compareAt $25 USD * 1.5 = 37.5 CAD
    assert.deepEqual(regularLine.merchandise.price, { amount: "30.0", currencyCode: "CAD" });
    assert.deepEqual(regularLine.merchandise.compareAtPrice, { amount: "37.5", currencyCode: "CAD" });
    // bundle: $30 USD * 1.5 = 45.0 CAD; compareAt $40 USD * 1.5 = 60.0 CAD
    assert.deepEqual(bundleLine.merchandise.price, { amount: "45.0", currencyCode: "CAD" });
    assert.deepEqual(bundleLine.merchandise.compareAtPrice, { amount: "60.0", currencyCode: "CAD" });
    // bundle component shop.B: fixed CAD market override 18.0 CAD / compareAt 22.0 CAD
    assert.deepEqual(bundleLine.lineComponents![0].merchandise.price, { amount: "18.0", currencyCode: "CAD" });
    assert.deepEqual(bundleLine.lineComponents![0].merchandise.compareAtPrice, { amount: "22.0", currencyCode: "CAD" });

    // Reverse direction: US cart queried under @inContext(country: CA) MUST still render USD (cart currency), not CAD.
    const createdUs = await call<{ cartCreate: { cart: { id: string } } }>(
      `mutation($input: CartInput!) { cartCreate(input: $input) { cart { id } } }`,
      { input: { buyerIdentity: { countryCode: "US" }, lines: [{ merchandiseId: shop.A.gid, quantity: 1 }] } },
    );
    const readUnderCa = await call<{
      cart: {
        lines: {
          nodes: {
            merchandise: {
              price: { amount: string; currencyCode: string };
              compareAtPrice: { amount: string; currencyCode: string } | null;
            };
          }[];
        };
      };
    }>(
      `query($id: ID!) @inContext(country: CA) {
        cart(id: $id) {
          lines(first: 10) {
            nodes {
              merchandise {
                ... on ProductVariant {
                  price { amount currencyCode }
                  compareAtPrice { amount currencyCode }
                }
              }
            }
          }
        }
      }`,
      { id: createdUs.cartCreate.cart.id },
    );
    assert.deepEqual(readUnderCa.cart.lines.nodes[0].merchandise.price, { amount: "20.0", currencyCode: "USD" });
    assert.deepEqual(readUnderCa.cart.lines.nodes[0].merchandise.compareAtPrice, { amount: "25.0", currencyCode: "USD" });
  });

  test("ComponentizableCartLine.lineComponents[].merchandise resolves complete fallback without crashing when a component is unpublished", async () => {
    const past = new Date("2025-01-01T00:00:00Z");
    const compProdId = randomUUIDv7();
    const compVarId = randomUUIDv7();
    const bundleProdId = randomUUIDv7();
    const bundleVarId = randomUUIDv7();
    await t.db.insert(products).values([
      { orgId: shop.orgId, id: compProdId, legacyId: 4201n, handle: "drafted-comp", title: "Drafted Component", vendor: "Maker", productType: "Part", status: "active", publishedAt: past },
      { orgId: shop.orgId, id: bundleProdId, legacyId: 4202n, handle: "bundle-with-draft", title: "Bundle With Draft", vendor: "Maker", productType: "Kit", status: "active", publishedAt: past },
    ]);
    await t.db.insert(variants).values([
      { orgId: shop.orgId, id: compVarId, legacyId: 4301n, productId: compProdId, title: "Part One", sku: "PART-1", position: 1, priceMinor: 1200n, currency: "USD", inventoryTracked: true, inventoryPolicy: "deny" },
      { orgId: shop.orgId, id: bundleVarId, legacyId: 4302n, productId: bundleProdId, title: "Bundle", sku: "BND-1", position: 1, priceMinor: 2500n, currency: "USD", inventoryTracked: true, inventoryPolicy: "deny" },
    ]);
    await t.db.insert(inventoryLevels).values([
      { orgId: shop.orgId, variantId: compVarId, locationId: shop.locationId, onHand: 5, committed: 0, reserved: 0 },
    ]);
    await t.db.insert(bundleComponents).values([
      { orgId: shop.orgId, bundleVariantId: bundleVarId, componentVariantId: compVarId, quantity: 2, position: 0 },
    ]);

    const created = await call<{ cartCreate: { cart: { id: string } } }>(
      `mutation($input: CartInput!) { cartCreate(input: $input) { cart { id } } }`,
      { input: { buyerIdentity: { countryCode: "US" }, lines: [{ merchandiseId: gid("ProductVariant", 4302n), quantity: 1 }] } },
    );

    // Unpublish the component product after the bundle is already in the cart
    await t.db.update(products).set({ status: "draft" }).where(eq(products.id, compProdId));

    const res = await call<{
      cart: {
        lines: {
          nodes: {
            lineComponents: {
              quantity: number;
              merchandise: {
                id: string;
                title: string;
                sku: string | null;
                availableForSale: boolean;
                requiresComponents: boolean;
                price: { amount: string; currencyCode: string };
                compareAtPrice: { amount: string; currencyCode: string } | null;
                image: { url: string } | null;
                selectedOptions: { name: string; value: string }[];
                product: { id: string; handle: string; title: string; tags: string[] };
              };
            }[];
          }[];
        };
      };
    }>(
      `query($id: ID!) {
        cart(id: $id) {
          lines(first: 10) {
            nodes {
              ... on ComponentizableCartLine {
                lineComponents {
                  quantity
                  merchandise {
                    ... on ProductVariant {
                      id title sku availableForSale requiresComponents
                      price { amount currencyCode }
                      compareAtPrice { amount currencyCode }
                      image { url }
                      selectedOptions { name value }
                      product { id handle title tags }
                    }
                  }
                }
              }
            }
          }
        }
      }`,
      { id: created.cartCreate.cart.id },
    );

    const comp = res.cart.lines.nodes[0].lineComponents[0];
    assert.equal(comp.quantity, 2);
    assert.deepEqual(comp.merchandise, {
      id: gid("ProductVariant", 4301n),
      title: "Part One",
      sku: "PART-1",
      availableForSale: false,
      requiresComponents: false,
      price: { amount: "12.0", currencyCode: "USD" },
      compareAtPrice: null,
      image: null,
      selectedOptions: [],
      product: { id: gid("Product", 4201n), handle: "drafted-comp", title: "Drafted Component", tags: [] },
    });
  });

  test("presentCart caps applied gift cards at gift-card-eligible total when shipping is unpicked", async () => {
    const past = new Date("2025-01-01T00:00:00Z");
    const gcProdId = randomUUIDv7();
    const gcVarId = randomUUIDv7();
    await t.db.insert(products).values({
      orgId: shop.orgId, id: gcProdId, legacyId: 4401n, handle: "store-gift-card", title: "Store Gift Card",
      isGiftCard: true, status: "active", publishedAt: past,
    });
    await t.db.insert(variants).values({
      orgId: shop.orgId, id: gcVarId, legacyId: 4501n, productId: gcProdId, title: "$50",
      position: 1, priceMinor: 5000n, currency: "USD", inventoryTracked: false, requiresShipping: false,
    });
    const zoneId = randomUUIDv7();
    await t.db.insert(shippingZones).values({ orgId: shop.orgId, id: zoneId, name: "US Zone", countries: ["US"] });
    await t.db.insert(shippingRates).values({
      orgId: shop.orgId, id: randomUUIDv7(), zoneId, name: "Standard", kind: "flat", amountMinor: 1000n,
    });
    const rawCode = "GIFTUNITTEST0001";
    await withTx(t.db, (tx) => issueGiftCard(tx, shop.orgId, {
      initialMinor: 10000, currency: "USD", codeSha256: codeHash(rawCode), lastCharacters: "0001", expiresAt: null, note: null,
    }, "test", randomUUIDv7()));

    const CART_Q = `
      id
      cost { subtotalAmount { amount currencyCode } totalAmount { amount currencyCode } }
      appliedGiftCards { amountUsed { amount currencyCode } balance { amount currencyCode } }
      buyerIdentity { deliveryAddressPreferences { ... on MailingAddress { country countryCode } } }
      deliveryGroups(first: 5) { nodes { id selectedDeliveryOption { handle } deliveryOptions { handle title estimatedCost { amount } } } }
    `;

    // Cart has $20 physical item + $50 gift-card product + US delivery address ($10 shipping NOT yet picked) + $100 gift card.
    const created = await call<{
      cartCreate: {
        cart: {
          id: string;
          cost: { subtotalAmount: { amount: string; currencyCode: string }; totalAmount: { amount: string; currencyCode: string } };
          appliedGiftCards: { amountUsed: { amount: string; currencyCode: string }; balance: { amount: string; currencyCode: string } }[];
          buyerIdentity: { deliveryAddressPreferences: { country: string; countryCode: string }[] };
          deliveryGroups: { nodes: { id: string; selectedDeliveryOption: { handle: string } | null; deliveryOptions: { handle: string; title: string; estimatedCost: { amount: string } }[] }[] };
        };
        userErrors: unknown[];
      };
    }>(
      `mutation($input: CartInput!) { cartCreate(input: $input) { cart { ${CART_Q} } userErrors { field message code } } }`,
      {
        input: {
          buyerIdentity: { countryCode: "US", deliveryAddressPreferences: [{ deliveryAddress: { country: "US" } }] },
          lines: [
            { merchandiseId: shop.A.gid, quantity: 1 },
            { merchandiseId: gid("ProductVariant", 4501n), quantity: 1 },
          ],
          giftCardCodes: [rawCode],
        },
      },
    );
    assert.deepEqual(created.cartCreate.userErrors, []);
    const cart = created.cartCreate.cart;
    // Lazy Intl.DisplayNames check on cart address presentation
    assert.deepEqual(cart.buyerIdentity.deliveryAddressPreferences, [{ country: "United States", countryCode: "US" }]);
    // Shipping is unpicked: gift card can pay at most $20 (the non-gift-card item), never toward the $50 gift-card product!
    assert.equal(cart.deliveryGroups.nodes[0].selectedDeliveryOption, null);
    assert.deepEqual(cart.cost.subtotalAmount, { amount: "70.0", currencyCode: "USD" });
    assert.deepEqual(cart.cost.totalAmount, { amount: "50.0", currencyCode: "USD" });
    assert.deepEqual(cart.appliedGiftCards, [{
      amountUsed: { amount: "20.0", currencyCode: "USD" },
      balance: { amount: "80.0", currencyCode: "USD" },
    }]);

    // Once $10 shipping is picked, gift card covers $20 item + $10 shipping = $30, leaving $50 (the gift-card product).
    const group = cart.deliveryGroups.nodes[0];
    const picked = await call<{
      cartSelectedDeliveryOptionsUpdate: {
        cart: {
          cost: { totalAmount: { amount: string; currencyCode: string } };
          appliedGiftCards: { amountUsed: { amount: string; currencyCode: string }; balance: { amount: string; currencyCode: string } }[];
        };
        userErrors: unknown[];
      };
    }>(
      `mutation($cartId: ID!, $picks: [CartSelectedDeliveryOptionInput!]!) {
        cartSelectedDeliveryOptionsUpdate(cartId: $cartId, selectedDeliveryOptions: $picks) {
          cart { ${CART_Q} } userErrors { message }
        }
      }`,
      { cartId: cart.id, picks: [{ deliveryGroupId: group.id, deliveryOptionHandle: group.deliveryOptions[0].handle }] },
    );
    assert.deepEqual(picked.cartSelectedDeliveryOptionsUpdate.userErrors, []);
    assert.deepEqual(picked.cartSelectedDeliveryOptionsUpdate.cart.cost.totalAmount, { amount: "50.0", currencyCode: "USD" });
    assert.deepEqual(picked.cartSelectedDeliveryOptionsUpdate.cart.appliedGiftCards, [{
      amountUsed: { amount: "30.0", currencyCode: "USD" },
      balance: { amount: "70.0", currencyCode: "USD" },
    }]);
  });

  test("locations.ts and cart/resolvers.ts do not eagerly instantiate Intl.DisplayNames at module import time", () => {
    const out = execFileSync(process.execPath, [
      "--input-type=module",
      "-e",
      `const stacks = [];
       const Orig = Intl.DisplayNames;
       Intl.DisplayNames = new Proxy(Orig, {
         construct(target, args, newTarget) {
           stacks.push(new Error().stack ?? "");
           return Reflect.construct(target, args, newTarget);
         },
       });
       await import("./src/catalog/locations.ts");
       await import("./src/cart/resolvers.ts");
       process.stdout.write(JSON.stringify(stacks));`,
    ], { cwd: process.cwd(), encoding: "utf8" });
    const stacks = JSON.parse(out) as string[];
    assert.equal(
      stacks.some((s) => /catalog\/locations\.ts|cart\/resolvers\.ts/.test(s)),
      false,
      `unexpected eager Intl.DisplayNames in locations.ts or cart/resolvers.ts:\n${stacks.join("\n---\n")}`,
    );
  });
});
