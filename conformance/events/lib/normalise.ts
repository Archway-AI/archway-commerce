// Volatile and secret values in a Shopify answer, replaced by placeholders before a fixture is written. conformance/events/lib/compare.ts
// understands the placeholders: it accepts any value of the right shape where one stands.
//   gid://shopify/Cart/<token>?key=<key>    -> gid://shopify/Cart/{{CART}}        (the key is a credential for that cart)
//   gid://shopify/CartLine/<id>?cart=<token>-> gid://shopify/CartLine/{{LINE}}
//   checkoutUrl                             -> {{CHECKOUT_URL}}
//   createdAt / updatedAt on a cart         -> {{TIMESTAMP}}
//   appliedGiftCards[].lastCharacters       -> {{GIFT_CARD_LAST_CHARACTERS}}
//   the gift card code, wherever it appears -> {{GIFT_CARD_CODE}}
// Everything else (product ids, handles, prices, cursors) is kept as Shopify answered. Cursors are compared by type only.
export type Secrets = string[];

export function normalise<T>(input: T, giftCardCode?: string): T {
  const code = giftCardCode ? new RegExp(giftCardCode.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi") : undefined;
  const walk = (v: unknown, key = "", parent?: Record<string, unknown>): unknown => {
    if (typeof v === "string") {
      if (v.startsWith("gid://shopify/Cart/")) return "gid://shopify/Cart/{{CART}}";
      if (v.startsWith("gid://shopify/CartLine/")) return "gid://shopify/CartLine/{{LINE}}";
      if (key === "checkoutUrl") return "{{CHECKOUT_URL}}";
      if (key === "lastCharacters") return "{{GIFT_CARD_LAST_CHARACTERS}}";
      if ((key === "createdAt" || key === "updatedAt") && parent && "checkoutUrl" in parent) return "{{TIMESTAMP}}";
      return code ? v.replace(code, "{{GIFT_CARD_CODE}}") : v;
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, walk(x, k, o)]));
    }
    return v;
  };
  return walk(input) as T;
}

// A fixture is committed, so it must not hold a credential. The check is on the written text.
export function assertNoSecrets(text: string, secrets: Secrets, label: string) {
  for (const s of secrets) if (s && text.toLowerCase().includes(s.toLowerCase())) throw new Error(`${label} would contain a secret value; refusing to write it`);
}
