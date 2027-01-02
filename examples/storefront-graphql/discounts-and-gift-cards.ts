// Zero-dependency Storefront GraphQL example: cartCreate -> cartDiscountCodesUpdate (WELCOME10) -> cartGiftCardCodesUpdate (DEMO-GIFT-CARD-2026).
// Run: node examples/storefront-graphql/discounts-and-gift-cards.ts

const DEFAULT_API_URL = "http://127.0.0.1:4318";
const DEFAULT_STOREFRONT_TOKEN = "prototype-not-a-secret";
const API_VERSION = "2026-10";

export type Money = { amount: string; currencyCode: string };
export type UserError = { field: string[] | null; message: string };
export type DiscountCodeState = { code: string; applicable: boolean };
export type AppliedGiftCard = {
  id: string;
  lastCharacters: string;
  amountUsed: Money;
  balance: Money;
};
export type CartSummary = {
  id: string;
  checkoutUrl: string;
  totalQuantity: number;
  cost: { subtotalAmount: Money; totalAmount: Money };
  discountCodes: DiscountCodeState[];
  appliedGiftCards: AppliedGiftCard[];
};

export type ExampleOptions = {
  apiUrl?: string;
  storefrontToken?: string;
  variantId?: string;
  discountCode?: string;
  giftCardCode?: string;
  fetch?: typeof fetch;
};

export type ExampleResult = {
  cartId: string;
  variantId: string;
  discountCodes: DiscountCodeState[];
  appliedGiftCards: AppliedGiftCard[];
  subtotalAmount: Money;
  totalAmount: Money;
  checkoutUrl: string;
};

const CART_FIELDS = `
  id
  checkoutUrl
  totalQuantity
  cost {
    subtotalAmount { amount currencyCode }
    totalAmount { amount currencyCode }
  }
  discountCodes { code applicable }
  appliedGiftCards {
    id
    lastCharacters
    amountUsed { amount currencyCode }
    balance { amount currencyCode }
  }
`;

const CATALOG_QUERY = `query AvailableVariants($first: Int!) {
  products(first: $first) {
    nodes {
      title
      variants(first: 3) {
        nodes { id title availableForSale price { amount currencyCode } }
      }
    }
  }
}`;

const CART_CREATE_MUTATION = `mutation CartCreate($input: CartInput!) {
  cartCreate(input: $input) {
    cart { ${CART_FIELDS} }
    userErrors { field message }
  }
}`;

const CART_DISCOUNT_UPDATE_MUTATION = `mutation CartDiscountCodesUpdate($cartId: ID!, $discountCodes: [String!]!) {
  cartDiscountCodesUpdate(cartId: $cartId, discountCodes: $discountCodes) {
    cart { ${CART_FIELDS} }
    userErrors { field message }
  }
}`;

const CART_GIFT_CARD_UPDATE_MUTATION = `mutation CartGiftCardCodesUpdate($cartId: ID!, $giftCardCodes: [String!]!) {
  cartGiftCardCodesUpdate(cartId: $cartId, giftCardCodes: $giftCardCodes) {
    cart { ${CART_FIELDS} }
    userErrors { field message }
  }
}`;

function assertNoUserErrors(step: string, errors: UserError[]): void {
  if (errors.length) {
    throw new Error(`${step} failed: ${errors.map((e) => `${e.field?.join(".") ?? "cart"}: ${e.message}`).join("; ")}`);
  }
}

export async function runDiscountsAndGiftCardsExample(opts: ExampleOptions = {}): Promise<ExampleResult> {
  const apiUrl = (opts.apiUrl ?? process.env.ARCHWAY_API_URL ?? DEFAULT_API_URL).replace(/\/+$/, "");
  const token = opts.storefrontToken ?? process.env.ARCHWAY_STOREFRONT_TOKEN ?? DEFAULT_STOREFRONT_TOKEN;
  const discountCode = opts.discountCode ?? "WELCOME10";
  const giftCardCode = opts.giftCardCode ?? "DEMO-GIFT-CARD-2026";
  const doFetch = opts.fetch ?? fetch;

  async function graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const res = await doFetch(`${apiUrl}/api/${API_VERSION}/graphql.json`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-shopify-storefront-access-token": token,
      },
      body: JSON.stringify({ query, variables }),
    });
    const body = (await res.json().catch(() => ({}))) as { data?: T; errors?: { message: string }[]; error?: string };
    const detail = body.errors?.length ? body.errors.map((e) => e.message).join("; ") : (body.error ?? "no data");
    if (!res.ok || body.errors?.length || !body.data) {
      throw new Error(`Storefront API answered ${res.status}: ${detail}`);
    }
    return body.data;
  }

  let variantId = opts.variantId;
  if (!variantId) {
    const catalog = await graphql<{
      products: { nodes: { title: string; variants: { nodes: { id: string; availableForSale: boolean; price: Money }[] } }[] };
    }>(CATALOG_QUERY, { first: 20 });
    const available = catalog.products.nodes.flatMap((p) => p.variants.nodes).filter((v) => v.availableForSale);
    const chosen = available.find((v) => Number(v.price.amount) > 0 && Number(v.price.amount) <= 85) ?? available[0];
    if (!chosen) throw new Error("No available variant found; seed the demo shop first (pnpm seed)");
    variantId = chosen.id;
  }

  const created = await graphql<{ cartCreate: { cart: CartSummary | null; userErrors: UserError[] } }>(CART_CREATE_MUTATION, {
    input: { lines: [{ merchandiseId: variantId, quantity: 1 }] },
  });
  assertNoUserErrors("cartCreate", created.cartCreate.userErrors);
  if (!created.cartCreate.cart) throw new Error("cartCreate returned no cart");

  const discounted = await graphql<{ cartDiscountCodesUpdate: { cart: CartSummary | null; userErrors: UserError[] } }>(
    CART_DISCOUNT_UPDATE_MUTATION,
    { cartId: created.cartCreate.cart.id, discountCodes: [discountCode] },
  );
  assertNoUserErrors("cartDiscountCodesUpdate", discounted.cartDiscountCodesUpdate.userErrors);
  if (!discounted.cartDiscountCodesUpdate.cart) throw new Error("cartDiscountCodesUpdate returned no cart");

  const gifted = await graphql<{ cartGiftCardCodesUpdate: { cart: CartSummary | null; userErrors: UserError[] } }>(
    CART_GIFT_CARD_UPDATE_MUTATION,
    { cartId: discounted.cartDiscountCodesUpdate.cart.id, giftCardCodes: [giftCardCode] },
  );
  assertNoUserErrors("cartGiftCardCodesUpdate", gifted.cartGiftCardCodesUpdate.userErrors);
  if (!gifted.cartGiftCardCodesUpdate.cart) throw new Error("cartGiftCardCodesUpdate returned no cart");

  const cart = gifted.cartGiftCardCodesUpdate.cart;
  return {
    cartId: cart.id,
    variantId,
    discountCodes: cart.discountCodes,
    appliedGiftCards: cart.appliedGiftCards,
    subtotalAmount: cart.cost.subtotalAmount,
    totalAmount: cart.cost.totalAmount,
    checkoutUrl: cart.checkoutUrl,
  };
}

if (import.meta.main) {
  const result = await runDiscountsAndGiftCardsExample();
  const discounts = result.discountCodes.map((d) => `${d.code} (${d.applicable ? "applicable" : "not applicable"})`).join(", ") || "none";
  const cards = result.appliedGiftCards.map((g) => `••••${g.lastCharacters} (-${g.amountUsed.amount} ${g.amountUsed.currencyCode})`).join(", ") || "none";
  console.log(`cartCreate               ${result.cartId}`);
  console.log(`cartDiscountCodesUpdate  ${discounts}`);
  console.log(`cartGiftCardCodesUpdate  ${cards}`);
  console.log(`totals                   subtotal ${result.subtotalAmount.amount} ${result.subtotalAmount.currencyCode}, due ${result.totalAmount.amount} ${result.totalAmount.currencyCode}`);
  console.log(`checkoutUrl              ${result.checkoutUrl}`);
}
