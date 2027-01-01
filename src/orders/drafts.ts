// Draft orders: an order a person builds in the admin before the customer has paid. A draft holds its lines (variants at today's price, or
// custom items), one order-level discount, a shipping line, tax, addresses, a note and tags. Nothing is reserved while it is a draft.
//
// Tax: in a shop on Stripe Tax it is calculated, as Shopify's draft does, from the lines (after the discount), the shipping, the shipping address and the
// customer's tax exemption (DraftOrderInput.taxExempt, or the customer's own). It cannot be typed: Shopify's draft has no tax override. The calculation is
// asked of Stripe before the transaction that saves the draft (quoteDraftTax) and used only if the draft is still what it was asked about. A draft that
// has no address yet, or whose calculation Stripe could not make, is saved with its tax pending and cannot be completed until a save calculates it.
// In a shop that does not calculate tax, `taxMinor` stays a number the person gives (as before).
//
// Completing a draft (cm.draft_order.complete, governed; it makes an order that takes money, so it moves money) makes the order and its
// payment link in one step: a Stripe Checkout session in test mode for exactly the draft's total, whose URL goes back to the caller and is
// kept on the draft. The order starts `pending`, with its stock committed; the Stripe webhook settles it when the customer pays
// (src/orders/draft-payment.ts). A draft whose total is zero needs no payment: its order is `paid` at once. The link lives for 24 hours, which
// is the longest Stripe allows.
import { randomUUIDv7 } from "node:crypto";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type Stripe from "stripe";
import { allocateLegacyIds } from "../admin/catalog.ts";
import { assertKnownKeys, userError, WriteError } from "../admin/input.ts";
import type { CheckoutDeps } from "../checkout/config.ts";
import { isPhone } from "../checkout/consent.ts";
import { tagMetadata } from "../checkout/environment.ts";
import { findSessionByRequest, idempotencyMismatch, LATE_RETRY_MESSAGE, refusedByStripe, REQUEST_METADATA, sessionExpiry, STRIPE_CLIENT_CALL } from "../checkout/stripe.ts";
import type { StripePort } from "../checkout/stripe.ts";
import type { Db, Tx } from "../db/client.ts";
import { withTx } from "../db/client.ts";
import { allocateLegacyIdsInTx, allocateOrderCountersInTx } from "../db/shop-counters.ts";
import { customers, draftOrders, orderDiscounts, orderLines, orders, products, redactedEmails, shops, variants } from "../db/schema.ts";
import { emailHash } from "../customer/privacy.ts";
import { lockHolders } from "../customer/holders.ts";
import type { Attribute, DraftLine } from "../db/schema.ts";
import { decimal, fractionDigits, gid, parseGid } from "../format.ts";
import { TaxError, addressOf, quoteTax, shopTaxMode } from "../tax/quote.ts";
import { nonTaxableVariantIds, productTaxCodes, taxLineFields } from "../tax/product-tax-code.ts";
import type { TaxMode, TaxQuoteInput } from "../tax/quote.ts";
import { createHash } from "node:crypto";
import type { Queryable } from "../db/client.ts";
import { logger } from "../ops/log.ts";
import { mailingAddressFromInput } from "./address.ts";
import type { MailingAddress } from "./address.ts";
import { array, bool, int, minor, obj, optStr, queueEvent, queueOrderCreated, queueOrderPaid, str, tagList, uuidOf } from "./common.ts";
import type { Input } from "./common.ts";
import { bundleParts } from "../bundles/stock.ts";
import { assessOrder } from "./risk.ts";
import { syncFulfillmentOrders } from "../fulfillment/orders.ts";
import { requireStripeChargeCurrency } from "./payment-currency.ts";
import { move, perVariant, stockLocation } from "./stock.ts";
import { assignedMarket, readMarkets } from "../markets/store.ts";
import { draftGrossAmounts } from "../money/draft.ts";
import { placeTaxIncluded } from "../money/tax-inclusive.ts";
import { minorAsNumber, multiplyMinor, shareMinor, subtractMinor, sumMinor } from "../money/money.ts";

export type DraftRow = typeof draftOrders.$inferSelect;

// ---- input -------------------------------------------------------------------------------------

type LineInput =
  | { kind: "variant"; variantId: string; quantity: number; priceMinor?: bigint; attributes?: Attribute[] }
  | { kind: "custom"; title: string; quantity: number; priceMinor: bigint; requiresShipping: boolean; sku: string | null; attributes?: Attribute[] };

export type DraftInput = {
  email?: string | null; customerId?: string | null; lines?: LineInput[]; discountMinor?: bigint; shipping?: { title: string; priceMinor: bigint } | null;
  taxMinor?: bigint; taxExempt?: boolean; shippingAddress?: MailingAddress | null; billingAddress?: MailingAddress | null; note?: string | null; tags?: string[];
};

function email(value: unknown): string | null {
  if (value === null) return null;
  const v = str(value, "email", 254).toLowerCase();
  if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(v)) throw new WriteError(400, "email must be an email address");
  return v;
}

const DRAFT_KEYS = ["email", "customerId", "lines", "discountMinor", "shipping", "taxMinor", "taxExempt", "shippingAddress", "billingAddress", "note", "tags"];

function draftAddress(value: unknown, field: string): MailingAddress | null {
  const address = mailingAddressFromInput(value, field);
  if (address?.phone && !isPhone(address.phone)) throw new WriteError(400, `${field}.phone must be a phone number (at least 7 digits)`);
  return address;
}

function parseLineAttributes(raw: unknown, field: string): Attribute[] | undefined {
  if (raw === undefined) return undefined;
  const seen = new Set<string>();
  return array(raw, field, 50).map((item, i) => {
    const entry = obj(item, `${field}[${i}]`);
    assertKnownKeys(entry, ["key", "value"], `${field}[${i}]`);
    const key = str(entry.key, `${field}[${i}].key`, 255);
    if (seen.has(key)) {
      throw userError(400, [field, i, "key"], `Duplicate attribute key "${key}" in ${field}`, "INVALID");
    }
    seen.add(key);
    if (typeof entry.value !== "string" || entry.value.length > 1000 || entry.value.includes("\0")) {
      throw userError(400, [field, i, "value"], `${field}[${i}].value must be text of at most 1000 characters`, "INVALID");
    }
    return { key, value: entry.value };
  });
}

export function draftInput(raw: unknown, creating: boolean): DraftInput {
  const input: Input = obj(raw, "body");
  assertKnownKeys(input, creating ? DRAFT_KEYS : [...DRAFT_KEYS, "expectedVersion"]);
  const out: DraftInput = {};
  if (input.email !== undefined) out.email = email(input.email);
  if (input.customerId !== undefined) out.customerId = input.customerId === null ? null : uuidOf(input.customerId, "customerId");
  if (input.lines !== undefined) {
    out.lines = array(input.lines, "lines", 100).map((l, i): LineInput => {
      const line = obj(l, `lines[${i}]`);
      assertKnownKeys(line, line.variantId === undefined
        ? ["title", "quantity", "priceMinor", "requiresShipping", "sku", "attributes"]
        : ["variantId", "quantity", "priceMinor", "attributes"], `lines[${i}]`);
      const quantity = int(line.quantity, `lines[${i}].quantity`, 1, 10_000);
      const attributes = parseLineAttributes(line.attributes, `lines[${i}].attributes`);
      if (line.variantId !== undefined) return { kind: "variant", variantId: uuidOf(line.variantId, `lines[${i}].variantId`), quantity, priceMinor: line.priceMinor === undefined ? undefined : minor(line.priceMinor, `lines[${i}].priceMinor`), ...(attributes !== undefined ? { attributes } : {}) };
      return {
        kind: "custom", title: str(line.title, `lines[${i}].title`, 255), quantity, priceMinor: minor(line.priceMinor, `lines[${i}].priceMinor`),
        requiresShipping: bool(line.requiresShipping, `lines[${i}].requiresShipping`) ?? true, sku: optStr(line.sku, `lines[${i}].sku`, 100) ?? null,
        ...(attributes !== undefined ? { attributes } : {}),
      };
    });
  }
  if (input.discountMinor !== undefined) out.discountMinor = minor(input.discountMinor, "discountMinor");
  if (input.shipping !== undefined) {
    if (input.shipping === null) out.shipping = null;
    else {
      const s = obj(input.shipping, "shipping");
      assertKnownKeys(s, ["title", "priceMinor"], "shipping");
      out.shipping = { title: str(s.title, "shipping.title", 255), priceMinor: minor(s.priceMinor, "shipping.priceMinor") };
    }
  }
  if (input.taxMinor !== undefined) out.taxMinor = minor(input.taxMinor, "taxMinor");
  if (input.taxExempt !== undefined) out.taxExempt = bool(input.taxExempt, "taxExempt");
  if (input.shippingAddress !== undefined) out.shippingAddress = draftAddress(input.shippingAddress, "shippingAddress");
  if (input.billingAddress !== undefined) out.billingAddress = draftAddress(input.billingAddress, "billingAddress");
  if (input.note !== undefined) out.note = optStr(input.note, "note", 5000);
  if (input.tags !== undefined) out.tags = tagList(input.tags, "tags");
  if (creating && !out.lines?.length) throw new WriteError(400, "lines must hold at least one line");
  if (!creating && !Object.keys(out).length) throw new WriteError(400, "give at least one field to change");
  return out;
}

/**
 * Shopify's DraftOrderInput, read into the engine's own draft body. The route planner calls it with the shop's currency and stores the result, so the
 * executor reads (and draftInput checks) the engine shape only. Supported: lineItems {variantId, quantity, title, originalUnitPrice, requiresShipping, sku},
 * email, note, tags, shippingAddress, billingAddress, shippingLine {title, price}, appliedDiscount {value, valueType FIXED_AMOUNT} and
 * purchasingEntity {customerId} and taxExempt. A field Shopify has and the engine does not is refused by name (no silent drop).
 * Bodies using only engine-native keys (lines, discountMinor, shipping, taxMinor, taxExempt, customerId) pass through unchanged.
 */
export function shopifyDraftBody(raw: unknown, currency: string): Record<string, unknown> {
  const input = obj(raw, "body");
  const shopifyKeys = ["lineItems", "shippingLine", "appliedDiscount", "purchasingEntity"] as const;
  const hasShopifyKey = shopifyKeys.some((k) => input[k] !== undefined);
  if (!hasShopifyKey) return input;
  if (input.lineItems !== undefined && input.lines !== undefined) throw new WriteError(400, "send lineItems (DraftOrderInput) or lines, not both");
  if (input.shippingLine !== undefined && input.shipping !== undefined) throw new WriteError(400, "send shippingLine (DraftOrderInput) or shipping, not both");
  if (input.appliedDiscount !== undefined && input.discountMinor !== undefined) throw new WriteError(400, "send appliedDiscount (DraftOrderInput) or discountMinor, not both");
  if (input.purchasingEntity !== undefined && input.customerId !== undefined) throw new WriteError(400, "send purchasingEntity (DraftOrderInput) or customerId, not both");
  const supported = ["lineItems", "email", "note", "tags", "shippingAddress", "billingAddress", "shippingLine", "appliedDiscount", "purchasingEntity", "taxExempt"];
  const other = Object.keys(input).find((k) => !supported.includes(k));
  if (other) throw new WriteError(400, `${other} is not supported on a draft order yet`);
  const money = (value: unknown, field: string): number => {
    if (typeof value !== "string" || !/^\d+(\.\d+)?$/.test(value) || (value.split(".")[1]?.length ?? 0) > fractionDigits(currency)) throw new WriteError(400, `${field} must be a decimal amount in ${currency} such as "12.50"`);
    return Math.round(Number(value) * 10 ** fractionDigits(currency));
  };
  const linePrice = (line: Input, i: number): number | undefined => {
    const hasPlain = line.originalUnitPrice !== undefined;
    const hasCurrency = line.originalUnitPriceWithCurrency !== undefined;
    if (hasPlain && hasCurrency) throw new WriteError(400, `lineItems[${i}] must send originalUnitPrice or originalUnitPriceWithCurrency, not both`);
    if (hasCurrency) {
      const m = obj(line.originalUnitPriceWithCurrency, `lineItems[${i}].originalUnitPriceWithCurrency`);
      const code = str(m.currencyCode, `lineItems[${i}].originalUnitPriceWithCurrency.currencyCode`, 10).toUpperCase();
      if (code !== currency.toUpperCase()) {
        throw new WriteError(400, `lineItems[${i}].originalUnitPriceWithCurrency.currencyCode (${code}) must match the shop currency (${currency})`);
      }
      const amt = typeof m.amount === "number" ? String(m.amount) : m.amount;
      return money(amt, `lineItems[${i}].originalUnitPriceWithCurrency.amount`);
    }
    if (hasPlain) return money(typeof line.originalUnitPrice === "number" ? String(line.originalUnitPrice) : line.originalUnitPrice, `lineItems[${i}].originalUnitPrice`);
    return undefined;
  };
  const out: Record<string, unknown> = {};
  if (input.lineItems !== undefined) {
    out.lines = array(input.lineItems, "lineItems", 100).map((l, i) => {
      const line = obj(l, `lineItems[${i}]`);
      const known = ["variantId", "quantity", "title", "originalUnitPrice", "originalUnitPriceWithCurrency", "requiresShipping", "sku", "customAttributes", "attributes"];
      const extra = Object.keys(line).find((k) => !known.includes(k));
      if (extra) throw new WriteError(400, `lineItems[${i}].${extra} is not supported on a draft order yet`);
      if (line.customAttributes !== undefined && line.attributes !== undefined) {
        throw new WriteError(400, `lineItems[${i}] must send customAttributes or attributes, not both`);
      }
      const attrs = line.customAttributes ?? line.attributes;
      const unitMinor = linePrice(line, i);
      if (line.variantId !== undefined) return { variantId: line.variantId, quantity: line.quantity, ...(unitMinor === undefined ? {} : { priceMinor: unitMinor }), ...(attrs === undefined ? {} : { attributes: attrs }) };
      if (unitMinor === undefined) throw new WriteError(400, `lineItems[${i}].originalUnitPrice or originalUnitPriceWithCurrency is required for a custom item`);
      return { title: line.title, quantity: line.quantity, priceMinor: unitMinor, requiresShipping: line.requiresShipping, sku: line.sku, ...(attrs === undefined ? {} : { attributes: attrs }) };
    });
  }
  for (const k of ["email", "note", "tags", "shippingAddress", "billingAddress", "taxExempt"]) if (input[k] !== undefined) out[k] = input[k];
  if (input.shippingLine !== undefined) {
    if (input.shippingLine === null) out.shipping = null;
    else {
      const s = obj(input.shippingLine, "shippingLine");
      out.shipping = { title: s.title, priceMinor: money(s.price, "shippingLine.price") };
    }
  }
  if (input.appliedDiscount !== undefined) {
    if (input.appliedDiscount === null) out.discountMinor = 0;
    else {
      const d = obj(input.appliedDiscount, "appliedDiscount");
      if (d.valueType !== "FIXED_AMOUNT") throw new WriteError(400, "appliedDiscount.valueType must be FIXED_AMOUNT: a percentage is not supported on a draft order yet");
      out.discountMinor = money(typeof d.value === "number" ? String(d.value) : d.value, "appliedDiscount.value");
    }
  }
  if (input.purchasingEntity !== undefined) {
    out.customerId = input.purchasingEntity === null ? null : obj(input.purchasingEntity, "purchasingEntity").customerId;
  }
  return out;
}

/** Resolves Shopify GIDs (ProductVariant, Customer) inside a draft body to internal UUIDs scoped to the current shop. */
export async function resolveDraftReferences(db: Db, orgId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = { ...body };
  if (Array.isArray(body.lines)) {
    const resolvedLines: unknown[] = [];
    for (let i = 0; i < body.lines.length; i++) {
      const rawLine = body.lines[i];
      if (!rawLine || typeof rawLine !== "object" || Array.isArray(rawLine)) {
        resolvedLines.push(rawLine);
        continue;
      }
      const line = rawLine as Record<string, unknown>;
      if (typeof line.variantId === "string" && line.variantId.startsWith("gid://")) {
        const parsed = parseGid(line.variantId);
        if (!parsed || parsed.type !== "ProductVariant") {
          throw new WriteError(400, `lines[${i}].variantId must be a UUID or a gid://shopify/ProductVariant/<id>`);
        }
        const [v] = await db
          .select({ id: variants.id })
          .from(variants)
          .where(and(eq(variants.orgId, orgId), eq(variants.legacyId, BigInt(parsed.id))));
        if (!v) throw new WriteError(404, `variant ${line.variantId} not found`);
        resolvedLines.push({ ...line, variantId: v.id });
      } else {
        resolvedLines.push(line);
      }
    }
    out.lines = resolvedLines;
  }
  if (typeof body.customerId === "string" && body.customerId.startsWith("gid://")) {
    const parsed = parseGid(body.customerId);
    if (!parsed || parsed.type !== "Customer") {
      throw new WriteError(400, "customerId must be a UUID or a gid://shopify/Customer/<id>");
    }
    const [c] = await db
      .select({ id: customers.id })
      .from(customers)
      .where(and(eq(customers.orgId, orgId), eq(customers.legacyId, BigInt(parsed.id))));
    if (!c) throw new WriteError(404, `customer ${body.customerId} not found`);
    out.customerId = c.id;
  }
  return out;
}

// ---- totals and snapshots ----------------------------------------------------------------------

async function snapshot(tx: Queryable, orgId: string, currency: string, lines: LineInput[]): Promise<DraftLine[]> {
  const ids = [...new Set(lines.flatMap(line => line.kind === "variant" ? [line.variantId] : []))];
  const rows = !ids.length ? [] : await tx.select({ id: variants.id, productId: variants.productId, title: variants.title, sku: variants.sku, priceMinor: variants.priceMinor, currency: variants.currency, taxable: variants.taxable, requiresShipping: variants.requiresShipping, productTitle: products.title })
    .from(variants).innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId))).where(and(eq(variants.orgId, orgId), inArray(variants.id, ids)));
  const byId = new Map(rows.map(row => [row.id, row]));
  const out: DraftLine[] = [];
  for (const l of lines) {
    if (l.kind === "custom") {
      out.push({ variantId: null, productId: null, title: l.title, variantTitle: "", sku: l.sku, quantity: l.quantity, unitPriceMinor: l.priceMinor.toString(), discountMinor: "0", requiresShipping: l.requiresShipping, attributes: l.attributes ?? [] });
      continue;
    }
    const v = byId.get(l.variantId);
    if (!v) throw new WriteError(404, `variant ${l.variantId} not found`);
    if (v.currency !== currency) throw new WriteError(409, `"${v.productTitle}" is priced in ${v.currency}, the draft is in ${currency}`);
    out.push({ variantId: v.id, productId: v.productId, title: v.productTitle, variantTitle: v.title, sku: v.sku, quantity: l.quantity, unitPriceMinor: (l.priceMinor ?? v.priceMinor).toString(), discountMinor: "0", taxable: v.taxable, requiresShipping: v.requiresShipping, attributes: l.attributes ?? [] });
  }
  return out;
}

function draftPlacement(d: { lines: DraftLine[]; currency: string; discountMinor: bigint; shippingMinor: bigint; taxMinor: bigint; taxesIncluded: boolean }) {
  const grosses = d.lines.map(l => multiplyMinor(BigInt(l.unitPriceMinor), BigInt(l.quantity)));
  const shares = allocateDiscount(grosses, d.discountMinor);
  const lines = d.lines.map((line, i) => ({ ...line, unitMinor: line.unitPriceMinor, discountMinor: String(shares[i]), reference: `line-${i}` }));
  if (d.taxesIncluded) {
    try {
      return placeTaxIncluded({ ...d, lines, shippingTaxMinor: null });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      throw new WriteError(400, "The included tax must fit within the discounted prices and shipping.");
    }
  }
  const base = sumMinor([d.shippingMinor, subtractMinor(sumMinor(grosses), d.discountMinor)]);
  let prior = 0n;
  for (const [i, line] of lines.entries()) {
    if (line.taxMinor != null) continue;
    const start = prior;
    prior = sumMinor([prior, subtractMinor(grosses[i], shares[i])]);
    line.taxMinor = String(base === 0n ? 0n : subtractMinor(shareMinor(d.taxMinor, prior, base), shareMinor(d.taxMinor, start, base)));
  }
  return { lines, subtotalMinor: sumMinor(grosses), shippingMinor: d.shippingMinor, shippingTaxMinor: null };
}

function totalsOf(basis: DraftBasis, taxMinor: bigint, quote?: DraftTaxQuote | null) {
  const { discountMinor, taxesIncluded } = basis;
  const lines: DraftLine[] = basis.lines.map((line, i) => ({ ...line, taxMinor: quote?.lineTaxes?.[`line-${i}`] }));
  const subtotal = sumMinor(lines.map(l => multiplyMinor(BigInt(l.unitPriceMinor), BigInt(l.quantity))));
  if (discountMinor > subtotal) throw new WriteError(400, "discountMinor is more than the lines cost");
  const { subtotalMinor, shippingMinor } = taxesIncluded ? draftPlacement({ ...basis, lines, taxMinor }) : { subtotalMinor: subtotal, shippingMinor: basis.shippingMinor };
  return { lines, taxesIncluded, subtotalMinor, discountMinor, shippingMinor, taxMinor, totalMinor: subtractMinor(sumMinor([subtotalMinor, shippingMinor, taxMinor]), discountMinor) };
}

/** Quote against the same snapshot and totals used by createDraft, without reserving stock or asking a provider. */
export async function calculateDraft(db: Db, orgId: string, input: DraftInput) {
  const basis = await basisOf(db, orgId, null, input);
  const mode = await shopTaxMode(db, orgId);
  const tax = draftTax(mode, basis, null, input, null);
  return {
    ...totalsOf(basis, tax.taxMinor),
    currency: basis.currency, customerId: basis.customerId,
    shippingAddress: basis.shippingAddress, billingAddress: basis.billingAddress,
    shippingTitle: input.shipping?.title ?? null,
    taxPending: taxStatusOf(mode, { taxMinor: tax.taxMinor, taxCalculationId: tax.calculationId }, basis.exempt) === "pending",
  };
}

/**
 * The customer a draft is given to, by id or by address. A draft written for a customer by id shares the customer's row lock while it reads it (`lock`), so an erasure of that customer
 * (which holds the row until it commits) and the write cannot interleave: the write waits for the erasure and then finds the customer erased, and is refused.
 */
async function draftCustomer(db: Tx | Db, orgId: string, customerId?: string | null, email?: string | null, lock = false) {
  if (!customerId && !email) return null;
  const match = customerId ? eq(customers.id, customerId) : eq(customers.email, email!);
  const read = db.select({ email: customers.email, redactedAt: customers.redactedAt, taxExempt: customers.taxExempt }).from(customers).where(and(eq(customers.orgId, orgId), match));
  const [c] = await (lock && customerId ? read.for("share") : read);
  if (customerId && !c) throw new WriteError(404, "customer not found");
  if (customerId && c.redactedAt) throw new WriteError(409, "that customer was erased at their request; give the draft another customer");
  return c && !c.redactedAt ? c : null;
}

const CALCULATION_LIFE_MS = 89 * 24 * 60 * 60 * 1000;

/** What a draft is made of once an input is applied to it (or to nothing, for a new draft): the facts its totals and its tax follow. */
type DraftBasis = {
  currency: string; customer: Awaited<ReturnType<typeof draftCustomer>>; customerId: string | null; mail: string | null; lines: DraftLine[];
  discountMinor: bigint; shippingMinor: bigint; shippingAddress: MailingAddress | null; billingAddress: MailingAddress | null;
  /** The draft's own flag (DraftOrderInput.taxExempt); the customer's exemption is added to it in `exempt`. */
  taxExempt: boolean; exempt: boolean; taxesIncluded: boolean;
  /** The lines' product tax codes (db/0883), by product id. */
  taxCodes: Map<string, string>;
  /** Variant ids whose `taxable` flag is false (fallback for older draft lines without `taxable`). */
  nonTaxable: Set<string>;
};

/** `lock`: the customer's row is shared-locked while it is read, as draftCustomer says (a write, under the transaction that saves the draft). */
async function basisOf(q: Tx | Db, orgId: string, d: DraftRow | null, input: DraftInput, lock = false): Promise<DraftBasis> {
  const [shop] = await q.select({ currency: shops.currency, pricesIncludeTax: shops.pricesIncludeTax }).from(shops).where(eq(shops.orgId, orgId));
  if (!shop) throw new WriteError(404, "shop not found");
  const customerId = d ? (input.customerId === undefined ? d.customerId : input.customerId) : input.customerId ?? null;
  let mail = d ? (input.email !== undefined ? input.email : d.email) : input.email ?? null;
  const customer = await draftCustomer(q, orgId, d ? customerId : input.customerId, mail, lock);
  if (!d) mail ??= customer?.email ?? null;
  // Given to another customer and no address sent: the draft takes that customer's address (as Shopify does), so the earlier customer's address does not stay on the new customer's draft.
  else if (input.customerId && customer && (mail === null || (input.email === undefined && input.customerId !== d.customerId))) mail = customer.email;
  const currency = d?.currency ?? shop.currency;
  const lines = input.lines ? await snapshot(q, orgId, currency, input.lines) : d?.lines ?? [];
  const taxExempt = input.taxExempt ?? d?.taxExempt ?? false;
  const retainAddress = d && d.customerId === customerId;
  // Draft prices use the destination or the primary market, independent of the storefront browsing region.
  const active = d ? [] : (await readMarkets(q, orgId)).filter(m => m.enabled);
  const market = assignedMarket(active, input.shippingAddress?.countryCode ?? input.billingAddress?.countryCode)
    ?? active.find(m => m.isPrimary);
  return {
    taxesIncluded: d?.taxesIncluded ?? market?.taxInclusive ?? shop.pricesIncludeTax,
    currency, customer, customerId, mail, lines, discountMinor: input.discountMinor ?? d?.discountMinor ?? 0n,
    shippingMinor: input.shipping === undefined ? (d ? draftGrossAmounts(d).shippingMinor : 0n) : input.shipping?.priceMinor ?? 0n,
    shippingAddress: input.shippingAddress === undefined && retainAddress ? d.shippingAddress : input.shippingAddress ?? null,
    billingAddress: input.billingAddress === undefined && retainAddress ? d.billingAddress : input.billingAddress ?? null,
    taxExempt, exempt: taxExempt || customer?.taxExempt === true,
    taxCodes: await productTaxCodes(q, orgId, lines.map((l) => l.productId)),
    nonTaxable: await nonTaxableVariantIds(q, orgId, lines.filter((l) => l.taxable === undefined).map((l) => l.variantId)),
  };
}

/** What Stripe Tax is asked for the basis: the lines after the draft's discount (spread as the order will), the shipping and the address. */
function taxInputOf(b: DraftBasis, scope: string): TaxQuoteInput {
  const shares = allocateDiscount(b.lines.map((l) => multiplyMinor(BigInt(l.unitPriceMinor), BigInt(l.quantity))), b.discountMinor);
  return {
    scope, inclusive: b.taxesIncluded, currency: b.currency, shippingMinor: b.shippingMinor, exempt: b.exempt, address: addressOf(b.shippingAddress) ?? addressOf(b.billingAddress),
    lines: b.lines.map((l, i) => {
      const taxable = l.taxable ?? (l.variantId ? !b.nonTaxable.has(l.variantId) : true);
      return {
        reference: `line-${i}`, quantity: l.quantity, amountMinor: subtractMinor(multiplyMinor(BigInt(l.unitPriceMinor), BigInt(l.quantity)), shares[i]),
        ...taxLineFields({ taxable, taxCode: l.productId ? b.taxCodes.get(l.productId) : null }),
      };
    }),
  };
}
const fingerprintOf = (i: TaxQuoteInput) => createHash("sha256").update(JSON.stringify({ ...i, scope: "" }, (_k, v) => (typeof v === "bigint" ? v.toString() : v))).digest("hex");

/** The tax Stripe Tax calculated for a draft, and what it was calculated for (`fingerprint`), so a save can tell the draft did not change meanwhile. */
export type DraftTaxQuote = { fingerprint: string; taxMinor: bigint; calculationId: string | null; lineTaxes?: Record<string, string> };

/**
 * Asks Stripe Tax for the tax of the draft the input would make, before the transaction that saves it. Null when nothing is to be asked (the shop does not
 * calculate tax, the draft is exempt) or when the answer cannot be had now (no address, Stripe down): the draft is then saved with its tax pending.
 */
export async function quoteDraftTax(db: Db, stripe: StripePort | undefined, orgId: string, d: DraftRow | null, input: DraftInput): Promise<DraftTaxQuote | null> {
  const mode = await shopTaxMode(db, orgId);
  if (mode === "none") return null;
  const basis = await basisOf(db, orgId, d, input);
  if (basis.exempt) return null;
  // A new draft has no id yet: its own random scope, so two identical drafts never share a Stripe key (and so a calculation).
  const asked = taxInputOf(basis, `draft-${d?.id ?? `new-${randomUUIDv7()}`}`);
  try {
    const quote = await quoteTax(mode, stripe, asked);
    return { fingerprint: fingerprintOf(asked), taxMinor: quote.taxMinor, calculationId: quote.calculationId,
      lineTaxes: Object.fromEntries(Object.entries(quote.lineTaxes ?? {}).map(([reference, amount]) => [reference, amount.toString()])) };
  } catch (error) {
    if (!(error instanceof TaxError)) throw error;
    if (error.code !== "NO_ADDRESS") logger.warn("draft_order.tax_not_calculated", { orgId, draftId: d?.id ?? null, reason: error.message });
    return null;
  }
}

/** Whether a saved draft is exempt now: its own flag, or its customer's. */
async function wasExempt(db: Tx | Db, orgId: string, d: DraftRow): Promise<boolean> {
  if (d.taxExempt) return true;
  if (!d.customerId) return false;
  const [c] = await db.select({ taxExempt: customers.taxExempt }).from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, d.customerId)));
  return c?.taxExempt === true;
}

/** The tax a saved draft carries: calculated (Stripe Tax shops), or the number the person gave (other shops). */
function draftTax(mode: TaxMode, b: DraftBasis, d: DraftRow | null, input: DraftInput, quote: DraftTaxQuote | null | undefined): { taxMinor: bigint; calculationId: string | null } {
  // An exempt draft (its own flag or its customer's) is zero whatever was typed.
  if (b.exempt) return { taxMinor: 0n, calculationId: null };
  if (mode === "none") return { taxMinor: input.taxMinor ?? d?.taxMinor ?? 0n, calculationId: null };
  if (input.taxMinor !== undefined) throw new WriteError(400, "taxMinor cannot be set: this shop's tax is calculated by Stripe Tax from the lines, shipping and address");
  if (!quote) return { taxMinor: 0n, calculationId: null };
  if (quote.fingerprint !== fingerprintOf(taxInputOf(b, `draft-${d?.id ?? "new"}`))) throw new WriteError(409, "the draft changed while its tax was being calculated: save it again");
  return { taxMinor: quote.taxMinor, calculationId: quote.calculationId };
}

/** Where the draft's tax stands: `none` (the shop does not calculate it, and none was given), `manual`, `exempt`, `calculated`, or `pending` (needs an address, or Stripe's answer). */
export function taxStatusOf(mode: TaxMode, d: Pick<DraftRow, "taxMinor" | "taxCalculationId">, exempt: boolean): "none" | "manual" | "exempt" | "calculated" | "pending" {
  if (mode === "none") return d.taxMinor > 0n ? "manual" : "none";
  return exempt ? "exempt" : d.taxCalculationId ? "calculated" : "pending";
}

const ERASED_ADDRESS = "this address was erased at its holder's request; give the draft another email";
/** An address on the suppression list (its holder was erased) that no live customer holds now: completing a draft must not make it a customer again. */
async function erasedAddress(db: Tx | Db, orgId: string, email: string) {
  const [held] = await db.select({ id: customers.id }).from(customers).where(and(eq(customers.orgId, orgId), eq(customers.email, email), isNull(customers.redactedAt))).limit(1);
  if (held) return false;
  const [hit] = await db.select({ h: redactedEmails.emailSha256 }).from(redactedEmails).where(and(eq(redactedEmails.orgId, orgId), eq(redactedEmails.emailSha256, emailHash(email)))).limit(1);
  return !!hit;
}

export const draftPayload = (d: DraftRow, extra: Record<string, unknown> = {}) => ({
  id: Number(d.legacyId), admin_graphql_api_id: gid("DraftOrder", d.legacyId), name: `#D${d.number}`, status: d.status, email: d.email, currency: d.currency,
  total_price: decimal(d.totalMinor, d.currency), total_tax: decimal(d.taxMinor, d.currency), tax_exempt: d.taxExempt, taxes_included: d.taxesIncluded, tags: d.tags.join(", "), note: d.note, order_id: d.completedOrderId, invoice_url: d.paymentUrl, updated_at: d.updatedAt.toISOString(), ...extra,
});

// ---- create, update, delete --------------------------------------------------------------------

export async function createDraft(tx: Tx, orgId: string, input: DraftInput, now: Date, quote?: DraftTaxQuote | null, afterLock?: (tx: Tx) => Promise<DraftInput | void>): Promise<DraftRow> {
  // The customer it names and the holder of its address, before any row of this write (src/customer/holders.ts): an erasure of that person cannot run between the stamp and the commit.
  await lockHolders(tx, orgId, { ids: [input.customerId], emails: [input.email] });
  input = (await afterLock?.(tx)) ?? input;
  const basis = await basisOf(tx, orgId, null, input, true);
  const { currency, mail } = basis;
  const tax = draftTax(await shopTaxMode(tx, orgId), basis, null, input, quote);
  const totals = totalsOf(basis, tax.taxMinor, quote);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"draft:" + orgId}))`);
  const [{ next }] = await tx.select({ next: sql<number>`coalesce(max(${draftOrders.number}), 0) + 1` }).from(draftOrders).where(eq(draftOrders.orgId, orgId));
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const [row] = await tx.insert(draftOrders).values({
    orgId, id: randomUUIDv7(), legacyId, number: next, email: mail, customerId: input.customerId ?? null, currency, ...totals,
    shippingAddress: input.shippingAddress ?? null, billingAddress: input.billingAddress ?? null, shippingTitle: input.shipping?.title ?? null,
    taxExempt: basis.taxExempt, taxCalculationId: tax.calculationId, note: input.note ?? null, tags: input.tags ?? [], createdAt: now, updatedAt: now,
  }).returning();
  await queueEvent(tx, orgId, "draft_orders/create", draftPayload(row));
  return row;
}

async function lockDraft(tx: Tx, orgId: string, id: string): Promise<DraftRow> {
  const [d] = await tx.select().from(draftOrders).where(and(eq(draftOrders.orgId, orgId), eq(draftOrders.id, id))).for("update");
  if (!d) throw new WriteError(404, "draft order not found");
  return d;
}

/*
 * The writers of a draft row, and what each takes: erasure holds a customer and then the drafts that are theirs (privacy.ts); a merge holds both customers in id order
 * and then moves their drafts (merge.ts); an update, a create and a completion take the customers they name and the holder of the address they write (`lockHolders`, src/customer/holders.ts, which also
 * writes down the one lock order), then the draft; a delete takes only the draft and then needs no customer. A writer that took a draft first and then needed a customer (the order's foreign key, a draft
 * handed to a customer), or that took two customers out of id order, could wait for one of them while being waited for.
 */

export async function updateDraft(tx: Tx, orgId: string, id: string, expectedVersion: number, input: DraftInput, now: Date, quote?: DraftTaxQuote | null, afterLock?: (tx: Tx) => Promise<DraftInput | void>): Promise<DraftRow> {
  const [was] = await tx.select({ customerId: draftOrders.customerId }).from(draftOrders).where(and(eq(draftOrders.orgId, orgId), eq(draftOrders.id, id)));
  // The customers it names, the one it had, and the holder of an address it is given: all before the draft's row, in id order.
  await lockHolders(tx, orgId, { ids: [input.customerId, was?.customerId], emails: [input.email] });
  input = (await afterLock?.(tx)) ?? input;
  const d = await lockDraft(tx, orgId, id);
  if (d.version !== expectedVersion) throw new WriteError(409, `Version conflict. The current version is ${d.version}`);
  if (d.status === "completed") throw new WriteError(409, `draft #D${d.number} is completed; its order is the record now`);
  const basis = await basisOf(tx, orgId, d, input, true);
  const mode = await shopTaxMode(tx, orgId);
  // A shop that types its tax by hand: an exempt draft holds tax 0, so a draft that stops being exempt (its own flag, or given to a customer who is
  // not exempt) has no tax of its own to fall back to. The update is refused until the person types the tax again, 0 included (TR4-R1 C).
  if (mode === "none" && !basis.exempt && input.taxMinor === undefined && await wasExempt(tx, orgId, d)) {
    throw new WriteError(409, "this draft was tax exempt, so it holds no tax: send taxMinor with the tax to charge now (0 for none)");
  }
  const tax = draftTax(mode, basis, d, input, quote);
  const totals = totalsOf(basis, tax.taxMinor, quote);
  // Given to a customer: the address on it is stamped with who holds it now. The stamp trigger moves the stamp only when the address changes, and a draft given a customer who holds the address it
  // already carries (a leftover typed under an earlier holder of it) would keep the earlier holder's stamp, and a repeat of that person's erasure would take the new owner's address off it.
  const assigned = basis.customerId && basis.customerId !== d.customerId ? { emailHolderId: sql`base.cm_email_holder_at(${orgId}::uuid, ${basis.mail}, clock_timestamp())`, emailWrittenAt: sql`clock_timestamp()` } : {};
  const [row] = await tx.update(draftOrders).set({
    email: basis.mail, customerId: basis.customerId, ...totals, ...assigned, taxExempt: basis.taxExempt, taxCalculationId: tax.calculationId,
    shippingTitle: input.shipping === undefined ? d.shippingTitle : input.shipping?.title ?? null,
    shippingAddress: basis.shippingAddress, billingAddress: basis.billingAddress,
    note: input.note === undefined && d.customerId === basis.customerId ? d.note : input.note ?? null, tags: input.tags ?? d.tags, updatedAt: now, version: sql`${draftOrders.version} + 1`,
  }).where(and(eq(draftOrders.orgId, orgId), eq(draftOrders.id, id))).returning();
  await queueEvent(tx, orgId, "draft_orders/update", draftPayload(row));
  return row;
}

export async function deleteDraft(tx: Tx, orgId: string, id: string, expectedVersion: number): Promise<{ id: string; deleted: true }> {
  await deleteDrafts(tx, orgId, new Map([[id, expectedVersion]]));
  return { id, deleted: true };
}

export async function deleteDrafts(tx: Tx, orgId: string, versions: Map<string, number>) {
  const scope = and(eq(draftOrders.orgId, orgId), inArray(draftOrders.id, [...versions.keys()]));
  const rows = await tx.select().from(draftOrders).where(scope).orderBy(draftOrders.id).for("update");
  if (rows.length !== versions.size) throw new WriteError(404, "draft order not found");
  for (const d of rows) {
    if (d.version !== versions.get(d.id)) throw new WriteError(409, `Version conflict. The current version is ${d.version}`);
    if (d.status === "completed") throw new WriteError(409, `draft #D${d.number} is completed; it is the record of order ${d.completedOrderId}`);
  }
  await tx.delete(draftOrders).where(scope);
  for (const d of rows) {
    await queueEvent(tx, orgId, "draft_orders/delete", { id: Number(d.legacyId), admin_graphql_api_id: gid("DraftOrder", d.legacyId), name: `#D${d.number}` });
  }
  return { deleted: rows.length };
}

// ---- completion --------------------------------------------------------------------------------

/** Splits the order-level discount over the lines in proportion to what they cost; the odd units go to the lines with room, largest first. */
export function allocateDiscount(grosses: bigint[], discount: bigint): bigint[] {
  const total = grosses.reduce((n, g) => n + g, 0n);
  if (discount === 0n || total === 0n) return grosses.map(() => 0n);
  const shares = grosses.map((g) => (g * discount) / total);
  let left = discount - shares.reduce((n, s) => n + s, 0n);
  const order = grosses.map((g, i) => i).sort((a, b) => Number(grosses[b] - grosses[a]) || a - b);
  while (left > 0n) {
    let gave = false;
    for (const i of order) if (left > 0n && shares[i] < grosses[i]) { shares[i] += 1n; left -= 1n; gave = true; }
    if (!gave) break;
  }
  return shares;
}

export type CompletePayment = Pick<CheckoutDeps, "publicUrl" | "storefrontUrl" | "tag">;

const SESSION_LIFETIME_S = 24 * 3600 - 60;

export function sessionParams(d: DraftRow, orderId: string, couponId: string | undefined, pay: CompletePayment, now: Date, requestId?: string, startedAt?: Date): Stripe.Checkout.SessionCreateParams {
  const currency = d.currency.toLowerCase();
  const { shippingMinor } = draftGrossAmounts(d);
  const behavior = d.taxesIncluded ? { tax_behavior: "inclusive" as const } : {};
  const tags = { org_id: d.orgId, draft_order_id: d.id, order_id: orderId, ...(requestId ? { [REQUEST_METADATA]: requestId } : {}), ...tagMetadata(pay.tag) };
  return {
    mode: "payment", adaptive_pricing: { enabled: false },
    line_items: [
      ...d.lines.map((l) => ({ quantity: l.quantity, price_data: { currency, ...behavior, unit_amount: minorAsNumber(l.unitPriceMinor), product_data: { name: l.title, ...(l.variantTitle && l.variantTitle !== "Default Title" ? { description: l.variantTitle } : {}) } } })),
      ...(!d.taxesIncluded && d.taxMinor > 0n ? [{ quantity: 1, price_data: { currency, unit_amount: minorAsNumber(d.taxMinor), product_data: { name: "Tax" } } }] : []),
      ...(shippingMinor > 0n ? [{ quantity: 1, price_data: { currency, ...behavior, unit_amount: minorAsNumber(shippingMinor), product_data: { name: d.shippingTitle ?? "Shipping" } } }] : []),
    ],
    ...(couponId ? { discounts: [{ coupon: couponId }] } : {}),
    ...(d.email ? { customer_email: d.email } : {}),
    metadata: tags, payment_intent_data: { metadata: tags },
    expires_at: sessionExpiry(startedAt, now, SESSION_LIFETIME_S),
    success_url: `${pay.storefrontUrl}/?draft_order=${d.number}`, cancel_url: `${pay.storefrontUrl}/`,
  };
}

export function pendingPaymentInput(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw userError(400, ["paymentPending"], "Expected true or false.", "INVALID");
  return value;
}

export type Completed = { draft: DraftRow; order: typeof orders.$inferSelect; paymentUrl: string | null };

/**
 * Completes a draft. The Stripe calls happen between two transactions (never inside one); `requestId`, the governance request, is Stripe's
 * idempotency key, so a repeat after a crash gets the same session. A draft that was completed already returns its order and link unchanged.
 */
export async function completeDraft(db: Db, stripe: StripePort | undefined, pay: CompletePayment, orgId: string, requestId: string, id: string, expectedVersion: number, manualPayment = false, attempt: { resumed?: boolean; since?: Date } = {}): Promise<Completed> {
  const d = await db.select().from(draftOrders).where(and(eq(draftOrders.orgId, orgId), eq(draftOrders.id, id))).then((r) => r[0]);
  if (!d) throw new WriteError(404, "draft order not found");
  if (d.status === "completed") {
    const [order] = await db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, d.completedOrderId!)));
    return { draft: d, order, paymentUrl: d.paymentUrl };
  }
  if (d.version !== expectedVersion) throw new WriteError(409, `Version conflict. The current version is ${d.version}`);
  const customerExempt = (await draftCustomer(db, orgId, d.customerId, d.email))?.taxExempt === true;
  if (d.taxMinor > 0n && customerExempt) {
    throw new WriteError(409, "The customer is now tax exempt. Update the draft to remove tax before completing it.");
  }
  // A save takes an exempt draft's tax off (draftTax); one saved with both, before that, is saved again first.
  if (d.taxMinor > 0n && d.taxExempt) throw new WriteError(409, "This draft is tax exempt but still carries tax. Save the draft to remove it, then complete it.");
  // A shop on Stripe Tax does not take money for a draft whose tax was never calculated (no address yet, or Stripe could not answer): a save calculates it.
  if ((await shopTaxMode(db, orgId)) === "stripe_tax" && !d.taxExempt && !customerExempt) {
    if (!d.taxCalculationId) {
      const remedy = addressOf(d.shippingAddress) || addressOf(d.billingAddress) ? "Save the draft to try again." : "Add a shipping address and save the draft.";
      throw new WriteError(409, `The tax has not been calculated for this draft. ${remedy}`);
    }
    if (d.taxMinor > 0n && d.lines.some(line => line.taxMinor == null)) throw new WriteError(409, "Save this draft again to refresh its item tax before completing it.");
    if (Date.now() - d.updatedAt.getTime() > CALCULATION_LIFE_MS) throw new WriteError(409, "This draft's tax calculation is too old to record. Save the draft so the tax is calculated again, then complete it.");
  }
  if (!d.email) throw new WriteError(409, "the draft needs the customer's email before it can be completed");
  if (await erasedAddress(db, orgId, d.email)) throw new WriteError(409, ERASED_ADDRESS);
  if (!d.lines.length) throw new WriteError(409, "the draft has no lines");
  const now = new Date();
  // The order's id is the request's, so every try of this request names the same order to Stripe (the session's metadata) and the parameters of a retry
  // match the first try's: Stripe returns the first session for a key only when they do.
  const orderId = requestId;
  let session: { id: string; url: string | null } | null = null;
  if (!manualPayment && d.totalMinor > 0n) {
    if (!stripe) throw new WriteError(409, "Stripe is not configured on this server, so a payment link cannot be made");
    const unknown = (why: string) => Object.assign(
      new WriteError(502, `Stripe did not confirm the payment link (${why}). The request stays open: send it again with the same Idempotency-Key and no second link will be made.`),
      { outcomeUnknown: true },
    );
    try {
      // A retry looks for the session the earlier try made before it asks for another (that session already carries its coupon).
      if (attempt.resumed) {
        try { session = (await findSessionByRequest(stripe, requestId, attempt.since)) ?? null; } catch (error) {
          logger.warn("draft_order.session_lookup_failed", { orgId, draftId: id, requestId, reason: error instanceof Error ? error.message : String(error) });
          throw unknown("the sessions an earlier try made could not be looked up");
        }
      }
      if (!session) {
        requireStripeChargeCurrency(d.currency);
        const coupon = d.discountMinor > 0n ? await stripe.createCoupon({ amount_off: Number(d.discountMinor), currency: d.currency.toLowerCase(), duration: "once", name: `Draft #D${d.number}`, max_redemptions: 1 }, `${requestId}:coupon`, STRIPE_CLIENT_CALL) : undefined;
        session = await stripe.createSession(sessionParams(d, orderId, coupon?.id, pay, now, requestId, attempt.since), requestId, STRIPE_CLIENT_CALL);
        if (!session.url) throw new Error("Stripe returned a session without a URL");
      }
    } catch (error) {
      if (error instanceof WriteError) throw error;
      logger.error("draft_order.stripe_session_failed", error, { orgId, draftId: id });
      const why = error instanceof Error ? error.message : String(error);
      if (refusedByStripe(error)) throw new WriteError(502, `Stripe did not make the payment link: ${why}`);
      // A retry so long after the first run that the expiry had to move, whose lookup found no session: Stripe holds the first attempt and will never take this one.
      if (idempotencyMismatch(error) && attempt.resumed) throw new WriteError(409, LATE_RETRY_MESSAGE);
      throw unknown(why);
    }
  }
  try {
    return await withTx(db, async (tx) => {
      // The customers the order will name (the draft's and the holder of its address) before the draft's row, in id order; a version that moved since the read above is refused below.
      await lockHolders(tx, orgId, { ids: [d.customerId], emails: [d.email] });
      const draft = await lockDraft(tx, orgId, id);
      if (draft.status === "completed") throw new WriteError(409, `draft #D${draft.number} was completed by another request`);
      if (draft.version !== expectedVersion) throw new WriteError(409, `Version conflict. The current version is ${draft.version}`);
      // An erasure that ran since the read above took the address off the draft (it does not move the version): there is nobody to make the order for.
      if (!draft.email) throw new WriteError(409, "the draft needs the customer's email before it can be completed");
      const order = await placeOrder(tx, draft, orderId, session, manualPayment, now);
      const [after] = await tx.update(draftOrders).set({
        status: "completed", completedOrderId: order.id, completedAt: now, paymentUrl: session?.url ?? null, stripeCheckoutSessionId: session?.id ?? null, updatedAt: now, version: sql`${draftOrders.version} + 1`,
      }).where(and(eq(draftOrders.orgId, orgId), eq(draftOrders.id, id))).returning();
      await queueEvent(tx, orgId, "draft_orders/update", draftPayload(after));
      return { draft: after, order, paymentUrl: after.paymentUrl };
    });
  } catch (error) {
    // The session nobody will pay must not stay payable.
    if (session && stripe) await stripe.expireSession(session.id, STRIPE_CLIENT_CALL).catch((e) => logger.error("draft_order.orphan_session_not_expired", e, { orgId, draftId: id, sessionId: session!.id }));
    throw error;
  }
}

/** The order a draft becomes: customer by email, lines with the discount spread over them, stock committed, `orders/create` queued. */
async function placeOrder(tx: Tx, d: DraftRow, orderId: string, session: { id: string } | null, manualPayment: boolean, now: Date) {
  const orgId = d.orgId;
  // The order's number first (src/db/shop-counters.ts): it holds the shop's counter row to the commit, before the stock below (the lock order).
  // Its legacy ids follow, once it is known whether a customer is made.
  const { orderNumber } = await allocateOrderCountersInTx(tx, orgId, 0);
  const email = d.email!;
  let [customer] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.email, email)));
  if (customer?.redactedAt) throw new WriteError(409, "that customer was redacted; use another email");
  if (!customer && await erasedAddress(tx, orgId, email)) throw new WriteError(409, ERASED_ADDRESS);
  const legacyIds = (await allocateLegacyIdsInTx(tx, orgId, customer ? 1 : 2))!; // the number above proved the shop's counters exist
  if (!customer) {
    // A paid checkout's order (whose ids come from a preallocated block, without the counter row) or a sign-in may make this address's customer
    // at the same moment: the insert yields to the row that won, waiting for its commit, and the order names that one.
    [customer] = await tx.insert(customers).values({ orgId, id: randomUUIDv7(), legacyId: legacyIds[0], email, createdAt: now, updatedAt: now })
      .onConflictDoNothing({ target: [customers.orgId, customers.email] }).returning();
    customer ??= (await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.email, email))))[0];
    if (!customer) throw new WriteError(409, "the customer for this email changed while the order was placed; complete the draft again");
    if (customer.redactedAt) throw new WriteError(409, "that customer was redacted; use another email");
  }
  const orderLegacyId = legacyIds[legacyIds.length - 1];

  const { shippingMinor } = draftGrossAmounts(d);
  const placement = draftPlacement({ ...d, shippingMinor });
  const [order] = await tx.insert(orders).values({
    orgId, id: orderId, legacyId: orderLegacyId, number: orderNumber, checkoutId: null, customerId: customer.id, email, currency: d.currency,
    taxesIncluded: d.taxesIncluded, shippingTaxMinor: placement.shippingTaxMinor, subtotalMinor: d.subtotalMinor, discountMinor: d.discountMinor, shippingMinor: d.shippingMinor, taxMinor: d.taxMinor, totalMinor: d.totalMinor, taxCalculationId: d.taxCalculationId,
    manualPayment, stripeAmountTotalMinor: manualPayment ? 0n : d.totalMinor, financialStatus: d.totalMinor === 0n ? "paid" : "pending",
    shippingAddress: d.shippingAddress, billingAddress: d.billingAddress, shippingMethod: d.shippingTitle ? { title: d.shippingTitle, amountMinor: shippingMinor.toString() } : null,
    note: d.note, tags: d.tags, stripeCheckoutSessionId: manualPayment ? `manual_${orderId}` : session?.id ?? `draft_${d.id}`, draftOrderId: d.id, placedAt: now, createdAt: now, updatedAt: now,
  }).returning();
  const bundled = await bundleParts(tx, orgId, d.lines.flatMap((l) => (l.variantId ? [l.variantId] : [])));
  await tx.insert(orderLines).values(placement.lines.map((l) => ({
    orgId, id: randomUUIDv7(), orderId, variantId: l.variantId, productId: l.productId, productTitle: l.title, variantTitle: l.variantTitle || "Default Title", sku: l.sku,
    quantity: l.quantity, unitPriceMinor: BigInt(l.unitMinor), discountMinor: BigInt(l.discountMinor), taxMinor: BigInt(l.taxMinor!), taxRecoveryState: "known" as const, taxReference: d.taxCalculationId ? l.reference : null, requiresShipping: l.requiresShipping, attributes: l.attributes ?? [], components: (l.variantId && bundled.get(l.variantId)) || [],
  })));
  if (d.discountMinor > 0n) await tx.insert(orderDiscounts).values({ orgId, id: randomUUIDv7(), orderId, code: "DRAFT", kind: "fixed_amount", amountMinor: d.discountMinor });

  // Stock: tracked variants are committed now, from the default location first. Not enough of it is a refusal, and the whole completion rolls back.
  for (const [variantId, quantity] of [...perVariant(d.lines.map((l) => ({ variantId: l.variantId, quantity: l.quantity, components: (l.variantId && bundled.get(l.variantId)) || [] })))].sort(([a], [b]) => a.localeCompare(b))) {
    const at = await stockLocation(tx, orgId, orderId, variantId, true);
    if (at) await move(tx, orgId, { variantId, locationId: at, committed: quantity, reason: "order_placed", refType: "order", refId: orderId });
  }
  await syncFulfillmentOrders(tx, order, now);
  const createdEventId = randomUUIDv7();
  const assessed = await assessOrder(tx, orgId, orderId, now, { deferEvent: true });
  await queueOrderCreated(tx, assessed.order, {}, createdEventId);
  if (assessed.order.financialStatus === "paid") {
    await queueOrderPaid(tx, assessed.order, { timing: "placement", riskAssessment: assessed }); // a draft with nothing to pay
  }
  await assessed.queueRiskEvent?.();
  if (assessed.order.financialStatus === "paid") {
    const [fresh] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId)));
    if (fresh) return fresh;
  }
  return assessed.order;
}

// ---- reads -------------------------------------------------------------------------------------

export function draftView(d: DraftRow) {
  const { subtotalMinor, shippingMinor } = draftGrossAmounts(d);
  return {
    id: d.id, legacyId: d.legacyId.toString(), name: `#D${d.number}`, number: d.number, status: d.status, email: d.email, customerId: d.customerId, currency: d.currency,
    lines: d.lines.map((l) => ({ ...l, attributes: l.attributes ?? [] })), totals: { subtotalMinor: subtotalMinor.toString(), discountMinor: d.discountMinor.toString(), shippingMinor: shippingMinor.toString(), taxMinor: d.taxMinor.toString(), totalMinor: d.totalMinor.toString() },
    taxExempt: d.taxExempt, taxesIncluded: d.taxesIncluded,
    shippingTitle: d.shippingTitle, shippingAddress: d.shippingAddress, billingAddress: d.billingAddress, note: d.note, tags: d.tags,
    orderId: d.completedOrderId, completedAt: d.completedAt?.toISOString() ?? null, paymentUrl: d.paymentUrl, created: d.createdAt.toISOString(), updatedAt: d.updatedAt.toISOString(), version: d.version,
  };
}

/** The draft with where its tax stands (see taxStatusOf). `taxExempt` is the effective exemption: the draft's own flag or its customer's. */
export async function draftViewWithTax(db: Queryable, d: DraftRow) {
  const mode = await shopTaxMode(db, d.orgId);
  const exempt = d.taxExempt || (await draftCustomer(db, d.orgId, d.customerId, d.email))?.taxExempt === true;
  const status = taxStatusOf(mode, d, exempt);
  const pendingReason = addressOf(d.shippingAddress) || addressOf(d.billingAddress) ? "calculation_unavailable" : "no_address";
  return { ...draftView(d), taxExempt: exempt, tax: { status, ...(status === "pending" ? { pendingReason } : {}) } };
}

export async function listDrafts(db: Db, orgId: string, opts: number | { limit?: number; tag?: string } = 50) {
  const limit = typeof opts === "number" ? opts : opts.limit ?? 50;
  const tag = typeof opts === "number" ? undefined : opts.tag;
  const where = tag
    ? and(eq(draftOrders.orgId, orgId), sql`${draftOrders.tags} @> array[${tag}]::text[]`)
    : eq(draftOrders.orgId, orgId);
  const rows = await db.select().from(draftOrders).where(where).orderBy(desc(draftOrders.createdAt), desc(draftOrders.number)).limit(limit);
  return { draftOrders: rows.map(draftView) };
}

export async function getDraft(db: Db, orgId: string, id: string) {
  const [d] = await db.select().from(draftOrders).where(and(eq(draftOrders.orgId, orgId), eq(draftOrders.id, id)));
  if (!d) throw new WriteError(404, "draft order not found");
  return { draftOrder: await draftViewWithTax(db, d) };
}

