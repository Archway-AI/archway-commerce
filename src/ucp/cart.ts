// Cart MCP over UCP: create_cart, get_cart, update_cart (the whole cart is replaced), cancel_cart. The Storefront API's cart core does the work
// (src/cart/cart.ts: stock limits, discount codes, the pricing engine for every total); this file only translates the shape. A cart id is the
// Storefront cart's own id, which already carries the key that opens it, so holding the id is holding the cart.
import { createHash, randomBytes } from "node:crypto";
import { and, eq, inArray, notExists } from "drizzle-orm";
import { cartGid, lineGid, readCart, writeCart } from "../cart/cart.ts";
import type { CartSnapshot } from "../cart/cart.ts";
import type { Ctx } from "../context.ts";
import { carts, checkouts, products, ucpCartOrigins, variants } from "../db/schema.ts";
import { gid, inboundGid, parseGid } from "../format.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import type { Limiter } from "../orders/rate-limit.ts";
import { CAP, errorResult, notFound, ucp } from "./envelope.ts";
import type { Message } from "./envelope.ts";
import { fitsBigint, InvalidParams, stockUnits } from "./catalog.ts";
import { checkoutLink } from "../checkout/origin.ts";

type Json = Record<string, any>;
/**
 * What keeps a refused quantity from being a probe of the stock. Refusals are counted per variant and per cart; past `refusals` in the window,
 * a quantity above one is answered with the one generic refusal whether or not the shop has it (so accepting it can never be told from refusing it),
 * after a pause. The counts are never shown.
 */
export type ProbeGuard = { perVariant: Limiter; perCart: Limiter; delayMs: number };
export type ProbeLimits = { refusals: number; windowMs: number; delayMs: number };
export const PROBE_LIMITS: ProbeLimits = { refusals: 5, windowMs: 10 * 60_000, delayMs: 1000 };
export const probeGuard = (limits: ProbeLimits = PROBE_LIMITS, now?: () => number, limiter = makeLimiter): ProbeGuard => ({
  perVariant: limiter({ name: "ucp-probe-variant", max: limits.refusals, windowMs: limits.windowMs, maxKeys: 10_000, now }),
  perCart: limiter({ name: "ucp-probe-cart", max: limits.refusals, windowMs: limits.windowMs, maxKeys: 10_000, now }),
  delayMs: limits.delayMs,
});
export type CartDeps = { ctx: Ctx; publicUrl: string; checkoutOrigin: string; probe?: ProbeGuard; caller?: { platform: { id: string } | null } };

const MAX_LINES = 250;
const MAX_CODES = 250;
const MAX_CART_UNITS = 2_147_483_647;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

const WARNING_CODES: Record<string, string> = { MERCHANDISE_OUT_OF_STOCK: "out_of_stock", MERCHANDISE_NOT_ENOUGH_STOCK: "quantity_adjusted" };
const message = (w: { code: string; message: string; target: string }, lineIds: Map<string, number>): Message => {
  const code = WARNING_CODES[w.code];
  const index = lineIds.get(w.target);
  const path = index === undefined ? undefined : `$.line_items[${index}].quantity`;
  return code ? { type: "warning", code, content: w.message, ...(path ? { path } : {}) } : { type: "warning", code: w.code.toLowerCase(), content: w.message };
};

function present(deps: CartDeps, s: CartSnapshot, warnings: { code: string; message: string; target: string }[] = [], extra: Message[] = []) {
  const { cart, credentials, pricing, entries } = s;
  const currency = cart.currency;
  const lineIds = new Map(entries.map(({ line }, i) => [lineGid(cart.token, line.id), i]));
  const line_items = entries.map(({ line, variant }, i) => {
    const priced = pricing.lines[i];
    const discount = priced.subtotalMinor - priced.totalMinor;
    return {
      id: lineGid(cart.token, line.id),
      item: {
        id: gid("ProductVariant", variant.legacyId), title: `${variant.product.title}${variant.title && variant.title !== "Default Title" ? ` - ${variant.title}` : ""}`,
        price: { amount: Number(priced.unitMinor), currency },
        ...(variant.image ? { image_url: variant.image.url } : {}),
      },
      quantity: line.quantity,
      totals: [
        { type: "subtotal", amount: Number(priced.subtotalMinor) },
        ...(discount > 0n ? [{ type: "items_discount", amount: -Number(discount) }] : []),
        { type: "total", amount: Number(priced.totalMinor) },
      ],
    };
  });
  const itemsDiscount = pricing.lines.reduce((sum, l) => sum + (l.subtotalMinor - l.totalMinor), 0n);
  return {
    ucp: ucp(CAP.cart),
    id: cartGid(credentials),
    currency,
    line_items,
    // Estimates, as UCP says of a cart: shipping and tax are settled at checkout.
    totals: [
      { type: "subtotal", amount: Number(pricing.subtotalMinor) },
      ...(itemsDiscount > 0n ? [{ type: "items_discount", amount: -Number(itemsDiscount) }] : []),
      { type: "total", amount: Number(pricing.totalMinor) },
    ],
    messages: [...warnings.map((w) => message(w, lineIds)), ...extra],
    continue_url: checkoutLink(deps.checkoutOrigin, credentials.token, credentials.key),
    ...(cart.buyerEmail ? { buyer: { email: cart.buyerEmail } } : {}),
  };
}

/**
 * The whole request, checked before anything is read or written: every field this server uses must be well formed, or the request is refused
 * with -32602 and the cart is untouched. The Storefront cart core applies an update in several transactions, so a field it would refuse
 * (or the database would) must never be found out halfway.
 */
function cartInput(args: Json): Json {
  const cart = args.cart;
  if (!isObject(cart)) throw new InvalidParams("cart is required and must be an object");
  if ("id" in cart) throw new InvalidParams("cart must not contain id: the id is a top-level argument");
  if (!Array.isArray(cart.line_items)) throw new InvalidParams("cart.line_items is required");
  if (cart.line_items.length > MAX_LINES) throw new InvalidParams(`cart.line_items takes at most ${MAX_LINES} lines`);
  let units = 0;
  for (const [i, l] of cart.line_items.entries()) {
    const g = l && typeof l === "object" && typeof l.item?.id === "string" ? parseGid(l.item.id) : null;
    if (g?.type !== "ProductVariant" || !fitsBigint(g.id)) throw new InvalidParams(`cart.line_items[${i}].item.id must be a product variant id`);
    if (!Number.isInteger(l.quantity) || l.quantity < 1) throw new InvalidParams(`cart.line_items[${i}].quantity must be a whole number of at least 1`);
    if (l.id !== undefined && typeof l.id !== "string") throw new InvalidParams(`cart.line_items[${i}].id must be a string`);
    units += l.quantity;
  }
  if (units > MAX_CART_UNITS) throw new InvalidParams("cart.line_items hold more units than a cart can");
  if (cart.buyer !== undefined) {
    if (!isObject(cart.buyer)) throw new InvalidParams("cart.buyer must be an object");
    const email = cart.buyer.email;
    if (email !== undefined && (typeof email !== "string" || email.length > 254 || !EMAIL.test(email))) throw new InvalidParams("cart.buyer.email must be an email address");
  }
  if (cart.context !== undefined) {
    if (!isObject(cart.context)) throw new InvalidParams("cart.context must be an object");
    const country = cart.context.address_country;
    if (country !== undefined && (typeof country !== "string" || !/^[A-Za-z]{2}$/.test(country))) throw new InvalidParams("cart.context.address_country must be a two-letter country code");
  }
  if (cart.discounts !== undefined) {
    if (!isObject(cart.discounts)) throw new InvalidParams("cart.discounts must be an object");
    const codes = cart.discounts.codes;
    if (codes !== undefined && (!Array.isArray(codes) || codes.length > MAX_CODES || codes.some((c) => typeof c !== "string" || !c || c.length > 255))) {
      throw new InvalidParams(`cart.discounts.codes must be a list of at most ${MAX_CODES} non-empty strings`);
    }
  }
  return cart as Json;
}

const idArg = (args: Json): string => {
  if (typeof args.id !== "string") throw new InvalidParams("id is required");
  return args.id;
};

/**
 * What is refused before anything is written, so a refused update leaves the cart as it was (the Storefront cart core applies an update in steps).
 * An item that cannot be bought is refused the way the cart core refuses it. A quantity beyond the stock is refused with no number in the message:
 * the cart core would clamp it and say so, which tells any caller exactly how many are left (the leak reported against Shopify's old MCP).
 * Even a bare refusal tells a caller "more than the stock", so a caller who keeps asking is cut off (see ProbeGuard): `held` is what the cart already
 * has per variant, which is never refused, and `cartToken` names the cart whose refusals are counted.
 */
async function refusals(deps: CartDeps, lines: Json[], held: ReadonlyMap<string, number> = new Map(), cartToken?: string): Promise<Message[]> {
  const legacyOf = (l: Json) => parseGid(l.item.id)!.id;
  const legacy = [...new Set(lines.map(legacyOf))];
  const rows = await deps.ctx.db.select({ id: variants.id, legacyId: variants.legacyId, status: products.status, publishedAt: products.publishedAt })
    .from(variants).innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId)))
    .where(and(eq(variants.orgId, deps.ctx.orgId), inArray(variants.legacyId, legacy.map((x) => BigInt(x)))));
  const now = new Date();
  const buyable = rows.filter((r) => (r.status === "active" || r.status === "unlisted") && !(r.publishedAt && r.publishedAt > now));
  const units = buyable.length ? await stockUnits(deps.ctx.db, deps.ctx.orgId, inArray(variants.id, buyable.map((r) => r.id))) : new Map<string, number | null>();
  const byLegacy = new Map(buyable.map((r) => [String(r.legacyId), units.get(r.id)]));
  const asked = new Map<string, number>();
  for (const l of lines) asked.set(legacyOf(l), (asked.get(legacyOf(l)) ?? 0) + l.quantity);
  const out: Message[] = [];
  const probe = deps.probe;
  const variantKey = (legacy: string) => `${deps.ctx.orgId}:${legacy}`;
  const suspect = new Map<string, boolean>(); // variant -> its refusals for this cart or this variant have reached the cap
  if (probe) {
    const cartBlocked = cartToken ? (await probe.perCart.retryAfterSeconds(cartToken)) > 0 : false;
    for (const legacy of asked.keys()) suspect.set(legacy, cartBlocked || (await probe.perVariant.retryAfterSeconds(variantKey(legacy))) > 0);
  }
  const counted = new Set<string>();
  let slowed = false;
  for (const [i, l] of lines.entries()) {
    const legacy = legacyOf(l);
    const path = `$.line_items[${i}].item.id`;
    if (!byLegacy.has(legacy)) { out.push({ type: "error", code: "merchandise_not_applicable", content: "This merchandise is unavailable for this cart.", severity: "recoverable", path }); continue; }
    const quantity = asked.get(legacy)!;
    if (suspect.get(legacy) && quantity > 1 && quantity > (held.get(legacy) ?? 0)) {
      slowed = true;
      out.push({ type: "error", code: "quantity_unavailable", content: "That quantity is not available. Ask for fewer.", severity: "recoverable", path: `$.line_items[${i}].quantity` });
      continue;
    }
    const have = byLegacy.get(legacy);
    if (have === undefined || have === null) continue; // not stock-limited: it cannot run out
    if (quantity > have) {
      out.push({ type: "error", code: have === 0 ? "out_of_stock" : "quantity_unavailable", content: have === 0 ? "This item is out of stock." : "That quantity is not available. Ask for fewer.", severity: "recoverable", path: `$.line_items[${i}].quantity` });
      if (probe && have > 0 && !counted.has(legacy)) {
        counted.add(legacy);
        await probe.perVariant.fail(variantKey(legacy));
        if (cartToken) await probe.perCart.fail(cartToken);
      }
    }
  }
  if (slowed && probe && probe.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, probe.delayMs));
  return out;
}

const failed = (errors: { code: string; message: string; field: string[] }[], path?: string): Json =>
  errorResult(CAP.cart, errors.map((e) => ({ type: "error", code: e.code === "INVALID" ? "invalid_input" : e.code.toLowerCase(), content: e.message, severity: "recoverable", ...(path ? { path } : {}) })));

const codesOf = (cart: Json): string[] => (Array.isArray(cart.discounts?.codes) ? cart.discounts.codes.filter((c: unknown) => typeof c === "string") : []);

const buyerIdentityOf = (cart: Json): { email?: string; countryCode?: string } | undefined => {
  const email = typeof cart.buyer?.email === "string" ? cart.buyer.email : undefined;
  const countryCode = typeof cart.context?.address_country === "string" ? cart.context.address_country.toUpperCase() : undefined;
  if (email === undefined && countryCode === undefined) return undefined;
  return { ...(email !== undefined ? { email } : {}), ...(countryCode !== undefined ? { countryCode } : {}) };
};

export async function createCart(deps: CartDeps, args: Json) {
  const cart = cartInput(args);
  const refused = await refusals(deps, cart.line_items);
  if (refused.length) return errorResult(CAP.cart, refused);
  const profile = typeof args.meta?.["ucp-agent"]?.profile === "string" ? args.meta["ucp-agent"].profile : undefined;
  const buyerIdentity = buyerIdentityOf(cart);
  const made = await writeCart(deps.ctx, { kind: "create", input: {
    lines: cart.line_items.map((l: Json) => ({ merchandiseId: l.item.id, quantity: l.quantity })),
    ...(buyerIdentity ? { buyerIdentity } : {}),
    ...(codesOf(cart).length ? { discountCodes: codesOf(cart) } : {}),
    ...(profile ? { attributes: [{ key: "sales_channel", value: "ucp" }, { key: "ucp_agent_profile", value: profile }] } : {}),
  } });
  if (!made.cart) return failed(made.userErrors);
  if (!made.cart.entries.length) {
    // Every item was out of stock: UCP's answer is an error with no cart to continue.
    return errorResult(CAP.cart, [{ type: "error", code: "out_of_stock", content: "None of the requested items can be bought right now.", severity: "unrecoverable" }]);
  }
  // The platform that made the cart, when its signature verified: written once here and never changed. get_order lets only this platform read the order this cart becomes.
  if (deps.caller?.platform) {
    await deps.ctx.db.insert(ucpCartOrigins).values({ orgId: deps.ctx.orgId, cartId: made.cart.cart.id, platformId: deps.caller.platform.id }).onConflictDoNothing();
  }
  return present(deps, made.cart, made.warnings);
}

export async function getCart(deps: CartDeps, args: Json) {
  const id = idArg(args);
  const snap = await readCart(deps.ctx, id);
  if (!snap) return notFound(CAP.cart, "Cart not found or has expired");
  return present(deps, snap);
}

/** PUT semantics: what is sent is the cart. Lines not sent are removed; a line is kept by its `id`, else by its variant. Discount codes are replaced; the buyer is replaced when sent. */
export async function updateCart(deps: CartDeps, args: Json) {
  const id = idArg(args);
  const cart = cartInput(args);
  const snap = await readCart(deps.ctx, id);
  if (!snap) return notFound(CAP.cart, "Cart not found or has expired");
  const held = new Map<string, number>();
  for (const { line, variant } of snap.entries) held.set(String(variant.legacyId), (held.get(String(variant.legacyId)) ?? 0) + line.quantity);
  const refused = await refusals(deps, cart.line_items, held, snap.cart.token);
  if (refused.length) return errorResult(CAP.cart, refused);

  const existing = snap.entries.map(({ line, variant }) => ({ lineId: line.id, gid: lineGid(snap.cart.token, line.id), variant: variant.legacyId }));
  const keep = new Map<string, number>(); // line uuid -> quantity
  const add: { merchandiseId: string; quantity: number }[] = [];
  const claimed = new Set<string>();
  for (const l of cart.line_items as Json[]) {
    const variant = parseGid(l.item.id)!.id;
    const lineId = typeof l.id === "string" ? inboundGid(l.id) : undefined;
    const match = (lineId ? existing.find((e) => e.gid === lineId && e.variant === variant && !claimed.has(e.lineId)) : undefined)
      ?? existing.find((e) => e.variant === variant && !claimed.has(e.lineId));
    if (match) { claimed.add(match.lineId); keep.set(match.lineId, l.quantity); } else add.push({ merchandiseId: l.item.id, quantity: l.quantity });
  }
  const remove = existing.filter((e) => !claimed.has(e.lineId)).map((e) => e.gid);
  const gidOf = cartGid(snap.credentials);
  const warnings: { code: string; message: string; target: string }[] = [];
  let last: CartSnapshot = snap;
  const apply = async (change: Parameters<typeof writeCart>[1]) => {
    const r = await writeCart(deps.ctx, change, gidOf);
    if (!r.cart) return r.userErrors;
    last = r.cart; warnings.push(...r.warnings);
    return null;
  };
  const steps: Parameters<typeof writeCart>[1][] = [];
  if (remove.length) steps.push({ kind: "remove", lineIds: remove });
  const changed = [...keep].filter(([lineId, q]) => snap.entries.find((e) => e.line.id === lineId)!.line.quantity !== q);
  if (changed.length) steps.push({ kind: "update", lines: changed.map(([lineId, quantity]) => ({ id: lineGid(snap.cart.token, lineId), quantity })) });
  if (add.length) steps.push({ kind: "add", lines: add });
  if (codesOf(cart).length || snap.cart.discountCodes.length) steps.push({ kind: "discount", discountCodes: codesOf(cart) });
  const buyerIdentity = buyerIdentityOf(cart);
  if (buyerIdentity) steps.push({ kind: "buyer", buyerIdentity });
  for (const step of steps) {
    const errors = await apply(step);
    if (errors) return failed(errors);
  }
  return present(deps, last, warnings);
}

/**
 * Cancelling closes the cart for good: it is not found afterwards, so a retry answers not_found. A cart that checkout already holds or paid is not
 * cancellable. The cart is deleted, not marked completed: "completed" means paid, and a completed cart must have an order (scripts/check-invariants).
 * A cart that went to checkout and came back keeps its row, because that checkout's record points at it; it is closed by giving it a key nobody holds,
 * and its email is dropped so no abandoned-checkout reminder is sent for it.
 */
export async function cancelCart(deps: CartDeps, args: Json) {
  const id = idArg(args);
  const snap = await readCart(deps.ctx, id);
  if (!snap) return notFound(CAP.cart, "Cart not found or has expired");
  const { db, orgId } = deps.ctx;
  const sha256 = (key: string) => createHash("sha256").update(key).digest("hex");
  const open = and(eq(carts.orgId, orgId), eq(carts.token, snap.credentials.token), eq(carts.keySha256, sha256(snap.credentials.key)), eq(carts.status, "open"));
  const neverCheckedOut = notExists(db.select({ id: checkouts.id }).from(checkouts).where(and(eq(checkouts.orgId, carts.orgId), eq(checkouts.cartId, carts.id))));
  const closed = (await db.delete(carts).where(and(open, neverCheckedOut)).returning({ id: carts.id })).length
    || (await db.update(carts).set({ keySha256: sha256(randomBytes(32).toString("hex")), buyerEmail: null, billingAddress: null, verifiedCustomerId: null, verifiedSessionId: null }).where(open).returning({ id: carts.id })).length;
  if (!closed) return errorResult(CAP.cart, [{ type: "error", code: "cart_not_cancellable", content: "The cart is already in checkout or paid.", severity: "unrecoverable" }]);
  return { ...present(deps, snap), messages: [{ type: "info", code: "cart_canceled", content: "Cart canceled" }] };
}
