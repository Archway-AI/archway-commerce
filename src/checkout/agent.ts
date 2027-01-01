// Shared agent checkout core for UCP Checkout MCP and ACP Checkout REST.
// Owns: capability checkout/order IDs, Postgres-backed idempotency, cart/pricing/shipping state,
// stock-leak refusal guards, and delegation to `src/checkout/core.ts` (`completeDirectSession`).
// Protocol-specific framing (UCP JSON-RPC vs ACP REST) stays in `src/ucp/` and `src/acp/`.
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUIDv7 } from "node:crypto";
import { insertShape, prepared, projection } from "../db/prepared.ts";
import { and, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import { cartGid, lineGid, readCart, shopTaxMode, writeCart } from "../cart/cart.ts";
import type { CartSnapshot } from "../cart/cart.ts";
import { ONE_GROUP, withShippingOption } from "../cart/delivery-groups.ts";
import { priceCart } from "../cart/pricing.ts";
import { isPhone } from "./consent.ts";
import type { Ctx } from "../context.ts";
import { withTx } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import {
  agentCheckouts, agentIdempotency, carts, checkouts, fulfillments, fulfillmentLines,
  orderDiscounts, orderLines, orders, products, refunds, shopPolicies, variants,
} from "../db/schema.ts";
import type { AgentSource, DeliveryAddress } from "../db/schema.ts";
import { gid, inboundGid, parseGid } from "../format.ts";
import { servesShop } from "../ops/payments-shop.ts";
import { fitsBigint, stockUnits } from "../ucp/catalog.ts";
import type { ProbeGuard } from "../ucp/cart.ts";
import type { CheckoutDeps } from "./config.ts";
import { checkoutLink } from "./origin.ts";
import { assertStripeRoute } from "../payments/events.ts";
import { checkoutSession, attemptMatchesCheckout } from "./release.ts";
import { liveAttemptOf } from "./attempts.ts";
import { completeDirectSession } from "./core.ts";
import type { DirectAddress, DirectCharge, DirectCompleteOutcome, DirectPaymentCharge } from "./core.ts";
import { CheckoutRefused, endOpenCheckout } from "./start.ts";
import { legacyIds } from "./analytics-data.ts";
import { quoteStripeTax } from "./tax-quote.ts";
import { productTaxCodes, taxLineFields } from "../tax/product-tax-code.ts";
import { orderStatusLink } from "../customer/crypto.ts";
import { readCheckoutSettings } from "../shop/preferences.ts";
import { logger } from "../ops/log.ts";

const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours (UCP default TTL)
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours (ACP minimum retention)
const IN_FLIGHT_STALE_MS = 2 * 60 * 1000; // a request holds its key at most this long (provider calls end within about 25 s)
const UUID_HEX = /^([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/i;

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const uuidToHex = (uuid: string) => uuid.replaceAll("-", "").toLowerCase();
const hexToUuid = (hex: string): string | null => {
  const m = UUID_HEX.exec(hex);
  return m ? `${m[1]}-${m[2]}-${m[3]}-${m[4]}-${m[5]}`.toLowerCase() : null;
};

/** Capability checkout ID: embeds the cart's secret key so Postgres stores only its SHA-256 hash. */
export const formatAgentCheckoutId = (checkoutUuid: string, cartKey: string) => `chk_${uuidToHex(checkoutUuid)}_${cartKey}`;
export function parseAgentCheckoutId(id: string): { id: string; key: string } | null {
  const m = /^chk_([0-9a-f]{32})_([\w-]+)$/i.exec(id);
  if (!m) return null;
  const uuid = hexToUuid(m[1]);
  return uuid ? { id: uuid, key: m[2] } : null;
}

/** Capability order ID for `get_order`: binds the order UUID to the originating checkout's secret key. */
export const formatAgentOrderId = (orderUuid: string, cartKey: string) => `ord_${uuidToHex(orderUuid)}_${cartKey}`;
export function parseAgentOrderId(id: string): { orderId: string; key: string } | null {
  const m = /^ord_([0-9a-f]{32})_([\w-]+)$/i.exec(id);
  if (!m) return null;
  const uuid = hexToUuid(m[1]);
  return uuid ? { orderId: uuid, key: m[2] } : null;
}

/** Strips the embedded capability key from a checkout id before persisting it in scopes or token bindings. */
export function agentSessionRef(rawId: string): string {
  const parsed = parseAgentCheckoutId(rawId.trim());
  return parsed ? parsed.id : `h:${sha256(rawId.trim())}`;
}

const CAP_KEY_PLACEHOLDER = "__ARCHWAY_CAP_KEY__";

function replaceDeep<T>(value: T, find: string, replaceWith: string): T {
  if (!find) return value;
  if (typeof value === "string") return value.replaceAll(find, replaceWith) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => replaceDeep(v, find, replaceWith)) as unknown as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = replaceDeep(v, find, replaceWith);
    return out as T;
  }
  return value;
}

const ORDER_LINK_PLACEHOLDER = "__ARCHWAY_ORDER_LINK__";

/**
 * The signed order-status link (`permalink_url`) is a credential for the order page for as long as it lives. A kept answer holds a placeholder instead,
 * and a replay signs a fresh link, so a read of the replay cache yields no usable link.
 */
function stripOrderLinks<T>(value: T): T {
  if (Array.isArray(value)) return value.map(stripOrderLinks) as unknown as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = k === "permalink_url" && typeof v === "string" ? ORDER_LINK_PLACEHOLDER : stripOrderLinks(v);
    return out as T;
  }
  return value;
}

async function restoreOrderLinks<T>(deps: AgentCheckoutDeps, value: T): Promise<T> {
  if (Array.isArray(value)) return await Promise.all(value.map((v) => restoreOrderLinks(deps, v))) as unknown as T;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      if (k === "permalink_url" && v === ORDER_LINK_PLACEHOLDER) {
        const ref = typeof record.id === "string" ? parseAgentOrderId(record.id) : null;
        const [order] = ref ? await deps.db.select().from(orders).where(and(eq(orders.orgId, deps.orgId), eq(orders.id, ref.orderId))) : [];
        out[k] = order ? orderPermalink(deps, order) : deps.storefrontUrl.replace(/\/+$/, "");
      } else out[k] = await restoreOrderLinks(deps, v);
    }
    return out as T;
  }
  return value;
}

/** Deterministic JSON stringification for semantic body equivalence (key order ignored, null != omitted, array order kept). */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "number") return Object.is(value, -0) ? "0" : JSON.stringify(value);
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/**
 * A stored answer that must not sit in the database in the clear (a create's answer holds the cart's capability, which the caller who lost it
 * needs back): encrypted under a key made of the caller's own Idempotency-Key and the request, so only a replay that presents both can read it.
 */
const sealKey = (secret: string, requestHash: string) => createHash("sha256").update(`agent-idempotency-v1|${secret}|${requestHash}`).digest();
function seal(body: unknown, secret: string, requestHash: string): { sealed: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", sealKey(secret, requestHash), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(body), "utf8"), cipher.final()]);
  return { sealed: Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64") };
}
function unseal<T>(stored: unknown, secret: string, requestHash: string): T | null {
  const sealed = (stored as { sealed?: unknown } | null)?.sealed;
  if (typeof sealed !== "string") return null;
  try {
    const raw = Buffer.from(sealed, "base64");
    const decipher = createDecipheriv("aes-256-gcm", sealKey(secret, requestHash), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8")) as T;
  } catch {
    return null;
  }
}

/** True when `rawId` is a checkout of this shop and protocol whose capability key is the one presented. Asked before any stored answer is read. */
export async function ownsAgentCheckout(deps: AgentCheckoutDeps, rawId: string, protocol: AgentSource): Promise<boolean> {
  const parsed = parseAgentCheckoutId(rawId.trim());
  if (!parsed) return false;
  const [row] = await deps.db.select({ id: agentCheckouts.id }).from(agentCheckouts).where(and(
    eq(agentCheckouts.orgId, deps.orgId), eq(agentCheckouts.id, parsed.id), eq(agentCheckouts.keySha256, sha256(parsed.key)), eq(agentCheckouts.protocol, protocol),
  ));
  return Boolean(row);
}

/** The agent checkout an answer is about: its `id` (a capability id, whose key part is not kept) or the session id the scope names. */
function checkoutIdOf(body: unknown): string | null {
  const id = (body as { id?: unknown } | null)?.id;
  return typeof id === "string" ? parseAgentCheckoutId(id)?.id ?? null : null;
}
/** The checkout a scope names: ACP's `.../checkout_sessions/<id>[/action]` and UCP's `ucp:<tool>:<id>`. */
export const checkoutIdOfScope = (scope: string): string | null => /(?:\/checkout_sessions\/|^ucp:[a-z_]+:)([0-9a-f]{8}-[0-9a-f-]{27})(?:\/|$)/.exec(scope)?.[1] ?? null;

export type IdempotencyOutcome<T> =
  | { kind: "executed"; httpStatus: number; body: T }
  | { kind: "replayed"; httpStatus: number; body: T }
  | { kind: "conflict" }
  | { kind: "in_flight" };

/**
 * Runs a mutating agent operation under a Postgres idempotency lock scoped to `(orgId, scope, key)`.
 * Never caches 5xx responses or thrown errors. When `opts.redactKey` is provided, the capability key
 * is redacted before persisting `response_body` and restored on replay using the caller's proven key.
 */
export async function withAgentIdempotency<T>(
  db: Db,
  orgId: string,
  scope: string,
  key: string,
  requestBody: unknown,
  run: () => Promise<{ httpStatus: number; body: T; /** An answer that is not final (a payment still being confirmed): it is not kept, so the same key may try again. */ transient?: boolean }>,
  opts: { now?: () => Date; redactKey?: string; sealSecret?: string; /** The checkout the answer is about when neither its body nor its scope names it (delegate_payment). */ checkoutId?: string | null; /** Set where the answer can hold an order-status link: the link is kept as a placeholder and signed again on a replay. */ linkDeps?: AgentCheckoutDeps } = {},
): Promise<IdempotencyOutcome<T>> {
  const requestHash = sha256(canonicalJson(requestBody));
  const now = opts.now ?? (() => new Date());
  const current = now();
  const expiresAt = new Date(current.getTime() + IDEMPOTENCY_TTL_MS);

  const claimed = await db.insert(agentIdempotency).values({
    orgId, scope, idempotencyKey: key, requestHash, status: "in_flight", createdAt: current, expiresAt,
  }).onConflictDoNothing().returning({ status: agentIdempotency.status });

  if (!claimed.length) {
    const [existing] = await db.select().from(agentIdempotency)
      .where(and(eq(agentIdempotency.orgId, orgId), eq(agentIdempotency.scope, scope), eq(agentIdempotency.idempotencyKey, key)));
    if (!existing) {
      return withAgentIdempotency(db, orgId, scope, key, requestBody, run, opts);
    }
    if (existing.expiresAt <= current) {
      await db.delete(agentIdempotency)
        .where(and(eq(agentIdempotency.orgId, orgId), eq(agentIdempotency.scope, scope), eq(agentIdempotency.idempotencyKey, key), eq(agentIdempotency.expiresAt, existing.expiresAt)));
      return withAgentIdempotency(db, orgId, scope, key, requestBody, run, opts);
    }
    if (existing.requestHash !== requestHash) return { kind: "conflict" };
    if (existing.status === "in_flight") {
      // A request that died mid-flight (a restart, a lost process) never finishes its row. After the longest a request can run, the key is free again.
      if (current.getTime() - existing.createdAt.getTime() < IN_FLIGHT_STALE_MS) return { kind: "in_flight" };
      await db.delete(agentIdempotency)
        .where(and(eq(agentIdempotency.orgId, orgId), eq(agentIdempotency.scope, scope), eq(agentIdempotency.idempotencyKey, key), eq(agentIdempotency.status, "in_flight"), eq(agentIdempotency.createdAt, existing.createdAt)));
      return withAgentIdempotency(db, orgId, scope, key, requestBody, run, opts);
    }
    if (opts.sealSecret) {
      const opened = unseal<T>(existing.responseBody, opts.sealSecret, requestHash);
      if (opened === null) return { kind: "conflict" };
      return { kind: "replayed", httpStatus: existing.httpStatus ?? 200, body: opened };
    }
    let replayedBody = opts.redactKey ? replaceDeep(existing.responseBody as T, CAP_KEY_PLACEHOLDER, opts.redactKey) : existing.responseBody as T;
    if (opts.linkDeps) replayedBody = await restoreOrderLinks(opts.linkDeps, replayedBody);
    return { kind: "replayed", httpStatus: existing.httpStatus ?? 200, body: replayedBody };
  }

  try {
    const outcome = await run();
    if (outcome.httpStatus >= 500 || outcome.transient) {
      await db.delete(agentIdempotency).where(and(eq(agentIdempotency.orgId, orgId), eq(agentIdempotency.scope, scope), eq(agentIdempotency.idempotencyKey, key)));
    } else {
      const linkless = opts.linkDeps ? stripOrderLinks(outcome.body) : outcome.body;
      const storedBody = opts.sealSecret ? seal(linkless, opts.sealSecret, requestHash) : opts.redactKey ? replaceDeep(linkless, opts.redactKey, CAP_KEY_PLACEHOLDER) : linkless;
      await db.update(agentIdempotency)
        .set({ status: "done", httpStatus: outcome.httpStatus, responseBody: storedBody as unknown, checkoutId: checkoutIdOf(outcome.body) ?? checkoutIdOfScope(scope) ?? opts.checkoutId ?? null })
        .where(and(eq(agentIdempotency.orgId, orgId), eq(agentIdempotency.scope, scope), eq(agentIdempotency.idempotencyKey, key)));
    }
    return { kind: "executed", httpStatus: outcome.httpStatus, body: outcome.body };
  } catch (error) {
    await db.delete(agentIdempotency).where(and(eq(agentIdempotency.orgId, orgId), eq(agentIdempotency.scope, scope), eq(agentIdempotency.idempotencyKey, key))).catch(() => {});
    throw error;
  }
}

/** What the platform may send in a free-form object that is kept and echoed (ACP metadata, UCP buyer.consent): few keys and a few kilobytes, not a megabyte. */
export const AGENT_FREE_FORM_MAX_BYTES = 4096;
export const AGENT_FREE_FORM_MAX_KEYS = 32;
/** The refusal for a free-form object over the limit, or null. */
export function freeFormTooLarge(label: string, value: unknown): string | null {
  if (value === undefined || value === null || typeof value !== "object") return null;
  if (Object.keys(value).length > AGENT_FREE_FORM_MAX_KEYS) return `${label} has more than ${AGENT_FREE_FORM_MAX_KEYS} keys.`;
  if (Buffer.byteLength(JSON.stringify(value)) > AGENT_FREE_FORM_MAX_BYTES) return `${label} is larger than ${AGENT_FREE_FORM_MAX_BYTES} bytes.`;
  return null;
}

export type AgentLineInput = { id?: string; itemId: string; quantity: number };
export type AgentBuyerInput = { email?: string | null; firstName?: string | null; lastName?: string | null; phone?: string | null };
export type AgentAddressInput = {
  firstName?: string | null; lastName?: string | null; name?: string | null; company?: string | null;
  line1?: string | null; line2?: string | null; city?: string | null; province?: string | null;
  postalCode?: string | null; country: string; phone?: string | null;
};

export type StockIssue = { index: number; code: "merchandise_not_applicable" | "out_of_stock" | "quantity_unavailable"; content: string; target: "item" | "quantity" };

/** Resolves a variant identifier (Shopify GID, numeric legacy id, or SKU) to its canonical ProductVariant GID within `orgId`. */
export async function resolveVariantGid(db: Db, orgId: string, rawId: string): Promise<string | null> {
  const parsed = parseGid(rawId);
  if (parsed?.type === "ProductVariant" && fitsBigint(parsed.id)) return inboundGid(rawId);
  if (/^gid:/i.test(rawId)) return null;
  if (/^[1-9]\d{0,18}$/.test(rawId) && fitsBigint(rawId)) return gid("ProductVariant", BigInt(rawId));
  const [bySku] = await db.select({ legacyId: variants.legacyId }).from(variants)
    .where(and(eq(variants.orgId, orgId), eq(variants.sku, rawId))).limit(1);
  return bySku ? gid("ProductVariant", bySku.legacyId) : null;
}

/**
 * Checks stock and buyability for every line BEFORE writing to the cart, never revealing stock numbers.
 * Mirrors `src/ucp/cart.ts` refusals + ProbeGuard so neither UCP nor ACP leaks inventory counts.
 */
export async function checkAgentLineRefusals(
  db: Db,
  orgId: string,
  lines: { variantGid: string; quantity: number }[],
  probe?: ProbeGuard,
  held: ReadonlyMap<string, number> = new Map(),
  cartToken?: string,
): Promise<StockIssue[]> {
  if (!lines.length) return [];
  const legacyOf = (l: { variantGid: string }) => parseGid(l.variantGid)!.id;
  const legacy = [...new Set(lines.map(legacyOf))];
  const rows = await db.select({ id: variants.id, legacyId: variants.legacyId, status: products.status, publishedAt: products.publishedAt })
    .from(variants).innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId)))
    .where(and(eq(variants.orgId, orgId), inArray(variants.legacyId, legacy.map((x) => BigInt(x)))));
  const now = new Date();
  const buyable = rows.filter((r) => r.status === "active" && !(r.publishedAt && r.publishedAt > now));
  const units = buyable.length ? await stockUnits(db, orgId, inArray(variants.id, buyable.map((r) => r.id))) : new Map<string, number | null>();
  const byLegacy = new Map(buyable.map((r) => [String(r.legacyId), units.get(r.id)]));
  const asked = new Map<string, number>();
  for (const l of lines) asked.set(legacyOf(l), (asked.get(legacyOf(l)) ?? 0) + l.quantity);

  const suspect = new Map<string, boolean>();
  const variantKey = (l: string) => `${orgId}:${l}`;
  if (probe) {
    const cartBlocked = cartToken ? (await probe.perCart.retryAfterSeconds(cartToken)) > 0 : false;
    for (const l of asked.keys()) suspect.set(l, cartBlocked || (await probe.perVariant.retryAfterSeconds(variantKey(l))) > 0);
  }
  const counted = new Set<string>();
  const issues: StockIssue[] = [];
  let slowed = false;
  for (const [i, l] of lines.entries()) {
    const leg = legacyOf(l);
    if (!byLegacy.has(leg)) {
      issues.push({ index: i, code: "merchandise_not_applicable", content: "This merchandise is unavailable for this checkout.", target: "item" });
      continue;
    }
    const qty = asked.get(leg)!;
    if (suspect.get(leg) && qty > 1 && qty > (held.get(leg) ?? 0)) {
      slowed = true;
      issues.push({ index: i, code: "quantity_unavailable", content: "That quantity is not available. Ask for fewer.", target: "quantity" });
      continue;
    }
    const have = byLegacy.get(leg);
    if (have === undefined || have === null) continue;
    if (qty > have) {
      issues.push({
        index: i,
        code: have === 0 ? "out_of_stock" : "quantity_unavailable",
        content: have === 0 ? "This item is out of stock." : "That quantity is not available. Ask for fewer.",
        target: "quantity",
      });
      if (probe && have > 0 && !counted.has(leg)) {
        counted.add(leg);
        await probe.perVariant.fail(variantKey(leg));
        if (cartToken) await probe.perCart.fail(cartToken);
      }
    }
  }
  if (slowed && probe && probe.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, probe.delayMs));
  return issues;
}

export type ShopLink = { kind: "privacy" | "terms_of_service" | "refund" | "shipping"; url: string; title: string };

export async function loadShopLinks(db: Db, orgId: string, storefrontUrl: string): Promise<ShopLink[]> {
  const base = storefrontUrl.replace(/\/+$/, "");
  const rows = await db.select({ kind: shopPolicies.kind, handle: shopPolicies.handle, title: shopPolicies.title })
    .from(shopPolicies).where(eq(shopPolicies.orgId, orgId));
  const byKind = new Map(rows.map((r) => [r.kind, r]));
  const defaults: { kind: ShopLink["kind"]; fallbackHandle: string; fallbackTitle: string }[] = [
    { kind: "privacy", fallbackHandle: "privacy-policy", fallbackTitle: "Privacy Policy" },
    { kind: "terms_of_service", fallbackHandle: "terms-of-service", fallbackTitle: "Terms of Service" },
    { kind: "refund", fallbackHandle: "refund-policy", fallbackTitle: "Refund Policy" },
    { kind: "shipping", fallbackHandle: "shipping-policy", fallbackTitle: "Shipping Policy" },
  ];
  return defaults.map(({ kind, fallbackHandle, fallbackTitle }) => {
    const row = byKind.get(kind);
    return {
      kind,
      url: `${base}/policies/${encodeURIComponent(row?.handle ?? fallbackHandle)}`,
      title: row?.title ?? fallbackTitle,
    };
  });
}

export type AgentShippingOption = { id: string; title: string; kind: string; amountMinor: bigint; listMinor: bigint };

export type MissingField = { field: "buyer.email" | "buyer.phone_number" | "shipping_address" | "shipping_option" | "shipping_undeliverable" | "tax_quote"; message: string };

export type OpenAgentCheckout = {
  state: "open";
  checkoutId: string;
  row: typeof agentCheckouts.$inferSelect;
  cartKey: string;
  continueUrl: string;
  snapshot: CartSnapshot;
  currency: string;
  shippingRequired: boolean;
  shippingCovered: boolean;
  shippingOptions: AgentShippingOption[];
  selectedShippingOption: AgentShippingOption | null;
  subtotalMinor: bigint;
  itemsDiscountMinor: bigint;
  orderDiscountMinor: bigint;
  discountMinor: bigint;
  shippingMinor: bigint;
  taxMinor: bigint;
  totalMinor: bigint;
  missing: MissingField[];
  needsEscalation: boolean;
  escalationReason: string | null;
  links: ShopLink[];
  warnings: { code: string; message: string; target: string }[];
};

export type CompletedAgentCheckout = {
  state: "completed";
  checkoutId: string;
  row: typeof agentCheckouts.$inferSelect;
  cartKey: string;
  orderCapabilityId: string;
  orderPermalinkUrl: string;
  order: typeof orders.$inferSelect;
  /** `variantGid` is the variant's public Shopify GID, the id the open checkout showed (a variant that an order references cannot be deleted, so it resolves for good). */
  lines: (typeof orderLines.$inferSelect & { variantGid: string | null })[];
  discounts: (typeof orderDiscounts.$inferSelect)[];
  fulfillments: { row: typeof fulfillments.$inferSelect; lines: (typeof fulfillmentLines.$inferSelect)[] }[];
  refunds: (typeof refunds.$inferSelect)[];
  links: ShopLink[];
};

export type CanceledAgentCheckout = {
  state: "canceled";
  checkoutId: string;
  row: typeof agentCheckouts.$inferSelect;
  cartKey: string;
  snapshot: Record<string, unknown> | null;
  links: ShopLink[];
};

export type AgentCheckoutView = OpenAgentCheckout | CompletedAgentCheckout | CanceledAgentCheckout;

export type AgentCheckoutDeps = {
  db: Db;
  orgId: string;
  ctx: Ctx;
  checkout: CheckoutDeps;
  publicUrl: string;
  storefrontUrl: string;
  probe?: ProbeGuard;
};

function toMailingAddress(a: AgentAddressInput): Record<string, unknown> {
  const parts = (a.name ?? "").trim().split(/\s+/).filter(Boolean);
  const firstName = a.firstName ?? (parts.length ? parts[0] : undefined);
  const lastName = a.lastName ?? (parts.length > 1 ? parts.slice(1).join(" ") : undefined);
  return {
    country: a.country,
    ...(a.province ? { province: a.province } : {}),
    ...(a.line1 ? { address1: a.line1 } : {}),
    ...(a.line2 ? { address2: a.line2 } : {}),
    ...(a.city ? { city: a.city } : {}),
    ...(a.postalCode ? { zip: a.postalCode } : {}),
    ...(firstName ? { firstName } : {}),
    ...(lastName ? { lastName } : {}),
    ...(a.company ? { company: a.company } : {}),
    ...(a.phone ? { phone: a.phone } : {}),
  };
}

/**
 * An agent's phone, on the buyer or on the delivery address, is held to the checkout page's rule (consent.ts isPhone: at least 7 digits, at most
 * 32 characters), so "x" neither satisfies Settings > Checkout REQUIRED nor lands on an order (lesson 29: the same rule at every door).
 */
function phoneInputErrors(input: { buyer?: AgentBuyerInput; address?: AgentAddressInput | null }): AgentMutationResult | null {
  const errors: { code: string; message: string; field: string[] }[] = [];
  const check = (value: string | null | undefined, field: string[]) => {
    if (typeof value === "string" && value.trim() !== "" && !isPhone(value.trim())) {
      errors.push({ code: "INVALID", message: "The phone number is not a phone number (at least 7 digits).", field });
    }
  };
  check(input.buyer?.phone, ["buyer", "phone_number"]);
  check(input.address?.phone, ["address", "phone_number"]);
  return errors.length ? { kind: "user_errors", errors } : null;
}

/** The first of these that is a phone (an older checkout may hold text that is not). */
const phoneOf = (...values: (string | null | undefined)[]): string | null =>
  values.map((v) => v?.trim()).find((v): v is string => !!v && isPhone(v)) ?? null;

function addressComplete(addr: DeliveryAddress | null): boolean {
  return Boolean(addr?.countryCode && addr.address1 && addr.city && addr.zip);
}

/**
 * Where a buyer can see an agent order. The order's `stripeCheckoutSessionId` is the payment reference for a direct order and says nothing a
 * buyer may hold, so the link is the signed, expiring, revocable order-status link; without a signing secret it is the shop's address.
 */
function orderPermalink(deps: AgentCheckoutDeps, order: typeof orders.$inferSelect): string {
  const secret = deps.checkout.statusLinkSecret;
  return secret ? orderStatusLink(deps.publicUrl.replace(/\/+$/, ""), secret, order) : deps.storefrontUrl.replace(/\/+$/, "");
}

type DetailKey = [orgId: string, orderId: string];
const orderLinesFields = projection(getTableColumns(orderLines));
const fetchOrderLines = prepared<DetailKey, typeof orderLines.$inferSelect>("agent_details_order_lines", sql`
  select ${orderLinesFields.columns} from ${orderLines} where org_id = $1 and order_id = $2`, orderLinesFields);
const orderDiscountsFields = projection(getTableColumns(orderDiscounts));
const fetchOrderDiscounts = prepared<DetailKey, typeof orderDiscounts.$inferSelect>("agent_details_order_discounts", sql`
  select ${orderDiscountsFields.columns} from ${orderDiscounts} where org_id = $1 and order_id = $2 order by code`, orderDiscountsFields);
const fulfillmentsFields = projection(getTableColumns(fulfillments));
const fetchFulfillments = prepared<DetailKey, typeof fulfillments.$inferSelect>("agent_details_fulfillments", sql`
  select ${fulfillmentsFields.columns} from ${fulfillments} where org_id = $1 and order_id = $2 order by created_at`, fulfillmentsFields);
const refundsFields = projection(getTableColumns(refunds));
const fetchRefunds = prepared<DetailKey, typeof refunds.$inferSelect>("agent_details_refunds", sql`
  select ${refundsFields.columns} from ${refunds} where org_id = $1 and order_id = $2 order by created_at`, refundsFields);

async function loadOrderDetails(db: Db, orgId: string, order: typeof orders.$inferSelect) {
  const [lines, discounts, fulRows, refRows] = await Promise.all([
    fetchOrderLines(db, orgId, order.id),
    fetchOrderDiscounts(db, orgId, order.id),
    fetchFulfillments(db, orgId, order.id),
    fetchRefunds(db, orgId, order.id),
  ]);
  const fulLines = fulRows.length
    ? await db.select().from(fulfillmentLines).where(and(eq(fulfillmentLines.orgId, orgId), inArray(fulfillmentLines.fulfillmentId, fulRows.map((f) => f.id))))
    : [];
  const fulWithLines = fulRows.map((row) => ({ row, lines: fulLines.filter((l) => l.fulfillmentId === row.id) }));
  const publicIds = await legacyIds(db, orgId, lines.flatMap((l) => (l.variantId ? [l.variantId] : [])));
  const publicLines = lines.map((l) => ({ ...l, variantGid: l.variantId && publicIds.get(l.variantId) ? gid("ProductVariant", BigInt(publicIds.get(l.variantId)!.variant)) : null }));
  return { lines: publicLines, discounts, fulfillments: fulWithLines, refunds: refRows };
}

/** What tax adds to the open checkout: the shop's Stripe Tax quote, or why there is none yet. Zero for a shop that does not charge tax. */
type TaxState = { taxMinor: bigint; problem: "address" | "unavailable" | null };

/**
 * The same calculator the charge uses (src/checkout/tax-quote.ts), over the same lines and the shipping the agent is shown, so the total
 * on a ready checkout is the total that is charged.
 */
async function quoteOpenTax(deps: AgentCheckoutDeps, snapshot: CartSnapshot, shippingMinor: bigint, shippingRequired: boolean): Promise<TaxState> {
  if (shopTaxMode(snapshot.inputs) !== "stripe_tax") return { taxMinor: 0n, problem: null };
  const address = snapshot.cart.deliveryAddress;
  if (!address?.countryCode || !deps.checkout.stripe) return { taxMinor: 0n, problem: address?.countryCode ? "unavailable" : "address" };
  try {
    const codes = await productTaxCodes(deps.db, deps.orgId, snapshot.entries.map(({ variant }) => variant.productId));
    const quote = await quoteStripeTax(deps.checkout.stripe, {
      currency: snapshot.cart.currency,
      address: { country: address.countryCode, state: address.provinceCode, postalCode: address.zip, line1: address.address1, line2: address.address2, city: address.city },
      addressSource: shippingRequired ? "shipping" : "billing",
      lines: snapshot.entries.map(({ line, variant }, i) => ({ reference: line.id, quantity: line.quantity, amountMinor: snapshot.pricing.lines[i].totalMinor, ...taxLineFields({ taxable: variant.taxable, taxCode: codes.get(variant.productId) }) })),
      shippingMinor,
    });
    return { taxMinor: quote.taxMinor, problem: null };
  } catch (error) {
    logger.error("checkout.agent_tax_quote_failed", error, { orgId: deps.orgId });
    return { taxMinor: 0n, problem: "unavailable" };
  }
}

async function buildOpenView(
  deps: AgentCheckoutDeps,
  row: typeof agentCheckouts.$inferSelect,
  cartKey: string,
  snapshot: CartSnapshot,
  links: ShopLink[],
  warnings: { code: string; message: string; target: string }[] = [],
): Promise<OpenAgentCheckout> {
  const ship = snapshot.pricing.engine.shipping;
  const tax = await quoteOpenTax(deps, snapshot, snapshot.pricing.engine.shippingMinor, ship.required);
  const phoneRequired = ship.required && (await readCheckoutSettings(deps.db, deps.orgId)).shippingPhone === "REQUIRED";
  return computeOpenView(deps, row, cartKey, snapshot, links, warnings, tax, phoneRequired);
}

/** What a buyer approves when they see a total: the lines and quantities, the codes, where it ships and the rate chosen. Not `carts.version`, which a hold or a release also bumps. */
const cartFingerprint = (view: OpenAgentCheckout): string => sha256(canonicalJson({
  lines: view.snapshot.entries.map(({ line, variant }) => [line.id, String(variant.legacyId), line.quantity]),
  codes: view.snapshot.cart.discountCodes,
  to: view.snapshot.cart.deliveryAddress,
  rate: view.selectedShippingOption?.id ?? null,
}));

/** True when the agent was last shown exactly this total, in this currency, for these cart contents. */
export const quoteMatches = (view: OpenAgentCheckout): boolean =>
  view.row.quotedTotalMinor === view.totalMinor && view.row.quotedCurrency === view.currency && view.row.quotedCartFingerprint === cartFingerprint(view);

/**
 * Notes that the agent is being shown this open checkout. `if_unchanged` is for an edit made inside a completion (buyer, note, consent): it
 * carries the quote to the new cart contents only when the total did not move, so such an edit never approves a price the agent did not see.
 */
export async function recordQuote(deps: AgentCheckoutDeps, view: OpenAgentCheckout, mode: "always" | "if_unchanged" = "always"): Promise<OpenAgentCheckout> {
  if (quoteMatches(view)) return view;
  if (mode === "if_unchanged" && !(view.row.quotedTotalMinor === view.totalMinor && view.row.quotedCurrency === view.currency)) return view;
  const [row] = await deps.db.update(agentCheckouts)
    .set({ quotedTotalMinor: view.totalMinor, quotedCurrency: view.currency, quotedCartFingerprint: cartFingerprint(view) })
    .where(and(eq(agentCheckouts.orgId, deps.orgId), eq(agentCheckouts.id, view.row.id))).returning();
  return { ...view, row };
}

function computeOpenView(
  deps: AgentCheckoutDeps,
  row: typeof agentCheckouts.$inferSelect,
  cartKey: string,
  snapshot: CartSnapshot,
  links: ShopLink[],
  warnings: { code: string; message: string; target: string }[],
  tax: TaxState,
  phoneRequired: boolean,
): OpenAgentCheckout {
  const ship = snapshot.pricing.engine.shipping;
  const shippingRequired = ship.required;
  const shippingCovered = !shippingRequired || ship.covered;
  const shippingOptions: AgentShippingOption[] = shippingRequired && ship.covered
    ? ship.options.map((o) => ({ id: o.id, title: o.title, kind: o.kind, amountMinor: o.discountedMinor, listMinor: o.amountMinor }))
    : [];
  const selectedShippingOption = shippingOptions.find((o) => o.id === ship.selectedId) ?? null;

  const subtotalMinor = snapshot.pricing.subtotalMinor;
  const itemsDiscountMinor = snapshot.pricing.lines.reduce((sum, l) => sum + (l.subtotalMinor - l.totalMinor), 0n);
  const discountMinor = snapshot.pricing.discountMinor;
  const orderDiscountMinor = discountMinor > itemsDiscountMinor ? discountMinor - itemsDiscountMinor : 0n;
  const shippingMinor = selectedShippingOption?.amountMinor ?? 0n;
  const taxMinor = tax.taxMinor;
  const totalMinor = subtotalMinor - discountMinor + shippingMinor + taxMinor;

  const missing: MissingField[] = [];
  if (!snapshot.cart.buyerEmail) missing.push({ field: "buyer.email", message: "Buyer email is required." });
  // Settings > Checkout REQUIRED asks for a phone on an order that ships, as the checkout page does (start.ts): an agent must send one before it completes.
  // OPTIONAL and DONT_INCLUDE take whatever phone the agent sends, or none.
  if (phoneRequired && !phoneOf(row.buyerPhone, snapshot.cart.buyerPhone, snapshot.cart.deliveryAddress?.phone)) {
    missing.push({ field: "buyer.phone_number", message: "A phone number is required for delivery." });
  }
  if (shippingRequired) {
    if (!addressComplete(snapshot.cart.deliveryAddress)) {
      missing.push({ field: "shipping_address", message: "A complete shipping address (street, city, postal code, country) is required." });
    } else if (!shippingCovered) {
      missing.push({ field: "shipping_undeliverable", message: `We do not ship to ${snapshot.cart.deliveryAddress?.countryCode ?? "this destination"}.` });
    } else if (!selectedShippingOption) {
      missing.push({ field: "shipping_option", message: "A shipping option must be selected." });
    }
  }

  if (tax.problem === "address" && !missing.some((m) => m.field === "shipping_address")) {
    missing.push({ field: "shipping_address", message: "An address is required to calculate tax." });
  } else if (tax.problem === "unavailable") {
    missing.push({ field: "tax_quote", message: "Tax could not be calculated right now. Try again in a moment." });
  }

  let needsEscalation = false;
  let escalationReason: string | null = null;
  const directPaymentsAvailable = Boolean(deps.checkout.stripe && servesShop(deps.checkout.paymentsShop, deps.orgId));
  if (!directPaymentsAvailable && totalMinor > 0n) {
    needsEscalation = true;
    escalationReason = "Complete payment on the store's checkout page.";
  } else if (snapshot.entries.some((e) => e.plan !== null)) {
    needsEscalation = true;
    escalationReason = "Subscription checkouts must be completed on the store's checkout page.";
  } else if (snapshot.cart.giftCardKeys.length > 0) {
    needsEscalation = true;
    escalationReason = "Gift-card checkouts must be completed on the store's checkout page.";
  }

  const seenWarnings = new Set<string>();
  const dedupedWarnings = warnings
    .map((w) => (w.code === "MERCHANDISE_NOT_ENOUGH_STOCK"
      ? { ...w, message: "That quantity is not available. Ask for fewer." }
      : w))
    .filter((w) => {
      const k = `${w.code}|${w.target}|${w.message}`;
      if (seenWarnings.has(k)) return false;
      seenWarnings.add(k);
      return true;
    });

  return {
    state: "open",
    checkoutId: formatAgentCheckoutId(row.id, cartKey),
    row,
    cartKey,
    continueUrl: checkoutLink(deps.checkout.checkoutOrigin, snapshot.credentials.token, cartKey),
    snapshot,
    currency: snapshot.cart.currency,
    shippingRequired,
    shippingCovered,
    shippingOptions,
    selectedShippingOption,
    subtotalMinor,
    itemsDiscountMinor,
    orderDiscountMinor,
    discountMinor,
    shippingMinor,
    taxMinor,
    totalMinor,
    missing,
    needsEscalation,
    escalationReason,
    links,
    warnings: dedupedWarnings,
  };
}

const orderResult = projection(getTableColumns(orders));
const latestCartOrder = prepared<[orgId: string, cartId: string], typeof orders.$inferSelect>("agent_latest_cart_order", sql`
  select ${orderResult.columns} from ${orders}
  join ${checkouts} on ${checkouts.orgId} = ${orders.orgId} and ${checkouts.id} = ${orders.checkoutId}
  where ${orders.orgId} = $1 and ${checkouts.cartId} = $2 order by ${orders.createdAt} desc limit 1`, orderResult);
const agentResult = projection(getTableColumns(agentCheckouts));
const checkoutByKey = prepared<[orgId: string, id: string, hash: string, protocol: string | null], typeof agentCheckouts.$inferSelect>("agent_checkout_by_key", sql`
  select ${agentResult.columns} from ${agentCheckouts} where org_id = $1 and id = $2 and key_sha256 = $3 and ($4::text is null or protocol = $4)`, agentResult);
const agentInsert = insertShape(agentCheckouts, [
  "orgId", "id", "cartId", "protocol", "keySha256", "agentProfileUrl", "status", "buyerFirstName", "buyerLastName", "buyerPhone",
  "selectedShippingOptionId", "fulfillmentDestinationId", "consent", "metadata", "expiresAt", "createdAt", "updatedAt",
]);
const insertAgent = prepared<[unknown, ...unknown[]], typeof agentCheckouts.$inferSelect>("create_agent_checkout", sql`
  ${agentInsert.statement} returning ${agentResult.columns}`, agentResult);

/** Loads the current state of an agent checkout (open, completed directly or via continue_url, or canceled). */
export async function loadAgentCheckout(deps: AgentCheckoutDeps, rawId: string, protocol?: AgentSource, opts: { record?: boolean } = {}): Promise<AgentCheckoutView | null> {
  const parsed = parseAgentCheckoutId(rawId);
  if (!parsed) return null;
  const [row] = await checkoutByKey(deps.db, deps.orgId, parsed.id, sha256(parsed.key), protocol ?? null);
  if (!row) return null;
  const links = await loadShopLinks(deps.db, deps.orgId, deps.storefrontUrl);

  // Check if an order exists (either linked directly or created via continue_url browser checkout).
  let order: typeof orders.$inferSelect | undefined;
  if (row.orderId) {
    [order] = await deps.db.select().from(orders).where(and(eq(orders.orgId, deps.orgId), eq(orders.id, row.orderId)));
  } else {
    [order] = await latestCartOrder(deps.db, deps.orgId, row.cartId);
    if (order) {
      await deps.db.update(agentCheckouts).set({ orderId: order.id, updatedAt: new Date() })
        .where(and(eq(agentCheckouts.orgId, deps.orgId), eq(agentCheckouts.id, row.id)));
    }
  }
  if (order) {
    const details = await loadOrderDetails(deps.db, deps.orgId, order);
    return {
      state: "completed",
      checkoutId: formatAgentCheckoutId(row.id, parsed.key),
      row: { ...row, orderId: order.id },
      cartKey: parsed.key,
      orderCapabilityId: formatAgentOrderId(order.id, parsed.key),
      orderPermalinkUrl: orderPermalink(deps, order),
      order,
      ...details,
      links,
    };
  }

  // A canceled session stays canceled, but an order that exists wins over it: money taken is never hidden behind a cancellation.
  if (row.status === "canceled") {
    return { state: "canceled", checkoutId: formatAgentCheckoutId(row.id, parsed.key), row, cartKey: parsed.key, snapshot: row.canceledSnapshot, links };
  }

  if (row.expiresAt <= new Date()) return null;

  const [cart] = await deps.db.select({ token: carts.token }).from(carts)
    .where(and(eq(carts.orgId, deps.orgId), eq(carts.id, row.cartId)));
  if (!cart) return null;
  const snapshot = await readCart(deps.ctx, cartGid({ token: cart.token, key: parsed.key }), row.selectedShippingOptionId);
  if (!snapshot) return null;
  const view = await buildOpenView(deps, row, parsed.key, snapshot, links);
  return opts.record ? recordQuote(deps, view) : view;
}

/** Loads a completed order by its capability order ID (`ord_<orderUuid>_<cartKey>`). */
export async function loadAgentOrder(deps: AgentCheckoutDeps, rawOrderId: string): Promise<CompletedAgentCheckout | null> {
  const parsed = parseAgentOrderId(rawOrderId);
  if (!parsed) return null;
  const [row] = await deps.db.select().from(agentCheckouts).where(and(
    eq(agentCheckouts.orgId, deps.orgId),
    eq(agentCheckouts.orderId, parsed.orderId),
    eq(agentCheckouts.keySha256, sha256(parsed.key)),
  ));
  if (!row) return null;
  const [order] = await deps.db.select().from(orders).where(and(eq(orders.orgId, deps.orgId), eq(orders.id, parsed.orderId)));
  if (!order) return null;
  const [details, links] = await Promise.all([
    loadOrderDetails(deps.db, deps.orgId, order),
    loadShopLinks(deps.db, deps.orgId, deps.storefrontUrl),
  ]);
  return {
    state: "completed",
    checkoutId: formatAgentCheckoutId(row.id, parsed.key),
    row,
    cartKey: parsed.key,
    orderCapabilityId: formatAgentOrderId(order.id, parsed.key),
    orderPermalinkUrl: orderPermalink(deps, order),
    order,
    ...details,
    links,
  };
}

export type CreateAgentCheckoutInput = {
  protocol: AgentSource;
  agentProfileUrl?: string | null;
  cartId?: string | null;
  lines?: AgentLineInput[];
  buyer?: AgentBuyerInput;
  address?: AgentAddressInput | null;
  countryCode?: string | null;
  discountCodes?: string[];
  selectedShippingOptionId?: string | null;
  fulfillmentDestinationId?: string | null;
  note?: string | null;
  consent?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
};

export type AgentMutationResult =
  | { kind: "ok"; view: OpenAgentCheckout }
  | { kind: "stock_issues"; issues: StockIssue[] }
  | { kind: "cart_not_found" }
  | { kind: "invalid_items"; message: string; index?: number }
  | { kind: "user_errors"; errors: { code: string; message: string; field: string[] }[] };

async function resolveLinesOrFail(db: Db, orgId: string, lines: AgentLineInput[]): Promise<{ variantGid: string; id?: string; quantity: number }[] | { index: number; itemId: string }> {
  const out: { variantGid: string; id?: string; quantity: number }[] = [];
  for (const [index, l] of lines.entries()) {
    const resolved = await resolveVariantGid(db, orgId, l.itemId);
    if (!resolved) return { index, itemId: l.itemId };
    out.push({ variantGid: resolved, id: l.id && inboundGid(l.id), quantity: l.quantity });
  }
  return out;
}

async function quoteAgentMutation(
  deps: AgentCheckoutDeps,
  row: typeof agentCheckouts.$inferSelect,
  snapshot: CartSnapshot,
  warnings: OpenAgentCheckout["warnings"],
  record: "always" | "if_unchanged" = "always",
): Promise<AgentMutationResult> {
  // A cart write prices the saved picks. A rate-only update starts with the preceding agent quote.
  // Reprice either one before tax, including when clearing the agent choice restores a saved pick.
  const deliverySelection = withShippingOption(snapshot.cart.selectedDeliveryOptions, row.selectedShippingOptionId);
  if (snapshot.priceContext.deliverySelection?.[ONE_GROUP] !== deliverySelection?.[ONE_GROUP]) {
    if (snapshot.inputs.functions.length) {
      // Start with the original lines so transforms run once on the new selection.
      const loaded = await readCart(deps.ctx, cartGid(snapshot.credentials), row.selectedShippingOptionId);
      if (!loaded) return { kind: "cart_not_found" };
      snapshot = loaded;
    } else {
      const priceContext = { ...snapshot.priceContext, deliverySelection };
      const pricing = priceCart(snapshot.priceLines, snapshot.discounts, snapshot.cart.currency, priceContext);
      snapshot = { ...snapshot, priceContext, pricing };
    }
  }
  const links = await loadShopLinks(deps.db, deps.orgId, deps.storefrontUrl);
  const view = await buildOpenView(deps, row, snapshot.credentials.key, snapshot, links, warnings);
  return { kind: "ok", view: await recordQuote(deps, view, record) };
}

export async function createAgentCheckout(deps: AgentCheckoutDeps, input: CreateAgentCheckoutInput): Promise<AgentMutationResult> {
  const badPhone = phoneInputErrors(input);
  if (badPhone) return badPhone;
  let snapshot: CartSnapshot;
  let warnings: { code: string; message: string; target: string }[] = [];

  if (input.cartId) {
    const loaded = await readCart(deps.ctx, input.cartId, input.selectedShippingOptionId);
    if (!loaded) return { kind: "cart_not_found" };
    snapshot = loaded;
    // Apply optional buyer/address/discounts/note supplied alongside cart_id on create_checkout.
    const gidOf = cartGid(snapshot.credentials);
    const steps: Parameters<typeof writeCart>[1][] = [];
    if (input.buyer?.email !== undefined || input.buyer?.phone !== undefined || input.address || input.countryCode) {
      steps.push({
        kind: "buyer",
        buyerIdentity: {
          ...(input.buyer?.email !== undefined ? { email: input.buyer.email } : {}),
          ...(input.buyer?.phone !== undefined ? { phone: input.buyer.phone } : {}),
          ...(input.address?.country ? { countryCode: input.address.country.toUpperCase() } : input.countryCode ? { countryCode: input.countryCode.toUpperCase() } : {}),
          ...(input.address ? { deliveryAddressPreferences: [{ deliveryAddress: toMailingAddress(input.address) }] } : {}),
        },
      });
    }
    if (input.discountCodes !== undefined) steps.push({ kind: "discount", discountCodes: input.discountCodes });
    if (input.note !== undefined && input.note !== null) steps.push({ kind: "note", note: input.note });
    for (const step of steps) {
      const r = await writeCart(deps.ctx, step, gidOf);
      if (!r.cart) return { kind: "user_errors", errors: r.userErrors };
      snapshot = r.cart;
      warnings.push(...r.warnings);
    }
  } else {
    const rawLines = input.lines ?? [];
    if (!rawLines.length) return { kind: "invalid_items", message: "At least one line item is required." };
    const resolved = await resolveLinesOrFail(deps.db, deps.orgId, rawLines);
    if (!Array.isArray(resolved)) {
      return { kind: "stock_issues", issues: [{ index: resolved.index, code: "merchandise_not_applicable", content: "This merchandise is unavailable for this checkout.", target: "item" }] };
    }
    const issues = await checkAgentLineRefusals(deps.db, deps.orgId, resolved, deps.probe);
    if (issues.length) return { kind: "stock_issues", issues };
    const countryCode = input.address?.country?.toUpperCase() ?? input.countryCode?.toUpperCase();
    const made = await writeCart(deps.ctx, {
      kind: "create",
      input: {
        lines: resolved.map((l) => ({ merchandiseId: l.variantGid, quantity: l.quantity })),
        ...(input.buyer?.email || input.buyer?.phone || countryCode || input.address ? {
          buyerIdentity: {
            ...(input.buyer?.email ? { email: input.buyer.email } : {}),
            ...(input.buyer?.phone ? { phone: input.buyer.phone } : {}),
            ...(countryCode ? { countryCode } : {}),
            ...(input.address ? { deliveryAddressPreferences: [{ deliveryAddress: toMailingAddress(input.address) }] } : {}),
          },
        } : {}),
        ...(input.discountCodes?.length ? { discountCodes: input.discountCodes } : {}),
        ...(input.note ? { note: input.note } : {}),
      },
    });
    if (!made.cart) return { kind: "user_errors", errors: made.userErrors };
    if (!made.cart.entries.length) {
      return { kind: "stock_issues", issues: [{ index: 0, code: "out_of_stock", content: "None of the requested items can be bought right now.", target: "quantity" }] };
    }
    snapshot = made.cart;
    warnings = made.warnings;
  }

  const now = new Date();
  const id = randomUUIDv7();
  const [row] = await insertAgent(deps.db, ...agentInsert.bind({
    orgId: deps.orgId,
    id,
    cartId: snapshot.cart.id,
    protocol: input.protocol,
    keySha256: sha256(snapshot.credentials.key),
    agentProfileUrl: input.agentProfileUrl ?? null,
    status: "active",
    buyerFirstName: input.buyer?.firstName ?? snapshot.cart.deliveryAddress?.firstName ?? null,
    buyerLastName: input.buyer?.lastName ?? snapshot.cart.deliveryAddress?.lastName ?? null,
    buyerPhone: input.buyer?.phone ?? snapshot.cart.buyerPhone ?? null,
    selectedShippingOptionId: input.selectedShippingOptionId ?? null,
    fulfillmentDestinationId: input.fulfillmentDestinationId ?? (snapshot.cart.deliveryAddress ? "dest_1" : null),
    consent: input.consent ?? {},
    metadata: input.metadata ?? {},
    expiresAt: new Date(now.getTime() + DEFAULT_TTL_MS),
    createdAt: now,
    updatedAt: now,
  }));

  return quoteAgentMutation(deps, row, snapshot, warnings);
}

export type UpdateAgentCheckoutInput = {
  lines?: AgentLineInput[];
  buyer?: AgentBuyerInput;
  address?: AgentAddressInput | null;
  countryCode?: string | null;
  discountCodes?: string[];
  selectedShippingOptionId?: string | null;
  fulfillmentDestinationId?: string | null;
  note?: string | null;
  consent?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
};

export async function updateAgentCheckout(
  deps: AgentCheckoutDeps,
  current: OpenAgentCheckout,
  input: UpdateAgentCheckoutInput,
  opts: { record?: "always" | "if_unchanged" } = {},
): Promise<AgentMutationResult> {
  const badPhone = phoneInputErrors(input);
  if (badPhone) return badPhone;
  const snap = current.snapshot;
  const gidOf = cartGid(snap.credentials);
  let last = snap;
  const warnings: { code: string; message: string; target: string }[] = [];
  const lineSteps: Parameters<typeof writeCart>[1][] = [];

  if (input.lines !== undefined) {
    const resolved = await resolveLinesOrFail(deps.db, deps.orgId, input.lines);
    if (!Array.isArray(resolved)) {
      return { kind: "stock_issues", issues: [{ index: resolved.index, code: "merchandise_not_applicable", content: "This merchandise is unavailable for this checkout.", target: "item" }] };
    }
    const held = new Map<string, number>();
    for (const { line, variant } of snap.entries) held.set(String(variant.legacyId), (held.get(String(variant.legacyId)) ?? 0) + line.quantity);
    const issues = await checkAgentLineRefusals(deps.db, deps.orgId, resolved, deps.probe, held, snap.cart.token);
    if (issues.length) return { kind: "stock_issues", issues };

    const existing = snap.entries.map(({ line, variant }) => ({ lineId: line.id, gid: lineGid(snap.cart.token, line.id), variant: String(variant.legacyId) }));
    const keep = new Map<string, number>();
    const add: { merchandiseId: string; quantity: number }[] = [];
    const claimed = new Set<string>();
    for (const l of resolved) {
      const variant = parseGid(l.variantGid)!.id;
      const match = (l.id ? existing.find((e) => e.gid === l.id && e.variant === variant && !claimed.has(e.lineId)) : undefined)
        ?? existing.find((e) => e.variant === variant && !claimed.has(e.lineId));
      if (match) { claimed.add(match.lineId); keep.set(match.lineId, l.quantity); } else add.push({ merchandiseId: l.variantGid, quantity: l.quantity });
    }
    const remove = existing.filter((e) => !claimed.has(e.lineId)).map((e) => e.gid);
    const changed = [...keep].filter(([lineId, q]) => snap.entries.find((e) => e.line.id === lineId)!.line.quantity !== q);
    if (remove.length) lineSteps.push({ kind: "remove", lineIds: remove });
    if (changed.length) lineSteps.push({ kind: "update", lines: changed.map(([lineId, quantity]) => ({ id: lineGid(snap.cart.token, lineId), quantity })) });
    if (add.length) lineSteps.push({ kind: "add", lines: add });
  }

  const steps: Parameters<typeof writeCart>[1][] = [...lineSteps];
  if (input.discountCodes !== undefined && (input.discountCodes.length || last.cart.discountCodes.length)) {
    steps.push({ kind: "discount", discountCodes: input.discountCodes });
  }
  const hasBuyerChange = input.buyer?.email !== undefined || input.buyer?.phone !== undefined || input.address !== undefined || input.countryCode !== undefined;
  if (hasBuyerChange) {
    steps.push({
      kind: "buyer",
      buyerIdentity: {
        ...(input.buyer?.email !== undefined ? { email: input.buyer.email } : {}),
        ...(input.buyer?.phone !== undefined ? { phone: input.buyer.phone } : {}),
        ...(input.address?.country ? { countryCode: input.address.country.toUpperCase() } : input.countryCode ? { countryCode: input.countryCode.toUpperCase() } : {}),
        ...(input.address === null ? { deliveryAddressPreferences: [] } : input.address ? { deliveryAddressPreferences: [{ deliveryAddress: toMailingAddress(input.address) }] } : {}),
      },
    });
  }
  if (input.note !== undefined && input.note !== null) steps.push({ kind: "note", note: input.note });

  // Every cart write and the agent's own row go in one transaction: the cart is locked by the first write and stays locked, a refusal or a failure
  // at any step undoes the earlier steps, and nothing is half-applied (each writeCart nests as a savepoint).
  const refused = Symbol("refused");
  let userErrors: Awaited<ReturnType<typeof writeCart>>["userErrors"] = [];
  const now = new Date();
  const saved = await withTx(deps.db, async (tx) => {
    const ctx = { ...deps.ctx, db: tx as unknown as Db };
    for (const step of steps) {
      const r = await writeCart(ctx, step, gidOf);
      if (!r.cart) { userErrors = r.userErrors; throw refused; }
      last = r.cart;
      warnings.push(...r.warnings);
    }
    const [row] = await tx.update(agentCheckouts).set({
      buyerFirstName: input.buyer?.firstName !== undefined ? input.buyer.firstName : current.row.buyerFirstName,
      buyerLastName: input.buyer?.lastName !== undefined ? input.buyer.lastName : current.row.buyerLastName,
      buyerPhone: input.buyer?.phone !== undefined ? input.buyer.phone : current.row.buyerPhone,
      selectedShippingOptionId: input.selectedShippingOptionId !== undefined ? input.selectedShippingOptionId : current.row.selectedShippingOptionId,
      fulfillmentDestinationId: input.fulfillmentDestinationId !== undefined
        ? input.fulfillmentDestinationId
        : input.address ? (current.row.fulfillmentDestinationId ?? "dest_1") : input.address === null ? null : current.row.fulfillmentDestinationId,
      consent: input.consent !== undefined ? input.consent : current.row.consent,
      metadata: input.metadata !== undefined ? { ...current.row.metadata, ...input.metadata } : current.row.metadata,
      updatedAt: now,
      version: sql`${agentCheckouts.version} + 1`,
    }).where(and(eq(agentCheckouts.orgId, deps.orgId), eq(agentCheckouts.id, current.row.id))).returning();
    return row;
  }).catch((error) => { if (error === refused) return null; throw error; });
  if (!saved) return { kind: "user_errors", errors: userErrors };
  return quoteAgentMutation(deps, saved, last, warnings, opts.record);
}

export type CancelAgentOutcome =
  | { kind: "canceled"; view: CanceledAgentCheckout }
  /** A payment is in progress or taken: the checkout cannot be canceled, and its stock stays held. */
  | { kind: "payment_in_progress" }
  /** The payment provider could not confirm that the checkout's session is over, so the hold stays. Try again. */
  | { kind: "provider_unavailable" };

/**
 * Cancels an active agent checkout. Every open hold of the cart is ended first, and each only on the provider's word: a hosted session is
 * expired (or found complete, which refuses the cancellation), a direct payment still in progress refuses it, and `releaseCheckout` refuses
 * again under the cart lock. Only when no hold is left, in one transaction under that same lock, is the session marked canceled.
 */
export async function cancelAgentCheckout(
  deps: AgentCheckoutDeps,
  current: OpenAgentCheckout,
  frozenSnapshot: Record<string, unknown>,
): Promise<CancelAgentOutcome> {
  const cartId = current.row.cartId;
  for (let pass = 0; pass < 4; pass++) {
    const openRows = await deps.db.select({ id: checkouts.id, ...checkoutSession, createdAt: checkouts.createdAt })
      .from(checkouts).where(and(eq(checkouts.orgId, deps.orgId), eq(checkouts.cartId, cartId), eq(checkouts.status, "open")));
    if (!openRows.length) break;
    for (const open of openRows) {
      if (await liveAttemptOf(deps.db, deps.orgId, open.id)) return { kind: "payment_in_progress" };
      try {
        if (!deps.checkout.stripe && open.stripeSessionId) return { kind: "provider_unavailable" };
        const paid = await endOpenCheckout(deps.db, { stripe: deps.checkout.stripe }, { kind: "superseded", route: open, orgId: deps.orgId, checkoutId: open.id, stripeSessionId: open.stripeSessionId, createdAt: open.createdAt }, new Date());
        if (paid) return { kind: "payment_in_progress" };
      } catch (error) {
        if (error instanceof CheckoutRefused) return { kind: error.reason === "in_progress" ? "payment_in_progress" : "provider_unavailable" };
        throw error;
      }
    }
  }
  const canceled = await withTx(deps.db, async (tx) => {
    await tx.select({ id: carts.id }).from(carts).where(and(eq(carts.orgId, deps.orgId), eq(carts.id, cartId))).for("update");
    const [stillOpen] = await tx.select({ id: checkouts.id }).from(checkouts).where(and(eq(checkouts.orgId, deps.orgId), eq(checkouts.cartId, cartId), eq(checkouts.status, "open")));
    const [paid] = await tx.select({ id: orders.id }).from(orders).innerJoin(checkouts, and(eq(checkouts.orgId, orders.orgId), eq(checkouts.id, orders.checkoutId)))
      .where(and(eq(orders.orgId, deps.orgId), eq(checkouts.cartId, cartId)));
    if (stillOpen || paid) return null;
    const [row] = await tx.update(agentCheckouts).set({ status: "canceled", canceledSnapshot: frozenSnapshot, updatedAt: new Date(), version: sql`${agentCheckouts.version} + 1` })
      .where(and(eq(agentCheckouts.orgId, deps.orgId), eq(agentCheckouts.id, current.row.id))).returning();
    return row;
  });
  if (!canceled) return { kind: "payment_in_progress" };
  return { kind: "canceled", view: { state: "canceled", checkoutId: current.checkoutId, row: canceled, cartKey: current.cartKey, snapshot: frozenSnapshot, links: current.links } };
}

export type CompleteAgentInput = {
  idempotencyKey: string;
  payment: DirectPaymentCharge | null;
  billingAddress?: DirectAddress | null;
  charge?: DirectCharge;
};

export async function completeAgentCheckout(
  deps: AgentCheckoutDeps,
  current: OpenAgentCheckout,
  input: CompleteAgentInput,
): Promise<{ kind: "completed"; view: CompletedAgentCheckout } | { kind: "failed"; outcome: Exclude<DirectCompleteOutcome, { kind: "completed" }> }> {
  // The agent pays only the total it was last shown. An edit made inside the completion (buyer, note, consent) that moved the price, such as an
  // email that has used a once-per-customer code, is shown to the agent first; nothing is charged.
  if (!quoteMatches(current)) return { kind: "failed", outcome: { kind: "total_changed", totalMinor: current.totalMinor, currency: current.currency } };
  const email = current.snapshot.cart.buyerEmail;
  if (!email) {
    return { kind: "failed", outcome: { kind: "refused", reason: "unavailable", message: "Buyer email is required to complete checkout." } };
  }
  const delivery = current.snapshot.cart.deliveryAddress;
  const fullName = [current.row.buyerFirstName ?? delivery?.firstName, current.row.buyerLastName ?? delivery?.lastName].filter(Boolean).join(" ") || null;
  const shippingAddress: DirectAddress | null = delivery ? {
    name: [delivery.firstName, delivery.lastName].filter(Boolean).join(" ") || fullName,
    line1: delivery.address1,
    line2: delivery.address2,
    city: delivery.city,
    state: delivery.provinceCode,
    postalCode: delivery.zip,
    country: delivery.countryCode,
  } : null;

  // A retry may resume a previously reserved payment without preparing a new checkout.
  const [open] = await deps.db.select({ id: checkouts.id, ...checkoutSession }).from(checkouts)
    .where(and(eq(checkouts.orgId, deps.orgId), eq(checkouts.cartId, current.row.cartId), eq(checkouts.status, "open")));
  if (open) {
    const attempt = await liveAttemptOf(deps.db, deps.orgId, open.id);
    if (attempt) {
      try {
        if (!attemptMatchesCheckout(attempt, open)) return { kind: "failed", outcome: { kind: "not_configured" } };
        await assertStripeRoute(deps.db, deps.orgId, open);
      } catch {
        return { kind: "failed", outcome: { kind: "not_configured" } };
      }
    }
  }
  const outcome = await completeDirectSession(deps.db, deps.checkout, {
    token: current.snapshot.credentials.token,
    key: current.cartKey,
    source: current.row.protocol,
    agentProfileUrl: current.row.agentProfileUrl,
    selectedShippingOptionId: current.selectedShippingOption?.id ?? null,
    buyer: { email, name: fullName, phone: phoneOf(current.row.buyerPhone, current.snapshot.cart.buyerPhone, delivery?.phone) },
    shippingAddress,
    billingAddress: input.billingAddress ?? null,
    payment: input.payment,
    idempotencyKey: input.idempotencyKey,
    charge: input.charge,
    expected: { totalMinor: current.totalMinor, currency: current.currency },
  });

  if (outcome.kind === "paid" && outcome.order) {
    await deps.db.update(agentCheckouts).set({ orderId: outcome.order.id, updatedAt: new Date() })
      .where(and(eq(agentCheckouts.orgId, deps.orgId), eq(agentCheckouts.id, current.row.id)));
    const reloaded = await loadAgentCheckout(deps, current.checkoutId, current.row.protocol);
    if (reloaded?.state === "completed") return { kind: "completed", view: reloaded };
  }

  if (outcome.kind !== "completed") return { kind: "failed", outcome };

  const [updated] = await deps.db.update(agentCheckouts).set({
    orderId: outcome.order.id,
    updatedAt: new Date(),
    version: sql`${agentCheckouts.version} + 1`,
  }).where(and(eq(agentCheckouts.orgId, deps.orgId), eq(agentCheckouts.id, current.row.id))).returning();

  const details = await loadOrderDetails(deps.db, deps.orgId, outcome.order);
  return {
    kind: "completed",
    view: {
      state: "completed",
      checkoutId: current.checkoutId,
      row: updated,
      cartKey: current.cartKey,
      orderCapabilityId: formatAgentOrderId(outcome.order.id, current.cartKey),
      orderPermalinkUrl: orderPermalink(deps, outcome.order),
      order: outcome.order,
      ...details,
      links: current.links,
    },
  };
}
