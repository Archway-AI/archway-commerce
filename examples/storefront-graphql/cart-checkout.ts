// cartCreate, then cartLinesAdd with the first variant for sale, then the cart's checkoutUrl: where a storefront sends the buyer to pay.
// Run: node examples/storefront-graphql/cart-checkout.ts
// Zero-key $0 checkout: node examples/storefront-graphql/cart-checkout.ts --demo-gift-card
import { CATALOG, storefront } from "./query.ts";
import type { Money, Product } from "./query.ts";

type UserError = { field: string[] | null; message: string };
type Cart = { id: string; checkoutUrl: string; totalQuantity: number; cost: { totalAmount: Money } };

const CART_FIELDS = "id checkoutUrl totalQuantity cost { totalAmount { amount currencyCode } }";
const USE_DEMO_GIFT_CARD = process.argv.includes("--demo-gift-card");
const CATALOG_WITH_SHOP = `query CatalogWithCountry($first: Int!) {
  shop { name paymentSettings { countryCode } }
  products(first: $first) {
    nodes { id title handle variants(first: 3) { nodes { id title availableForSale price { amount currencyCode } } } }
  }
}`;

function check(errors: UserError[]) {
  if (errors.length) throw new Error(errors.map((e) => `${e.field?.join(".") ?? "cart"}: ${e.message}`).join("; "));
}

const data = await storefront<{
  shop?: { paymentSettings?: { countryCode?: string | null } | null };
  products: { nodes: Product[] };
}>(USE_DEMO_GIFT_CARD ? CATALOG_WITH_SHOP : CATALOG, { first: 20 });

const available = data.products.nodes
  .flatMap((p) => p.variants.nodes.map((v) => ({ ...v, product: p.title })))
  .filter((v) => v.availableForSale);
const variant = USE_DEMO_GIFT_CARD
  ? (available.find((v) => Number(v.price.amount) > 0 && Number(v.price.amount) <= 85) ?? available[0])
  : available[0];
if (!variant) throw new Error("No variant is for sale: seed the shop first (pnpm seed)");

const created = await storefront<{ cartCreate: { cart: Cart; userErrors: UserError[] } }>(
  `mutation { cartCreate(input: {}) { cart { ${CART_FIELDS} } userErrors { field message } } }`,
);
check(created.cartCreate.userErrors);
console.log(`cartCreate     ${created.cartCreate.cart.id}`);

const added = await storefront<{ cartLinesAdd: { cart: Cart; userErrors: UserError[] } }>(
  `mutation Add($cartId: ID!, $lines: [CartLineInput!]!) { cartLinesAdd(cartId: $cartId, lines: $lines) { cart { ${CART_FIELDS} } userErrors { field message } } }`,
  { cartId: created.cartCreate.cart.id, lines: [{ merchandiseId: variant.id, quantity: 1 }] },
);
check(added.cartLinesAdd.userErrors);
let cart = added.cartLinesAdd.cart;
console.log(`cartLinesAdd   1 x ${variant.product} (${variant.title}), ${cart.totalQuantity} item(s), ${cart.cost.totalAmount.amount} ${cart.cost.totalAmount.currencyCode}`);

if (USE_DEMO_GIFT_CARD) {
  const discounted = await storefront<{ cartDiscountCodesUpdate: { cart: Cart; userErrors: UserError[] } }>(
    `mutation Discount($cartId: ID!, $discountCodes: [String!]!) { cartDiscountCodesUpdate(cartId: $cartId, discountCodes: $discountCodes) { cart { ${CART_FIELDS} } userErrors { field message } } }`,
    { cartId: cart.id, discountCodes: ["WELCOME10"] },
  );
  check(discounted.cartDiscountCodesUpdate.userErrors);

  const gifted = await storefront<{ cartGiftCardCodesUpdate: { cart: Cart; userErrors: UserError[] } }>(
    `mutation GiftCard($cartId: ID!, $giftCardCodes: [String!]!) { cartGiftCardCodesUpdate(cartId: $cartId, giftCardCodes: $giftCardCodes) { cart { ${CART_FIELDS} } userErrors { field message } } }`,
    { cartId: cart.id, giftCardCodes: ["DEMO-GIFT-CARD-2026"] },
  );
  check(gifted.cartGiftCardCodesUpdate.userErrors);

  const countryCode = data.shop?.paymentSettings?.countryCode?.trim().toUpperCase() || "CA";
  const deliveryAddress = countryCode === "US"
    ? { firstName: "Demo", lastName: "Shopper", address1: "123 Main St", city: "San Francisco", province: "CA", country: "US", zip: "94105" }
    : countryCode === "CA"
      ? { firstName: "Demo", lastName: "Shopper", address1: "150 Elgin St", city: "Ottawa", province: "ON", country: "CA", zip: "K2P 1L4" }
      : { firstName: "Demo", lastName: "Shopper", address1: "123 Demo St", city: "Demo City", country: countryCode, zip: "10001" };
  const identified = await storefront<{ cartBuyerIdentityUpdate: { cart: Cart; userErrors: UserError[] } }>(
    `mutation Buyer($cartId: ID!, $buyerIdentity: CartBuyerIdentityInput!) { cartBuyerIdentityUpdate(cartId: $cartId, buyerIdentity: $buyerIdentity) { cart { ${CART_FIELDS} } userErrors { field message } } }`,
    {
      cartId: cart.id,
      buyerIdentity: {
        email: "demo@example.com",
        countryCode,
        deliveryAddressPreferences: [{ deliveryAddress }],
      },
    },
  );
  check(identified.cartBuyerIdentityUpdate.userErrors);
  cart = identified.cartBuyerIdentityUpdate.cart;
  console.log(`demoGiftCard   WELCOME10 + DEMO-GIFT-CARD-2026 applied, due ${cart.cost.totalAmount.amount} ${cart.cost.totalAmount.currencyCode}`);
}

console.log(`checkoutUrl    ${cart.checkoutUrl}`);
if (!USE_DEMO_GIFT_CARD) {
  console.log("Tip: run 'node examples/tour.ts' to apply DEMO-GIFT-CARD-2026 and complete a $0 order without Stripe keys.");
}
