// cartCreate, then cartLinesAdd with the first variant for sale, then the cart's checkoutUrl: where a storefront sends the buyer to pay.
// Run: node examples/storefront-graphql/cart-checkout.ts
import { CATALOG, storefront } from "./query.ts";
import type { Money, Product } from "./query.ts";

type UserError = { field: string[] | null; message: string };
type Cart = { id: string; checkoutUrl: string; totalQuantity: number; cost: { totalAmount: Money } };

const CART_FIELDS = "id checkoutUrl totalQuantity cost { totalAmount { amount currencyCode } }";

function check(errors: UserError[]) {
  if (errors.length) throw new Error(errors.map((e) => `${e.field?.join(".") ?? "cart"}: ${e.message}`).join("; "));
}

const { products } = await storefront<{ products: { nodes: Product[] } }>(CATALOG, { first: 20 });
const variant = products.nodes.flatMap((p) => p.variants.nodes.map((v) => ({ ...v, product: p.title }))).find((v) => v.availableForSale);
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
const { cart } = added.cartLinesAdd;
console.log(`cartLinesAdd   1 x ${variant.product} (${variant.title}), ${cart.totalQuantity} item(s), ${cart.cost.totalAmount.amount} ${cart.cost.totalAmount.currencyCode}`);
console.log(`checkoutUrl    ${cart.checkoutUrl}`);
