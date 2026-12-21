// Symbolic references in the variables of an events case. A fixture stores the symbol, never an id of one backend, so the same case
// is sent to Shopify (capture) and to Archway (run) and each side resolves it against its own catalogue and its own carts.
//
//   @product:<handle>                          the product's id
//   @variant:<handle>:<option values>          a variant's id, option values joined with " / " in option order ("M / Black"; "" for the default variant)
//   @selling-plan:<handle>:<plan name>         a selling plan's id, found through the product's selling plan groups
//   @cart                                      the id of the cart in the last response of this flow
//   @line:<n>                                  the id of line n (0-based) of that cart
//   @applied-gift-card:<n>                     the id of applied gift card n of that cart
//   @gift-card-code                            the gift card code (SHOPIFY_EVENTS_GIFT_CARD_CODE); never written into a fixture
//   @missing:<Type>                            a well-formed id that no backend has
//   @previous:<path>                           the value at <path> in the response of the case before this one (paging cursors)
export type Send = (query: string, variables?: Record<string, unknown>) => Promise<{ data?: any; errors?: unknown }>;

const CONTEXT = `@inContext(country: US, language: EN)`;

export class Refs {
  cart: any;
  previous: unknown;
  private products = new Map<string, any>();
  private send: Send;
  private giftCardCode?: string;
  constructor(send: Send, giftCardCode?: string) { this.send = send; this.giftCardCode = giftCardCode; }

  /** Remember what the last response said, so `@cart`, `@line:n` and `@previous:` can follow it. */
  observe(response: { data?: any }) {
    this.previous = response;
    const found = findCart(response.data);
    if (found) this.cart = found;
  }

  /** A new flow starts with no cart. `previous` is kept: a paging case follows the case before it. */
  reset() { this.cart = undefined; }

  private async product(handle: string) {
    let hit = this.products.get(handle);
    if (!hit) {
      const r = await this.send(`query($h: String!) ${CONTEXT} { product(handle: $h) { id variants(first: 250) { nodes { id selectedOptions { name value } } } sellingPlanGroups(first: 10) { nodes { sellingPlans(first: 20) { nodes { id name } } } } } }`, { h: handle });
      hit = r.data?.product;
      if (!hit) throw new Error(`The catalogue has no product ${handle}`);
      this.products.set(handle, hit);
    }
    return hit;
  }

  async resolve(value: unknown): Promise<unknown> {
    if (Array.isArray(value)) return Promise.all(value.map((v) => this.resolve(v)));
    if (value && typeof value === "object") return Object.fromEntries(await Promise.all(Object.entries(value).map(async ([k, v]) => [k, await this.resolve(v)])));
    if (typeof value !== "string" || !value.startsWith("@")) return value;
    const [kind, ...rest] = value.slice(1).split(":");
    const arg = rest.join(":");
    switch (kind) {
      case "product": return (await this.product(arg)).id;
      case "variant": {
        const [handle, ...values] = [rest[0], rest.slice(1).join(":")];
        const p = await this.product(handle);
        const want = values.join("");
        const hit = p.variants.nodes.find((v: any) => v.selectedOptions.map((o: any) => o.value).filter((x: string) => x !== "Default Title").join(" / ") === want);
        if (!hit) throw new Error(`${handle} has no variant "${want}"`);
        return hit.id;
      }
      case "selling-plan": {
        const handle = rest[0], name = rest.slice(1).join(":");
        const p = await this.product(handle);
        const plans = p.sellingPlanGroups.nodes.flatMap((g: any) => g.sellingPlans.nodes);
        const hit = plans.find((s: any) => s.name === name);
        if (!hit) throw new Error(`${handle} has no selling plan "${name}" (has: ${plans.map((s: any) => s.name).join(", ")})`);
        return hit.id;
      }
      case "cart": if (!this.cart) throw new Error("No cart yet in this flow"); return this.cart.id;
      case "line": { const l = this.cart?.lines?.nodes?.[Number(arg)]; if (!l) throw new Error(`The cart has no line ${arg}`); return l.id; }
      case "applied-gift-card": { const g = this.cart?.appliedGiftCards?.[Number(arg)]; if (!g) throw new Error(`The cart has no applied gift card ${arg}`); return g.id; }
      case "gift-card-code": if (!this.giftCardCode) throw new Error("SHOPIFY_EVENTS_GIFT_CARD_CODE is not set"); return this.giftCardCode;
      case "missing": return `gid://shopify/${arg}/1`;
      case "previous": return arg.split(".").reduce<any>((v, k) => v?.[k], this.previous);
      default: throw new Error(`Unknown reference ${value}`);
    }
  }
}

function findCart(data: any): any {
  if (!data || typeof data !== "object") return undefined;
  if (data.cart && typeof data.cart === "object" && "lines" in data.cart) return data.cart;
  for (const v of Object.values(data)) {
    const c = v && typeof v === "object" ? (v as any).cart : undefined;
    if (c && typeof c === "object" && "lines" in c) return c;
  }
  return undefined;
}
