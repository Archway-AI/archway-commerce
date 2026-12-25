// Server-to-server Admin REST checkout sessions:
//   POST /admin/v1/orgs/:orgId/checkout-sessions   cm.checkout.create_session
//
// Resolves each requested line by variantId (UUID or ProductVariant GID) or unique active SKU,
// verifies optional expectedUnitPriceMinor against the live catalog variant price (409 PRICE_MISMATCH on drift),
// pre-checks available stock for tracked inventoryPolicy="deny" variants and bundle components (409 OUT_OF_STOCK),
// validates redirect URLs against the shop's configured storefront/checkout/verified custom domain origins,
// enforces strictly monotonic line discountability (`product.discountable && (line.discountable ?? true)`),
// creates an open expiring cart with line/cart attributes and optional redirect URLs, and returns a hosted checkoutUrl.
import { createHash, randomBytes, randomUUIDv7 } from "node:crypto";
import { isIP } from "node:net";
import { and, eq, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { assertKnownKeys, object, userError, WriteError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { bundleParts } from "../bundles/stock.ts";
import type { Write } from "../content/executors.ts";
import { lockHolders } from "../customer/holders.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { cartLines, carts, products, shopDomains, shops, variants } from "../db/schema.ts";
import type { Attribute } from "../db/schema.ts";
import { isPublicAddress } from "../events/egress.ts";
import { parseGid } from "../format.ts";
import { canonicalJson } from "../governance/canonical.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { multiplyMinor, sumMinor } from "../money/money.ts";
import { isLiveDeployment, isLoopbackHost } from "../ops/deployment.ts";
import { array, bool, int, obj, str } from "../orders/common.ts";
import { settingsFromEnv } from "../shop/settings.ts";
import type { CheckoutDeps } from "./config.ts";
import { MARKETING_KEY, PHONE_KEY } from "./consent.ts";
import { checkoutLink, checkoutOrigin } from "./origin.ts";

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_LINES = 100;
const MAX_ATTRIBUTES = 50;
const MAX_PG_BIGINT = 9_223_372_036_854_775_807n;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const CURRENCY_RE = /^[A-Za-z]{3}$/;
const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
const RESERVED_CART_ATTRIBUTE_KEYS = new Set([MARKETING_KEY, PHONE_KEY]);

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export type CheckoutSessionLineInput = {
  sku?: string;
  variantId?: string;
  quantity: number;
  expectedUnitPriceMinor?: bigint;
  attributes: Attribute[];
  discountable?: boolean;
};

export type CheckoutSessionInput = {
  currency?: string;
  lines: CheckoutSessionLineInput[];
  attributes: Attribute[];
  customerEmail: string | null;
  successUrl: string | null;
  cancelUrl: string | null;
};

export type CheckoutSessionCheckoutConfig = Partial<Pick<CheckoutDeps, "checkoutOrigin" | "storefrontUrl" | "publicUrl" | "cartUrl" | "stripeLivemode">>;

function isReservedCartAttributeKey(key: string): boolean {
  return RESERVED_CART_ATTRIBUTE_KEYS.has(key) || key.startsWith("_checkout_link");
}

function parseAttributes(raw: unknown, field: string, opts: { rejectReserved?: boolean } = {}): Attribute[] {
  if (raw === undefined) return [];
  const items = array(raw, field, MAX_ATTRIBUTES);
  const seen = new Set<string>();
  return items.map((item, i) => {
    const entry = obj(item, `${field}[${i}]`);
    assertKnownKeys(entry, ["key", "value"], `${field}[${i}]`);
    const key = str(entry.key, `${field}[${i}].key`, 255);
    if (seen.has(key)) {
      throw userError(400, [field, i, "key"], `Duplicate attribute key "${key}" in ${field}`, "INVALID");
    }
    seen.add(key);
    if (opts.rejectReserved && isReservedCartAttributeKey(key)) {
      throw userError(400, [field, i, "key"], `${field}[${i}].key "${key}" is reserved for internal checkout state`, "INVALID");
    }
    if (typeof entry.value !== "string" || entry.value.length > 1000 || entry.value.includes("\0")) {
      throw userError(400, [field, i, "value"], `${field}[${i}].value must be text of at most 1000 characters`, "INVALID");
    }
    return { key, value: entry.value };
  });
}

function parseExpectedMinor(raw: unknown, path: (string | number)[], label: string): bigint {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw userError(400, path, `${label} must be a non-negative integer or integer string`, "INVALID");
    }
    return BigInt(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw userError(400, path, `${label} must be a non-negative integer or integer string`, "INVALID");
    }
    const value = BigInt(trimmed);
    if (value > MAX_PG_BIGINT) {
      throw userError(400, path, `${label} is too large`, "INVALID");
    }
    return value;
  }
  throw userError(400, path, `${label} must be a non-negative integer or integer string`, "INVALID");
}

function parseRedirectUrlSyntax(raw: unknown, field: "successUrl" | "cancelUrl"): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || !raw.trim() || raw.length > 2048 || raw.includes("\0")) {
    throw userError(400, [field], `${field} must be an https URL without credentials`, "INVALID");
  }
  const parsed = URL.parse(raw.trim());
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
    throw userError(400, [field], `${field} must be an https URL without credentials`, "INVALID");
  }
  return parsed.toString();
}

function isBlockedRedirectHost(hostname: string, allowLoopback: boolean): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host) return true;
  if (isLoopbackHost(host)) return !allowLoopback;
  if (isIP(host)) return !isPublicAddress(host);
  return host.endsWith(".local") || host.endsWith(".internal");
}

async function allowedRedirectOrigins(
  q: Queryable,
  orgId: string,
  checkoutConfig?: CheckoutSessionCheckoutConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ origins: Set<string>; live: boolean }> {
  const live = checkoutConfig?.stripeLivemode === true || isLiveDeployment(env);
  const origins = new Set<string>();
  const addUrl = (raw?: string | null) => {
    if (!raw) return;
    const u = URL.parse(raw);
    if (!u || (u.protocol !== "https:" && u.protocol !== "http:")) return;
    if (live && u.protocol !== "https:") return;
    if (isBlockedRedirectHost(u.hostname, !live)) return;
    origins.add(u.origin);
  };

  const envUrls = settingsFromEnv(env).urls;
  addUrl(checkoutConfig?.checkoutOrigin ?? checkoutOrigin({
    checkoutUrl: envUrls.checkoutUrl,
    storefrontUrl: checkoutConfig?.storefrontUrl ?? envUrls.storefrontUrl,
    publicUrl: checkoutConfig?.publicUrl ?? envUrls.publicUrl,
  }));
  addUrl(checkoutConfig?.storefrontUrl ?? envUrls.storefrontUrl);
  addUrl(checkoutConfig?.publicUrl ?? envUrls.publicUrl);
  addUrl(checkoutConfig?.cartUrl ?? envUrls.cartUrl);

  const verified = await q
    .select({ host: shopDomains.host })
    .from(shopDomains)
    .where(and(eq(shopDomains.orgId, orgId), eq(shopDomains.verified, true)));
  for (const { host } of verified) {
    const clean = host.trim().toLowerCase().replace(/\.+$/, "");
    if (!clean) continue;
    addUrl(`https://${clean}`);
    if (!live && isLoopbackHost(clean)) addUrl(`http://${clean}`);
  }
  return { origins, live };
}

function assertAllowedRedirectUrl(
  rawUrl: string | null,
  field: "successUrl" | "cancelUrl",
  allowed: { origins: Set<string>; live: boolean },
): void {
  if (rawUrl === null) return;
  const parsed = URL.parse(rawUrl);
  if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) {
    throw userError(400, [field], `${field} must be a valid https URL without credentials`, "INVALID");
  }
  if (allowed.live && parsed.protocol !== "https:") {
    throw userError(400, [field], `${field} must use https`, "INVALID");
  }
  if (isBlockedRedirectHost(parsed.hostname, !allowed.live)) {
    throw userError(400, [field], `${field} cannot target a private, loopback, or link-local address`, "INVALID");
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname) && !allowed.origins.has(parsed.origin)) {
    throw userError(400, [field], `${field} must use https or a configured shop origin`, "INVALID");
  }
  if (!allowed.origins.has(parsed.origin)) {
    throw userError(400, [field], `${field} origin must match the shop's storefront, checkout, or a verified custom domain`, "INVALID");
  }
}

export async function validateCheckoutSessionRedirectUrls(
  q: Queryable,
  orgId: string,
  input: Pick<CheckoutSessionInput, "successUrl" | "cancelUrl">,
  checkoutConfig?: CheckoutSessionCheckoutConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (input.successUrl === null && input.cancelUrl === null) return;
  const allowed = await allowedRedirectOrigins(q, orgId, checkoutConfig, env);
  assertAllowedRedirectUrl(input.successUrl, "successUrl", allowed);
  assertAllowedRedirectUrl(input.cancelUrl, "cancelUrl", allowed);
}

function parseCustomerEmail(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const value = str(raw, "customerEmail", 254).toLowerCase();
  if (!EMAIL_RE.test(value)) {
    throw userError(400, ["customerEmail"], "customerEmail must be a valid email address", "INVALID");
  }
  return value;
}

export function checkoutSessionInput(raw: unknown): CheckoutSessionInput {
  const input = object(raw, "body");
  assertKnownKeys(input, ["currency", "lines", "attributes", "customerEmail", "successUrl", "cancelUrl"]);

  let currency: string | undefined;
  if (input.currency !== undefined) {
    const rawCur = str(input.currency, "currency", 10);
    if (!CURRENCY_RE.test(rawCur)) {
      throw userError(400, ["currency"], "currency must be a 3-letter ISO currency code", "INVALID");
    }
    currency = rawCur.toUpperCase();
  }

  const rawLines = array(input.lines, "lines", MAX_LINES);
  if (rawLines.length === 0) {
    throw userError(400, ["lines"], "lines must contain at least one line", "INVALID");
  }

  const lines = rawLines.map((item, i): CheckoutSessionLineInput => {
    const prefix = `lines[${i}]`;
    const line = obj(item, prefix);
    assertKnownKeys(line, ["sku", "variantId", "quantity", "expectedUnitPriceMinor", "attributes", "discountable"], prefix);
    const hasSku = line.sku !== undefined && line.sku !== null;
    const hasVariant = line.variantId !== undefined && line.variantId !== null;
    if (hasSku === hasVariant) {
      throw userError(400, ["lines", i], `${prefix} must provide either sku or variantId (not both)`, "INVALID");
    }
    const sku = hasSku ? str(line.sku, `${prefix}.sku`, 255) : undefined;
    let variantId: string | undefined;
    if (hasVariant) {
      const ref = str(line.variantId, `${prefix}.variantId`, 255);
      if (UUID_RE.test(ref)) {
        variantId = ref.toLowerCase();
      } else {
        const parsed = parseGid(ref);
        if (!parsed || parsed.type !== "ProductVariant") {
          throw userError(400, ["lines", i, "variantId"], `${prefix}.variantId must be a UUID or ProductVariant GID`, "INVALID");
        }
        variantId = ref;
      }
    }
    const quantity = int(line.quantity, `${prefix}.quantity`, 1, 10_000);
    const expectedUnitPriceMinor = line.expectedUnitPriceMinor === undefined
      ? undefined
      : parseExpectedMinor(line.expectedUnitPriceMinor, ["lines", i, "expectedUnitPriceMinor"], `${prefix}.expectedUnitPriceMinor`);
    const attributes = parseAttributes(line.attributes, `${prefix}.attributes`);
    const discountable = bool(line.discountable, `${prefix}.discountable`);
    return { sku, variantId, quantity, expectedUnitPriceMinor, attributes, discountable };
  });

  return {
    currency,
    lines,
    attributes: parseAttributes(input.attributes, "attributes", { rejectReserved: true }),
    customerEmail: parseCustomerEmail(input.customerEmail),
    successUrl: parseRedirectUrlSyntax(input.successUrl, "successUrl"),
    cancelUrl: parseRedirectUrlSyntax(input.cancelUrl, "cancelUrl"),
  };
}

type ResolvedLine = {
  variantId: string;
  quantity: number;
  unitPriceMinor: bigint;
  attributes: Attribute[];
  discountable: boolean;
  inventoryTracked: boolean;
  inventoryPolicy: "deny" | "continue";
};

const isSellableProduct = (v: { status: string; publishedAt: Date | null }, now: Date): boolean =>
  (v.status === "active" || v.status === "unlisted") && (!v.publishedAt || v.publishedAt <= now);

export async function resolveCheckoutSessionLines(
  q: Queryable,
  orgId: string,
  input: CheckoutSessionInput,
  now = new Date(),
): Promise<{ currency: string; lines: ResolvedLine[]; subtotalMinor: bigint }> {
  const [shop] = await q.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
  if (!shop) throw new WriteError(404, "Shop not found");
  const currency = input.currency ?? shop.currency;
  if (currency !== shop.currency) {
    throw userError(409, ["currency"], `Checkout session currency ${currency} does not match shop currency ${shop.currency}`, "CURRENCY_MISMATCH");
  }

  const resolved: ResolvedLine[] = [];
  for (const [i, line] of input.lines.entries()) {
    let matches: {
      id: string;
      priceMinor: bigint;
      currency: string;
      status: string;
      publishedAt: Date | null;
      productDiscountable: boolean;
      inventoryTracked: boolean;
      inventoryPolicy: "deny" | "continue";
    }[];

    if (line.variantId !== undefined) {
      const parsed = line.variantId.startsWith("gid://") ? parseGid(line.variantId) : null;
      matches = await q
        .select({
          id: variants.id,
          priceMinor: variants.priceMinor,
          currency: variants.currency,
          status: products.status,
          publishedAt: products.publishedAt,
          productDiscountable: products.discountable,
          inventoryTracked: variants.inventoryTracked,
          inventoryPolicy: variants.inventoryPolicy,
        })
        .from(variants)
        .innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId)))
        .where(and(
          eq(variants.orgId, orgId),
          parsed ? eq(variants.legacyId, BigInt(parsed.id)) : eq(variants.id, line.variantId),
        ));
      if (matches.length === 0) {
        throw userError(404, ["lines", i, "variantId"], `Variant ${line.variantId} not found`, "NOT_FOUND");
      }
      if (!isSellableProduct(matches[0], now)) {
        throw userError(409, ["lines", i], "Requested variant is not available for checkout", "UNAVAILABLE");
      }
    } else {
      matches = await q
        .select({
          id: variants.id,
          priceMinor: variants.priceMinor,
          currency: variants.currency,
          status: products.status,
          publishedAt: products.publishedAt,
          productDiscountable: products.discountable,
          inventoryTracked: variants.inventoryTracked,
          inventoryPolicy: variants.inventoryPolicy,
        })
        .from(variants)
        .innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId)))
        .where(and(eq(variants.orgId, orgId), eq(variants.sku, line.sku!)));
      if (matches.length === 0) {
        throw userError(404, ["lines", i, "sku"], `SKU ${line.sku} not found`, "NOT_FOUND");
      }
      // Scope SKU resolution to sellable (active/unlisted, published) products so archived/draft reuse does not cause false ambiguity.
      const sellable = matches.filter((m) => isSellableProduct(m, now));
      if (sellable.length === 0) {
        throw userError(409, ["lines", i], "Requested variant is not available for checkout", "UNAVAILABLE");
      }
      if (sellable.length > 1) {
        throw userError(409, ["lines", i, "sku"], `SKU ${line.sku} matches multiple active variants; pass variantId instead`, "AMBIGUOUS_SKU");
      }
      matches = sellable;
    }

    const v = matches[0];
    if (v.currency !== currency) {
      throw userError(409, ["lines", i], `Variant is priced in ${v.currency}, expected ${currency}`, "CURRENCY_MISMATCH");
    }
    if (line.expectedUnitPriceMinor !== undefined && line.expectedUnitPriceMinor !== v.priceMinor) {
      throw userError(
        409,
        ["lines", i, "expectedUnitPriceMinor"],
        `Expected unit price ${line.expectedUnitPriceMinor} does not match live catalog price ${v.priceMinor}`,
        "PRICE_MISMATCH",
      );
    }

    // Monotonic discountability: a request may narrow a discountable product to false, never widen a non-discountable product to true.
    const discountable = v.productDiscountable && (line.discountable ?? true);
    resolved.push({
      variantId: v.id,
      quantity: line.quantity,
      unitPriceMinor: v.priceMinor,
      attributes: line.attributes,
      discountable,
      inventoryTracked: v.inventoryTracked,
      inventoryPolicy: v.inventoryPolicy,
    });
  }

  // Pre-check available stock (aggregating duplicate variant lines and expanding bundles) for tracked inventoryPolicy="deny" variants.
  const bundled = await bundleParts(q, orgId, resolved.map((l) => l.variantId));
  const demand = new Map<string, { quantity: number; lineIndices: number[] }>();
  const addDemand = (variantId: string, qty: number, lineIdx: number) => {
    const cur = demand.get(variantId);
    if (cur) {
      cur.quantity += qty;
      if (!cur.lineIndices.includes(lineIdx)) cur.lineIndices.push(lineIdx);
    } else {
      demand.set(variantId, { quantity: qty, lineIndices: [lineIdx] });
    }
  };
  for (const [i, line] of resolved.entries()) {
    const parts = bundled.get(line.variantId);
    if (parts && parts.length > 0) {
      for (const part of parts) {
        if (part.tracked) addDemand(part.variantId, line.quantity * part.quantity, i);
      }
      continue;
    }
    if (line.inventoryTracked && line.inventoryPolicy === "deny") {
      addDemand(line.variantId, line.quantity, i);
    }
  }
  if (demand.size > 0) {
    const wantedIds = [...demand.keys()];
    const { rows } = await q.execute<{ variantId: string; inventoryPolicy: "deny" | "continue"; available: string }>(sql`
      select v.id as "variantId", v.inventory_policy as "inventoryPolicy",
        coalesce(sum(case
          when loc.id is null then 0::bigint
          when l.allow_oversell then 2147483647::bigint - l.reserved
          else greatest(0, l.on_hand - l.committed - l.reserved)::bigint
        end), 0)::bigint::text as available
      from base.cm__variants v
      left join base.cm__inventory_levels l on l.org_id = v.org_id and l.variant_id = v.id
      left join base.cm__locations loc on loc.org_id = l.org_id and loc.id = l.location_id and loc.active and loc.fulfills_online_orders
      where v.org_id = ${orgId} and v.id = any(${sql.param(wantedIds)}::uuid[])
      group by v.id, v.inventory_policy`);
    const stockByVariant = new Map(rows.map((r) => [r.variantId, { policy: r.inventoryPolicy, available: BigInt(r.available) }]));
    for (const [variantId, { quantity, lineIndices }] of demand) {
      const stock = stockByVariant.get(variantId);
      if (stock?.policy === "continue") continue;
      const available = stock?.available ?? 0n;
      if (BigInt(quantity) > available) {
        throw userError(
          409,
          ["lines", lineIndices[0], "quantity"],
          `Requested quantity ${quantity} exceeds available stock ${available}`,
          "OUT_OF_STOCK",
        );
      }
    }
  }

  const subtotalMinor = sumMinor(resolved.map((l) => multiplyMinor(l.unitPriceMinor, BigInt(l.quantity))));
  return { currency, lines: resolved, subtotalMinor };
}

export async function createAdminCheckoutSession(
  tx: Tx,
  orgId: string,
  input: CheckoutSessionInput,
  checkoutConfig?: CheckoutSessionCheckoutConfig,
  now = new Date(),
) {
  await validateCheckoutSessionRedirectUrls(tx, orgId, input, checkoutConfig);
  await lockHolders(tx, orgId, { emails: [input.customerEmail] });
  const resolved = await resolveCheckoutSessionLines(tx, orgId, input, now);

  const id = randomUUIDv7();
  const token = "c1-" + randomBytes(16).toString("hex");
  const key = randomBytes(16).toString("hex");
  const keySha256 = sha256(key);
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);

  await tx.insert(carts).values({
    orgId,
    id,
    token,
    keySha256,
    currency: resolved.currency,
    buyerEmail: input.customerEmail,
    attributes: input.attributes,
    successUrl: input.successUrl,
    cancelUrl: input.cancelUrl,
    expiresAt,
    status: "open",
    createdAt: now,
    updatedAt: now,
    version: 1,
  });

  await tx.insert(cartLines).values(resolved.lines.map((line, index) => ({
    orgId,
    id: randomUUIDv7(),
    cartId: id,
    variantId: line.variantId,
    quantity: line.quantity,
    attributes: line.attributes,
    position: index + 1,
    sellingPlanId: null,
    discountable: line.discountable,
  })));

  const origin = checkoutConfig?.checkoutOrigin ?? checkoutOrigin({
    storefrontUrl: checkoutConfig?.storefrontUrl,
    publicUrl: checkoutConfig?.publicUrl,
  });

  return {
    checkoutSession: {
      id,
      checkoutUrl: checkoutLink(origin, token, key),
      currency: resolved.currency,
      subtotalMinor: resolved.subtotalMinor.toString(),
      expiresAt: expiresAt.toISOString(),
    },
  };
}

export function checkoutSessionExecutors(write: Write, checkoutConfig?: CheckoutSessionCheckoutConfig): Executors {
  return {
    "cm.checkout.create_session": write(201, (tx, orgId, p: Params) =>
      createAdminCheckoutSession(tx, orgId, checkoutSessionInput(p.body), checkoutConfig)),
  };
}

export function registerCheckoutSessionRoutes(app: Hono, kit: AdminKit, checkoutConfig?: CheckoutSessionCheckoutConfig): void {
  const { db, org, write } = kit;
  app.post(`${org}/checkout-sessions`, write(
    "cm.checkout.create_session",
    async (orgId, body) => {
      const parsed = checkoutSessionInput(body);
      await validateCheckoutSessionRedirectUrls(db, orgId, parsed, checkoutConfig);
      await resolveCheckoutSessionLines(db, orgId, parsed);
      return { body };
    },
    {
      action: "cm.checkout.create_session",
      matches: (stored, body) => canonicalJson((stored.body ?? {}) as Params) === canonicalJson(body as Params),
    },
  ));
}
