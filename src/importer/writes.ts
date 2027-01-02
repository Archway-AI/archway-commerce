// The importer's own writes: customers, historical orders, product media and the run record. Each runs inside the caller's transaction (the
// governed executor's) and changes only what differs, so a rerun with the same file writes nothing.
// Nothing here reaches Stripe, the mail queue or the stock ledger: an imported order is history, not a sale. An imported order, and a customer
// the importer sends (source "import"), queue no outbox row unless the request sets liveEvents: true (quiet.ts).
import { queueNotice } from "../email/notice-queue.ts";
import { createHash, randomUUIDv7 } from "node:crypto";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { bumpOrderNumberFloorInTx, lockOrderNumberInTx } from "../db/shop-counters.ts";
import {
  carts, checkouts, customers, discountCodes, fulfillmentLines, fulfillments, importRuns, locations, media, orderDiscounts, orderLines, orders, outbox,
  paymentTransactions, products, redactedEmails, refundLines, refunds, variants,
} from "../db/schema.ts";
import { allocateLegacyIds, lockProduct, requireVersion } from "../admin/catalog.ts";
import { queueProduct } from "../admin/events.ts";
import { storedSources } from "../catalog/media-view.ts";
import { queueOrderCancelled, queueOrderCreated } from "../orders/common.ts";
import { queueRefundCreated } from "../orders/refund-webhook.ts";
import { WriteError } from "../admin/input.ts";
import { allocateByWeight as allocate } from "../money/allocate.ts";
import { maxMinor, minMinor, minorAsNumber, multiplyMinor, positiveMinor, shareMinor, subtractMinor, sumMinor } from "../money/money.ts";
import { shareOverTakers, splitTaxInclusiveLine, spreadOverRows as spread } from "../money/tax-inclusive.ts";
import type { NetRow } from "../money/tax-inclusive.ts";
import { createAddressIn, listAddresses } from "../customer/addresses.ts";
import { HoldersBusy, lockHolders, lockWaitFailed } from "../customer/holders.ts";
import { emailHash } from "../customer/privacy.ts";
import { recordConsentIn } from "../customer/consent.ts";
import { customerPayload, queueCustomerEvent } from "../customer/events.ts";
import { emailTaken, isEmailTaken } from "../customer/profile-input.ts";
import { canImportSmsConsent, checkSmsConsentTime, endSmsConsentForNewPhone, noSmsConsent, recordSmsConsentIn, smsConsentView } from "../customer/sms-consent.ts";
import { mailingAddress } from "../orders/address.ts";
import { rawDisplayCurrentTotal } from "../orders/edit.ts";
import { CURRENT_TOTAL_DELTA, REFUND_EXCESS, SHIPPING_DISCOUNT, discountOffShipping, OWN_LINE_DISCOUNTS, RETAINED_RETURN_FEES, STATED_REFUNDS, STATED_SUBTOTAL, statedSubtotalOf, type StatedBeyondPaid } from "../orders/imported-refunds.ts";
import { customerInput, type CustomerPatch, type OrderImport } from "./input.ts";
import { importTx } from "./quiet.ts";
import type { mediaInput, runInput } from "./input.ts";

const same = (a: string | null | undefined, b: string | null | undefined) => (a ?? null) === (b ?? null);
const blank = (v: string | null | undefined) => (v == null || v.trim() === "" ? null : v.trim());
function normalizeTags(raw: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of raw) {
    const trimmed = t.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

// ---- customers ---------------------------------------------------------------------------------

/** Imported consent never overrides a decision taken later: it applies when there is none yet, or when the file's own date is newer than the one on record. A staff member's own decision (source `admin`) always applies. */
async function applyConsent(
  tx: Tx, orgId: string, customerId: string, consent: CustomerPatch["emailMarketingConsent"], now: Date,
  source: "admin" | "import" = "import", previousAt?: Date | null,
) {
  if (!consent || (consent.marketingState !== "SUBSCRIBED" && consent.marketingState !== "UNSUBSCRIBED")) return false;
  const [c] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId)));
  const at = consent.consentUpdatedAt ?? null;
  const lastDecision = previousAt ?? c.marketingConsentAt;
  if (source === "import" && lastDecision && !(at && at > lastDecision)) return false;
  if (source === "admin" && at && lastDecision && at < lastDecision) {
    throw new WriteError(400, "consentUpdatedAt is older than the email consent already on record", [{ field: ["emailMarketingConsent", "consentUpdatedAt"], message: "consentUpdatedAt is older than the email consent already on record", code: "INVALID" }]);
  }
  const state = consent.marketingState === "SUBSCRIBED" ? "subscribed" : "unsubscribed";
  const before = c.version;
  const updated = await recordConsentIn(tx, orgId, customerId, state, source, at ?? now);
  return !!updated && updated.version !== before;
}

async function addAddresses(tx: Tx, orgId: string, customerId: string, list: NonNullable<CustomerPatch["addresses"]>, now: Date) {
  let added = 0;
  for (const a of list) {
    const result = await createAddressIn(tx, orgId, customerId, {
      address1: a.address1, address2: blank(a.address2), city: blank(a.city), company: blank(a.company), countryCode: a.countryCode,
      firstName: blank(a.firstName), lastName: blank(a.lastName), phoneNumber: blank(a.phone), zip: blank(a.zip), zoneCode: blank(a.provinceCode),
    }, false, now);
    if (!result.errors.length) { added++; continue; }
    if (result.errors.every((e) => e.code === "CUSTOMER_ADDRESS_ALREADY_EXISTS")) continue;
    throw new WriteError(400, `addresses: ${result.errors.map((e) => e.message).join("; ")}`);
  }
  return added;
}

const customerSummary = (c: typeof customers.$inferSelect) => ({ id: c.id, legacyId: Number(c.legacyId), version: c.version });

/** Whether this address belongs to a person who was redacted. Their data is gone and stays gone: nothing is written for them. */
export async function isRedactedEmail(tx: Pick<Tx, "select">, orgId: string, email: string) {
  const [hit] = await tx.select({ h: redactedEmails.emailSha256 }).from(redactedEmails).where(and(eq(redactedEmails.orgId, orgId), eq(redactedEmails.emailSha256, emailHash(email))));
  return !!hit;
}

export async function createCustomer(live: Tx, orgId: string, patch: CustomerPatch, now = new Date()) {
  const tx = patch.source === "import" ? importTx(live, patch.liveEvents) : live;
  if (!patch.email) throw new WriteError(400, "email is required");
  if (await isRedactedEmail(tx, orgId, patch.email)) throw new WriteError(409, "this person was redacted at their request; they are not recreated");
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const [row] = await tx.insert(customers).values({
    orgId, id: randomUUIDv7(), legacyId, email: patch.email, firstName: blank(patch.firstName), lastName: blank(patch.lastName), phone: blank(patch.phone),
    shopifyId: patch.shopifyId, locale: blank(patch.locale), taxExemptions: patch.taxExemptions, tags: patch.tags, note: patch.note, taxExempt: patch.taxExempt, createdAt: now, updatedAt: now,
  }).onConflictDoNothing({ target: [customers.orgId, customers.email] }).returning();
  if (!row) throw emailTaken();
  await queueCustomerEvent(tx, orgId, "customers/create", customerPayload(row));
  if (patch.addresses) await addAddresses(tx, orgId, row.id, patch.addresses, now);
  await applyConsent(tx, orgId, row.id, patch.emailMarketingConsent, now, patch.source);
  if (patch.smsMarketingConsent) await recordSmsConsentIn(tx, orgId, row.id, patch.smsMarketingConsent, patch.source ?? "admin", now);
  const [final] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, row.id)));
  return customerSummary(final);
}

export async function updateCustomer(live: Tx, orgId: string, id: string, expected: number, patch: CustomerPatch, now = new Date()) {
  const tx = patch.source === "import" ? importTx(live, patch.liveEvents) : live;
  // An erasure can take the row after the request was recorded. A lock failure here precedes every write, so the same claim can run again.
  const [current] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, id))).for("update").catch((error: unknown) => {
    if (lockWaitFailed(error)) throw new HoldersBusy();
    throw error;
  });
  if (!current || current.redactedAt) throw new WriteError(404, "customer not found");
  requireVersion(expected, current.version);
  const set: Partial<typeof customers.$inferInsert> = {};
  if (patch.email !== undefined && patch.email !== current.email) {
    if (await isRedactedEmail(tx, orgId, patch.email)) throw new WriteError(409, "this person was redacted at their request; they are not recreated");
    const [taken] = await tx.select({ id: customers.id }).from(customers).where(and(eq(customers.orgId, orgId), eq(customers.email, patch.email)));
    if (taken) throw emailTaken();
    set.email = patch.email;
    // An active opt-in and its collection details belong to the old address.
    // Keep its time for the stale-write check on a replacement decision.
    set.acceptsMarketing = false;
    set.marketingConsentAt = null;
    set.marketingConsentSource = null;
  }
  if (patch.taxExemptions !== undefined && patch.taxExemptions.join() !== current.taxExemptions.join()) set.taxExemptions = patch.taxExemptions;
  if (patch.locale !== undefined && !same(blank(patch.locale), current.locale)) set.locale = blank(patch.locale);
  if (patch.firstName !== undefined && !same(blank(patch.firstName), current.firstName)) set.firstName = blank(patch.firstName);
  if (patch.lastName !== undefined && !same(blank(patch.lastName), current.lastName)) set.lastName = blank(patch.lastName);
  if (patch.phone !== undefined && !same(blank(patch.phone), current.phone)) set.phone = blank(patch.phone);
  if (patch.shopifyId !== undefined && patch.shopifyId !== current.shopifyId) set.shopifyId = patch.shopifyId;
  if (patch.tags !== undefined && JSON.stringify([...patch.tags].sort()) !== JSON.stringify([...current.tags].sort())) set.tags = patch.tags;
  if (patch.note !== undefined && !same(blank(patch.note), current.note)) set.note = blank(patch.note);
  if (patch.taxExempt !== undefined && patch.taxExempt !== current.taxExempt) set.taxExempt = patch.taxExempt;
  const smsConsent = patch.smsMarketingConsent;
  const hasSmsDecision = smsConsent && (patch.source !== "import" || canImportSmsConsent(smsConsent, current.smsConsentAt));
  if ("phone" in set) {
    if (hasSmsDecision) {
      checkSmsConsentTime(smsConsent.consentUpdatedAt ?? now, current.smsConsentAt);
      // A matching opt-in on a different phone is a new decision. Clear the
      // previous snapshot so deduplication cannot reuse its time or location.
      Object.assign(set, noSmsConsent);
    } else {
      await endSmsConsentForNewPhone(tx, orgId, id, now, patch.source ?? "admin");
    }
  }
  if (Object.keys(set).length) {
    const [row] = await tx.update(customers).set({ ...set, updatedAt: now, version: sql`${customers.version} + 1` }).where(and(eq(customers.orgId, orgId), eq(customers.id, id))).returning();
    await queueCustomerEvent(tx, orgId, "customers/update", customerPayload(row));
    // The new address is told the account moved to it. An import is a bulk copy of another shop's data, so it mails nobody.
    if (set.email && patch.source !== "import") await queueNotice(tx, orgId, "customers/email_changed", { id: String(row.legacyId) });
  }
  if (patch.addresses) await addAddresses(tx, orgId, id, patch.addresses, now);
  const decided = await applyConsent(tx, orgId, id, patch.emailMarketingConsent, now, patch.source, current.marketingConsentAt);
  if (set.email && !decided && (current.acceptsMarketing || current.marketingConsentAt)) {
    await recordConsentIn(tx, orgId, id, "unsubscribed", patch.source ?? "admin", now);
  }
  if (hasSmsDecision) await recordSmsConsentIn(tx, orgId, id, smsConsent, patch.source ?? "admin", now);
  const [final] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, id)));
  return customerSummary(final);
}

export async function readCustomerByEmail(tx: Pick<Tx, "select">, orgId: string, email: string) {
  const [c] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.email, email.trim().toLowerCase())));
  if (!c) return (await isRedactedEmail(tx, orgId, email)) ? { redacted: true as const } : null;
  const addresses = c.redactedAt ? [] : await listAddresses(tx as Tx, orgId, c.id);
  return {
    redacted: c.redactedAt !== null, id: c.id, legacyId: Number(c.legacyId), version: c.version, email: c.email, firstName: c.firstName, lastName: c.lastName, phone: c.phone,
    shopifyId: c.shopifyId, tags: c.tags, note: c.note, taxExempt: c.taxExempt, smsMarketingConsent: smsConsentView(c),
    acceptsMarketing: c.acceptsMarketing, marketingConsentAt: c.marketingConsentAt?.toISOString() ?? null,
    addresses: addresses.map((a) => ({ address1: a.address1, address2: a.address2, city: a.city, company: a.company, countryCode: a.countryCode, firstName: a.firstName, lastName: a.lastName, phone: a.phone, provinceCode: a.zoneCode, zip: a.zip, isDefault: a.isDefault })),
  };
}

// ---- product media -----------------------------------------------------------------------------

type MediaRow = typeof media.$inferSelect;
type MediaItem = ReturnType<typeof mediaInput>["media"][number];

/** The columns one item sets on `row`, only those that differ. A field left out keeps its value; a new preview address drops the old one's size. */
function mediaChanges(row: MediaRow, m: MediaItem, position: number): Partial<MediaRow> {
  const newPreview = m.previewUrl !== undefined && m.previewUrl !== row.previewUrl;
  const want: Partial<MediaRow> = {
    alt: blank(m.alt), position, kind: m.kind, mimeType: m.mimeType, previewUrl: m.previewUrl,
    previewWidth: m.previewWidth === undefined && newPreview ? null : m.previewWidth,
    previewHeight: m.previewHeight === undefined && newPreview ? null : m.previewHeight,
    sources: m.sources && storedSources(m.sources),
  };
  const now = { ...row, sources: storedSources(row.sources) };
  return Object.fromEntries(Object.entries(want).filter(([name, value]) => value !== undefined && JSON.stringify(value) !== JSON.stringify(now[name as Exclude<keyof MediaRow, "legacyId" | "imageLegacyId">])));
}

export async function setProductMedia(tx: Tx, orgId: string, productId: string, input: ReturnType<typeof mediaInput>) {
  const product = await lockProduct(tx, orgId, productId);
  const existing = await tx.select().from(media).where(and(eq(media.orgId, orgId), eq(media.productId, productId))).orderBy(asc(media.position));
  const byUrl = new Map(existing.map((m) => [m.url, m]));
  let added = 0, updated = 0, linked = 0, removed = 0;
  const keepUrls = new Set(input.media.map((m) => m.originalSource));
  if (input.replace) {
    const goneIds = existing.filter((m) => !keepUrls.has(m.url)).map((m) => m.id);
    if (goneIds.length > 0) {
      await tx.delete(media).where(and(eq(media.orgId, orgId), eq(media.productId, productId), inArray(media.id, goneIds)));
      removed = goneIds.length;
    }
  }
  let nextPosition = 0;
  if (!input.replace) {
    const [last] = await tx.select({ next: sql<number>`coalesce(max(${media.position}), -1) + 1` })
      .from(media)
      .where(and(eq(media.orgId, orgId), eq(media.productId, productId)));
    nextPosition = Number(last?.next ?? 0);
  }
  for (const [index, m] of input.media.entries()) {
    let row = byUrl.get(m.originalSource);
    if (!row) {
      const position = input.replace ? index : nextPosition++;
      const [legacyId] = await allocateLegacyIds(tx, orgId);
      [row] = await tx.insert(media).values({ orgId, id: randomUUIDv7(), legacyId, productId, position, kind: m.kind ?? "image", url: m.originalSource, alt: blank(m.alt),
        mimeType: m.mimeType, previewUrl: m.previewUrl, previewWidth: m.previewWidth, previewHeight: m.previewHeight, sources: storedSources(m.sources) }).returning();
      byUrl.set(m.originalSource, row);
      added++;
    } else {
      const position = input.replace ? index : row.position;
      const set = mediaChanges(row, m, position);
      if (Object.keys(set).length) {
        await tx.update(media).set(set).where(and(eq(media.orgId, orgId), eq(media.id, row.id)));
        updated++;
      }
    }
    const matching = or(m.variantIds?.length ? inArray(variants.id, m.variantIds) : undefined,
      m.variantSkus?.length ? inArray(variants.sku, m.variantSkus) : undefined);
    if (matching) {
      const done = await tx.update(variants).set({ mediaId: row.id, version: sql`${variants.version} + 1` })
        .where(and(eq(variants.orgId, orgId), eq(variants.productId, productId), matching, sql`${variants.mediaId} is distinct from ${row.id}`)).returning({ id: variants.id });
      linked += done.length;
    }
  }
  if (added || updated || linked || removed) {
    const [row] = await tx.update(products).set({ updatedAt: sql`now()` }).where(and(eq(products.orgId, orgId), eq(products.id, productId))).returning();
    await queueProduct(tx, "products/update", row);
  }
  return { id: product.id, version: product.version, added, updated, removed, linkedVariants: linked };
}

// ---- historical orders -------------------------------------------------------------------------

const lineTax = (l: OrderImport["lineItems"][number]) => l.taxMinor ?? sumMinor((l.taxLines ?? []).map((t) => t.amountMinor));

/**
 * The order's money as Archway stores it: tax on top of the lines and the shipping, total = subtotal - discount + shipping + tax (db/0001).
 * Shopify's own amounts are kept; nothing is priced again. The order's discount is spread over lines that carry none of their own.
 * A tax-included order (Shopify taxesIncluded) holds its tax inside the line prices and the shipping. Its lines and shipping are stored without
 * the tax Shopify's tax lines put inside them, and its tax is Shopify's, so the tax is not sold as goods or shipping. A line's price without its
 * tax is a whole number of minor units per unit only when it divides by the quantity: else the line is stored as two rows, the remainder's
 * units a minor unit above the rest (100 x 0.03 with 0.50 tax inside: 50 at 0.03 and 50 at 0.02), so gross sales are exactly the goods without
 * tax and no discount is invented (Codex IMPREV2 #1). Each row's tax is what puts its unit price with tax back at Shopify's, and the line's
 * discount is shared over its rows by their worth. When the tax lines do not add up
 * to the order's tax, the order is stored as before: prices as Shopify listed them, the tax inside them. `taxesIncluded` is Shopify's flag, or
 * for a file without it (a CSV export) a guess from a tax that is not the remainder of the total, and names the order's attribute only;
 * `taxInside` is what the order row's taxes_included says: the tax was taken out of the lines and the shipping (a stored fact the webhooks and
 * the refunds read). `listedWithTax` is an order Shopify calls tax-included that is stored as listed (a tip, or a taxed shipping whose tax lines
 * the file lacks, keeps the tax lines from rebuilding the total): its prices hold the tax, so no tax is split out of its lines, its shipping or
 * its refunds, and its tax is the remainder of the total, so the tax is counted once.
 * `shippingTax` is the tax Shopify's shipping lines state (at most the order's tax), or null when they state none. It is the order row's
 * shipping_tax_minor, so a refund preview gives the shipping its own tax and the merchandise none of it (src/orders/refund-calc.ts).
 */
/** One stored order line of a source line: a source line is one row, or two when its price without tax is not whole minor units a unit. */
type LineRow = NetRow;

/**
 * What the source's returns kept as fees (a restocking fee, a return shipping fee), as Shopify's refund records name it: a refund with a RETURN line
 * that paid more than nothing names its returned lines (their subtotals, with their tax when tax is added on top) and its shipping (with its tax
 * when added on top), and pays that less the fee. A RETURN refund that paid nothing is an even exchange, not a fee (live order #1027). The rule is
 * scripts/oracle/recompute.ts retainedReturnFee's, with the shipping's added tax counted as the lines' is.
 */
export function keptReturnFees(o: OrderImport): bigint {
  const added = o.taxesIncluded !== true;
  return sumMinor((o.refunds ?? []).map((r) => {
    const back = (r.lineItems ?? []).filter((l) => l.restockType === "RETURN");
    if (r.amountMinor <= 0n || !back.length) return 0n;
    const named = sumMinor([...back.map((l) => sumMinor([l.subtotalMinor, added ? l.taxMinor : 0n])), r.shippingMinor ?? 0n, added ? r.shippingTaxMinor ?? 0n : 0n]);
    return positiveMinor(subtractMinor(named, r.amountMinor));
  }));
}

function orderMoney(o: OrderImport) {
  const shippingTaxes = (o.shippingLines ?? []).flatMap((line) => (line.taxLines ?? []).map((t) => t.amountMinor));
  const own = sumMinor(o.lineItems.map((l) => l.discountMinor ?? 0n));
  const shopifyDiscount = o.discountMinor ?? own;
  const listedGoods = sumMinor(o.lineItems.map((l) => multiplyMinor(l.priceMinor, BigInt(l.quantity))));
  const listedShipping = o.shippingMinor ?? 0n;
  const listedRemainder = subtractMinor(sumMinor([o.totalMinor, shopifyDiscount]), listedGoods, listedShipping);
  if (listedRemainder < 0n) throw new WriteError(400, `totalMinor ${o.totalMinor} is less than the lines, discount and shipping add up to`);
  // Shopify adds what its returns kept as fees to the order's total (live order #1026: 1,509.90 = 1,399.90 + 110.00 kept), so the fees come out of
  // the total before the tax is read as its remainder: a fee is not tax. The refunds that kept them name them; the total holds them only where they
  // fit, and not where it adds up without them: its remainder is then the tax it adds on top of the prices, none when the prices hold it. So a fee
  // equal to a tax-included order's tax is still a fee (Codex IS1REV1 P2-1). The order is stored as placed; the fees are kept apart
  // (shopify_history, RETAINED_RETURN_FEES).
  const kept = keptReturnFees(o);
  const addsUpWithoutFees = o.taxesIncluded !== true && o.taxMinor === listedRemainder;
  const fees = kept <= listedRemainder && !addsUpWithoutFees ? kept : 0n;
  const placed = subtractMinor(o.totalMinor, fees);
  const subtotal = statedSubtotalOf(o, placed);
  const off = subtotal === null
    ? discountOffShipping(o.shippingLines, { shippingMinor: listedShipping, discountMinor: shopifyDiscount }) ?? 0n
    : subtractMinor(shopifyDiscount, subtractMinor(listedGoods, subtotal));
  // Some historical exports report shippingMinor already net of the shipping discount while discountMinor still carries both merchandise and
  // shipping discounts (for example a $0 subscriber-credit order with a free-shipping code). When the total discount exceeds the listed goods
  // and the stated subtotal reconciles with shippingMinor as charged (and not with shippingMinor less the shipping discount), separate the
  // shipping discount without deducting it from shipping a second time or counting it in the tax remainder.
  const taxOptions = o.taxesIncluded === true ? [0n] : o.taxesIncluded === false ? [o.taxMinor ?? 0n] : [0n, o.taxMinor ?? 0n];
  const grossShippingFits = subtotal !== null && off <= listedShipping
    && taxOptions.some((t) => sumMinor([subtotal, subtractMinor(listedShipping, off), t]) === placed);
  const netShippingFits = subtotal !== null && off > 0n
    && taxOptions.some((t) => sumMinor([subtotal, listedShipping, t]) === placed);
  const shippingAlreadyNet = shopifyDiscount > listedGoods && !grossShippingFits && netShippingFits;
  const priced = (included: boolean) => {
    const net = o.lineItems.map((l) => subtractMinor(multiplyMinor(l.priceMinor, BigInt(l.quantity)), included ? lineTax(l) : 0n));
    if (net.some((n) => n < 0n)) return null;
    // Keep the original discount allocation whenever it fits. Removing included tax can change that limit.
    const gross = sumMinor(net);
    const shippingDiscount = shippingAlreadyNet
      ? off
      : shopifyDiscount > gross && off <= listedShipping ? off : 0n;
    const merchandiseDiscount = subtractMinor(shopifyDiscount, shippingDiscount);
    if (merchandiseDiscount > gross || (shippingDiscount > 0n && !o.linesHoldWholeDiscount && own > merchandiseDiscount)) return null;
    const shares = own === merchandiseDiscount ? o.lineItems.map((l) => l.discountMinor ?? 0n) : allocate(merchandiseDiscount, net);
    const lines = o.lineItems.map((l, i): LineRow[] => {
      const q = BigInt(l.quantity);
      const stated = lineTax(l);
      if (!included || q === 0n) return [{ quantity: q, unitPriceMinor: l.priceMinor, discountMinor: shares[i], taxMinor: stated }];
      return splitTaxInclusiveLine({ quantity: q, grossMinor: multiplyMinor(l.priceMinor, q), discountMinor: shares[i], taxMinor: stated });
    });
    const shippingTax = included ? sumMinor(shippingTaxes) : 0n;
    const storedShipping = shippingAlreadyNet
      ? subtractMinor(listedShipping, shippingTax)
      : subtractMinor(listedShipping, shippingDiscount, shippingTax);
    return { lines, gross, discount: merchandiseDiscount, shippingDiscount, subtotal, shipping: storedShipping,
      spreadFreight: shippingDiscount > 0n && o.linesHoldWholeDiscount && own === shopifyDiscount,
      ownDiscounts: own === merchandiseDiscount && (o.linesHoldWholeDiscount !== true || shippingDiscount > 0n) };
  };
  const beforeTax = (p: { gross: bigint; discount: bigint; shipping: bigint }) => sumMinor([subtractMinor(p.gross, p.discount), p.shipping]);
  const plain = priced(false);
  if (!plain) throw new WriteError(400, "discountMinor is more than the lines are worth");
  const remainder = subtractMinor(listedRemainder, fees, shippingAlreadyNet ? off : 0n);
  const shopifyTax = o.taxMinor ?? 0n;
  const taxesIncluded = o.taxesIncluded ?? (shopifyTax > 0n && remainder !== shopifyTax);
  // Archway's own export says an order was stored as listed (src/importer/export-orders.ts): its prices hold the tax, so none is taken out again.
  const inside = taxesIncluded && shopifyTax > 0n && o.pricesHoldTax !== true ? priced(true) : null;
  if (inside && inside.shipping >= 0n && sumMinor([beforeTax(inside), shopifyTax]) === placed) {
    return { ...inside, tax: shopifyTax, shippingTax: shippingTaxes.length ? minMinor(sumMinor(shippingTaxes), shopifyTax) : null, taxesIncluded, taxInside: true, listedWithTax: false, total: placed, fees };
  }
  const listedWithTax = o.taxesIncluded === true;
  return { ...plain, tax: remainder, shippingTax: shippingTaxes.length && !listedWithTax ? minMinor(sumMinor(shippingTaxes), remainder) : null, taxesIncluded, taxInside: false, listedWithTax, total: placed, fees };
}

/**
 * What one Shopify refund gave back, as a refund record holds it: its line items (units, subtotal, tax), and apart the shipping (without tax)
 * and all the tax (the items' and the shipping's). A refund line's amount is the merchandise it gave back, before tax, as a live refund stores it
 * (src/orders/refund.ts paidLines): what the refund paid less its shipping and all its tax, at most the lines' subtotals, shared by subtotal.
 * A line's tax is at most the tax the refund paid after the shipping's tax, shared by the lines' stated tax: the lines never hold more tax than
 * their refund. On a tax-included order (Shopify taxesIncluded) Shopify's refund subtotals hold their tax; it is taken out of them, as the order's
 * own lines and shipping are stored without it (scripts/verify/oracle/model.ts).
 * A refund that names neither lines nor shipping is an amount only, as a goodwill refund is.
 */
/** The restock types a refund line states, in the order a refund's entries for one line are kept. */
const KINDS = ["CANCEL", "RETURN", "NO_RESTOCK"] as const;

function refundSplit(o: OrderImport, r: NonNullable<OrderImport["refunds"]>[number], stored: { taxInside: boolean; listedWithTax: boolean }) {
  // One entry per line and restock type, as the file states each (CANCEL, RETURN, NO_RESTOCK), whatever order it names them in (Codex IMPREV5 #3,
  // IMPREV6 #4: a kept unit is never a return).
  const byLine = new Map<string, { lineIndex: number; quantity: number; subtotalMinor: bigint; taxMinor: bigint; restockType: "RETURN" | "CANCEL" | "NO_RESTOCK" }>();
  for (const rl of r.lineItems ?? []) {
    if (!o.lineItems[rl.lineIndex]) throw new WriteError(400, `refund ${r.sourceId} names line ${rl.lineIndex}, which the order does not have`);
    const type = rl.restockType ?? "NO_RESTOCK";
    const key = `${rl.lineIndex}:${type}`;
    const seen = byLine.get(key);
    byLine.set(key, seen
      ? { ...seen, quantity: seen.quantity + rl.quantity, subtotalMinor: sumMinor([seen.subtotalMinor, rl.subtotalMinor]), taxMinor: sumMinor([seen.taxMinor, rl.taxMinor]) }
      : { lineIndex: rl.lineIndex, quantity: rl.quantity, subtotalMinor: rl.subtotalMinor, taxMinor: rl.taxMinor, restockType: type });
  }
  const entries = [...byLine.values()].sort((x, y) => x.lineIndex - y.lineIndex || KINDS.indexOf(x.restockType) - KINDS.indexOf(y.restockType));
  // A line's refunded subtotal is kept without its tax when the prices hold it: tax taken out of the order's prices, or prices kept as listed (a
  // tip; Codex IMPREV6 #5: the listed line keeps the tax it stated, and its refunds the tax they stated). Listed freight keeps its tax.
  const included = stored.taxInside || stored.listedWithTax;
  const lines = entries.map((l) => included ? { ...l, subtotalMinor: subtractMinor(l.subtotalMinor, minMinor(l.taxMinor, l.subtotalMinor)) } : l);
  const statedShipping = r.shippingMinor ?? 0n;
  const shippingMinor = minMinor(stored.taxInside ? subtractMinor(statedShipping, minMinor(r.shippingTaxMinor ?? 0n, statedShipping)) : statedShipping, r.amountMinor);
  const afterShipping = subtractMinor(r.amountMinor, shippingMinor);
  const shippingTax = minMinor(stored.listedWithTax ? 0n : r.shippingTaxMinor ?? 0n, afterShipping);
  const taxMinor = minMinor(sumMinor([...lines.map((l) => l.taxMinor), shippingTax]), afterShipping);
  const merchandise = subtractMinor(afterShipping, taxMinor);
  const subtotals = lines.map((l) => l.subtotalMinor);
  const amounts = sumMinor(subtotals) <= merchandise ? subtotals : allocate(merchandise, subtotals);
  const lineTaxLeft = subtractMinor(taxMinor, shippingTax);
  const statedTax = lines.map((l) => l.taxMinor);
  const taxes = sumMinor(statedTax) <= lineTaxLeft ? statedTax : allocate(lineTaxLeft, statedTax);
  // What the refund stated it gave back, before a fee it kept (a restocking or label fee): the order's money it returned, which no later refund
  // can give back again. What it paid is the cash; the stated is kept apart for the imported order's readers (Codex IMPREV5 #1).
  const statedShippingTax = stored.listedWithTax ? 0n : r.shippingTaxMinor ?? 0n;
  const stated = { shippingMinor: stored.taxInside ? subtractMinor(statedShipping, minMinor(r.shippingTaxMinor ?? 0n, statedShipping)) : statedShipping,
    taxMinor: stored.listedWithTax ? 0n : sumMinor([...statedTax, statedShippingTax]) };
  // A listed order's tax is what its lines and freight leave of its total (orderMoney): its refunds' line tax sits in their lines alone, and the
  // refund's own tax stays 0, within the order's (scripts/check-invariants.sql refund tax within the order's).
  return { shippingMinor, taxMinor: stored.listedWithTax ? 0n : taxMinor, stated, lines: lines.map((l, i) => ({ ...l, statedTaxMinor: l.taxMinor, taxMinor: taxes[i], amountMinor: amounts[i] })) };
}

/** The address an order with no email is given: a stand-in for the guest, from the order's id in the source shop. */
export const guestEmail = (sourceIdentifier: string) => `shopify-guest-${createHash("sha256").update(sourceIdentifier).digest("hex").slice(0, 24)}@historical.invalid`;

/** Only complete buyer-currency evidence can explain a shop-currency excess. */
function verifiedMarketsRefund(o: OrderImport, sales: NonNullable<OrderImport["transactions"]>, captured: bigint, refundTotal: bigint): boolean {
  const currency = o.presentmentCurrency;
  if (!currency || o.presentmentTotalMinor === undefined) return false;
  const returns = o.refunds ?? [];
  const complete = (row: { presentmentCurrency?: string; presentmentAmountMinor?: bigint; amountMinor: bigint }) =>
    row.presentmentCurrency === currency && row.presentmentAmountMinor !== undefined && (row.amountMinor === 0n || row.presentmentAmountMinor > 0n);
  if (!returns.every(complete)) return false;
  const back = sumMinor(returns.map((r) => r.presentmentAmountMinor!));
  if (back > o.presentmentTotalMinor) throw new WriteError(400, "refunds exceed the presentment total");
  if (!sales.length || !sales.every(complete)) return false;
  const presentmentCaptured = sumMinor(sales.map((t) => t.presentmentAmountMinor!));
  if (back > presentmentCaptured) throw new WriteError(400, "refunds exceed the presentment capture");
  if (currency === o.currency) return false;

  // The smaller baseline enforces both absolute caps. Use its matching buyer amount for the rate.
  const shopBase = minMinor(o.totalMinor, captured);
  if (refundTotal <= shopBase) return false;
  const presentmentBase = shopBase === captured ? presentmentCaptured : o.presentmentTotalMinor;
  if (shopBase <= 0n || presentmentBase <= 0n) return false;
  if (subtractMinor(refundTotal, shopBase) > maxMinor(2n, shareMinor(shopBase, 1n, 10n)))
    throw new WriteError(400, "refunds exceed the allowed FX excess");

  // Allow two minor units of rounding, then compare the aggregate rate against 110% without division.
  const adjusted = multiplyMinor(subtractMinor(refundTotal, 2n), presentmentBase);
  if (multiplyMinor(adjusted, 100n) > multiplyMinor(multiplyMinor(shopBase, back), 110n))
    throw new WriteError(400, "refunds exceed the allowed FX rate");
  return true;
}

/**
 * Pure computation of every stored row for a historical Shopify order import (money split, tax-inclusive line rows,
 * refund allocations, fulfillment line allocation, and shopifyHistory snapshot). Shared between single-record
 * `importOrder` and bulk `POST /import/canonical-ndjson` so both paths stay 100% bit-for-bit identical.
 */
export function planImportedOrder(orgId: string, orderId: string, o: OrderImport) {
  const stored = orderMoney(o);
  const { lines: pricedLines, taxInside, listedWithTax, total, fees } = stored;

  const refundTotal = (o.refunds ?? []).reduce((sum, r) => sum + r.amountMinor, 0n);
  const paidClass = o.financialStatus === "PAID" || o.financialStatus === "PARTIALLY_REFUNDED" || o.financialStatus === "REFUNDED";
  const partial = o.financialStatus === "PARTIALLY_PAID";
  const outstanding = o.outstandingMinor !== undefined ? positiveMinor(o.outstandingMinor) : undefined;
  const maxPaid = outstanding !== undefined && outstanding < o.totalMinor ? subtractMinor(o.totalMinor, outstanding) : 0n;
  const paidTransactions = (o.transactions ?? []).filter((t) => t.currency === o.currency && ["SALE", "CAPTURE"].includes(t.kind) && ["SUCCESS", "SUCCEEDED"].includes(t.status));
  // What was captured is what the payments took (Shopify's SALE and CAPTURE transactions), never the order's total: an order Shopify calls paid can
  // still owe a cent. A file that lists no transactions (a CSV export) leaves the status to say it.
  const captured = paidTransactions.length ? paidTransactions.reduce((sum, t) => sum + t.amountMinor, 0n)
    : paidClass ? total : partial ? maxPaid : 0n;
  const fx = verifiedMarketsRefund(o, paidTransactions, captured, refundTotal);
  if (!fx && refundTotal > o.totalMinor) throw new WriteError(400, "the refunds add up to more than the order's total");
  if (!fx && refundTotal > captured) throw new WriteError(400, "the refunds add up to more than the captured amount");
  const refunded = minMinor(refundTotal, captured);
  const excess: Record<string, bigint> = {};
  // Spread an FX shortfall across the refunds so the last payment still has a matching transaction.
  const cash = refundTotal > refunded ? allocate(refunded, (o.refunds ?? []).map((r) => r.amountMinor)) : null;
  const refundPlan = (o.refunds ?? []).map((r, i) => ({ r, i, at: r.createdAt ?? o.processedAt }))
    .sort((a, b) => a.at.getTime() - b.at.getTime() || a.i - b.i)
    .map(({ r, at, i }) => {
      const amountMinor = cash?.[i] ?? r.amountMinor;
      if (amountMinor < r.amountMinor) excess[`shopify:refund:${r.sourceId}`] = subtractMinor(r.amountMinor, amountMinor);
      const paid = { ...r, amountMinor };
      return { r: paid, at, split: refundSplit(o, paid, stored) };
    });
  const refundedUnits = new Map<number, number>();
  for (const rl of refundPlan.flatMap((p) => p.split.lines)) refundedUnits.set(rl.lineIndex, (refundedUnits.get(rl.lineIndex) ?? 0) + rl.quantity);
  for (const [i, q] of refundedUnits) if (q > o.lineItems[i].quantity) throw new WriteError(400, `line ${i} is refunded ${q} times but was bought ${o.lineItems[i].quantity}`);
  const financial: "paid" | "refunded" | "partially_refunded" | "voided" | "authorized" | "pending" =
    paidClass ? refunded === 0n || captured === 0n ? "paid" : refunded === captured ? "refunded" : "partially_refunded"
    : o.financialStatus === "EXPIRED" || o.financialStatus === "VOIDED" ? "voided"
    : o.financialStatus === "AUTHORIZED" ? "authorized" : "pending";

  // A line one refund gives back units of with two or more restock types is stored in parts, each of one or two rows at the line's prices: the
  // units its refunds cancelled, returned and refunded without restock, and the units no refund took. A refund row has one restock type
  // (cm__refund_lines: one row per refund and order line), so each of a refund's entries comes back from its own part, whatever order the file names
  // them in (Codex IMPREV5 #3, IMPREV6 #4). A part takes the units at each price that its refunds' stated tax says (the tax of a unit priced a
  // minor unit above is a minor unit less), the tax they stated (whole minor units a unit when the tax was taken out of the prices), and the
  // discount that leaves it worth what they stated. Any other line is one part.
  const mixed = new Set(refundPlan.flatMap((p) => p.split.lines.filter((rl, n) => p.split.lines.findIndex((x) => x.lineIndex === rl.lineIndex) !== n).map((rl) => rl.lineIndex)));
  const partOf = (i: number, kind: string) => mixed.has(i) ? `${i}:${kind}` : `${i}`;
  const partsByLine = pricedLines.map((rows, i): { part: string; row: LineRow }[] => {
    if (!mixed.has(i)) return rows.map((row) => ({ part: `${i}`, row }));
    const perUnit = (row: LineRow) => shareMinor(row.taxMinor, 1n, row.quantity);
    const unitsLeft = rows.map((row) => row.quantity);
    let taxLeft = sumMinor(rows.map((row) => row.taxMinor));
    let discountLeft = sumMinor(rows.map((row) => row.discountMinor));
    const parts: { part: string; row: LineRow }[] = [];
    for (const kind of KINDS) {
      const entries = refundPlan.flatMap((p) => p.split.lines).filter((rl) => rl.lineIndex === i && rl.restockType === kind);
      const units = BigInt(entries.reduce((n, rl) => n + rl.quantity, 0));
      if (units === 0n) continue;
      const statedTax = sumMinor(entries.map((rl) => rl.statedTaxMinor));
      const taken = rows.length === 1 ? [units] : (() => {
        const ideal = subtractMinor(multiplyMinor(units, perUnit(rows[1])), statedTax);
        const low = positiveMinor(subtractMinor(units, unitsLeft[1]));
        const high = minMinor(unitsLeft[0], units);
        const fromUp = ideal < low ? low : ideal > high ? high : ideal;
        return [fromUp, subtractMinor(units, fromUp)];
      })();
      const taxes = taxInside ? rows.map((row, k) => multiplyMinor(perUnit(row), taken[k])) : [minMinor(statedTax, taxLeft)];
      const worth = rows.map((row, k) => multiplyMinor(row.unitPriceMinor, taken[k]));
      // What the refunds stated the units are worth, in the prices' terms: a listed line's prices hold its tax.
      const statedWorth = sumMinor(entries.map((rl) => listedWithTax ? sumMinor([rl.subtotalMinor, rl.statedTaxMinor]) : rl.subtotalMinor));
      const over = subtractMinor(sumMinor(worth), statedWorth);
      const discount = over < 0n ? 0n : minMinor(over, discountLeft);
      const discounts = sumMinor(worth) > 0n ? allocate(discount, worth) : rows.map(() => 0n);
      rows.forEach((row, k) => {
        unitsLeft[k] = subtractMinor(unitsLeft[k], taken[k]);
        parts.push({ part: `${i}:${kind}`, row: { ...row, quantity: taken[k], discountMinor: discounts[k], taxMinor: taxes[k] } });
      });
      taxLeft = subtractMinor(taxLeft, sumMinor(taxes));
      discountLeft = subtractMinor(discountLeft, discount);
    }
    const restWorth = rows.map((row, k) => multiplyMinor(row.unitPriceMinor, unitsLeft[k]));
    const restDiscounts = sumMinor(restWorth) > 0n ? allocate(discountLeft, restWorth) : rows.map((_, k) => k === 0 ? discountLeft : 0n);
    const restTaxes = taxInside ? rows.map((row, k) => multiplyMinor(perUnit(row), unitsLeft[k])) : [taxLeft];
    rows.forEach((row, k) => parts.push({ part: `${i}:open`, row: { ...row, quantity: unitsLeft[k], discountMinor: restDiscounts[k], taxMinor: restTaxes[k] } }));
    return parts.filter((x) => x.row.quantity > 0n);
  });
  const lineRows = partsByLine.flatMap((rows, i) => rows.map(({ part, row: p }) => ({ l: o.lineItems[i], id: randomUUIDv7(), position: i, part, quantity: minorAsNumber(p.quantity),
    unitPrice: p.unitPriceMinor, discount: p.discountMinor, tax: p.taxMinor })));
  const rowsOf = (part: string) => lineRows.filter((r) => r.part === part);
  // What refunds and fulfilments have named on each part of a source line so far, to spread over its rows (spread).
  const named = new Map<string, bigint>();
  const spreadOver = (key: string, part: string, add: bigint, weights: (r: (typeof lineRows)[number]) => bigint) => {
    const before = named.get(`${key}:${part}`) ?? 0n;
    named.set(`${key}:${part}`, sumMinor([before, add]));
    return spread(before, sumMinor([before, add]), rowsOf(part).map(weights));
  };
  const rowUnits = (r: (typeof lineRows)[number]) => BigInt(r.quantity);
  /**
   * Which rows a refund's units come back from. Each stored unit of a tax-included line holds Shopify's price, its tax a minor unit less on the
   * row priced a minor unit above (src/importer/writes.ts orderMoney), so the tax refunded so far says how many of the units back so far are that
   * row's: units x the other row's tax a unit, less the tax, over the difference. The count is kept within what each row has left. A line of one
   * row, or rows whose tax is not whole minor units a unit, spreads its units by row quantity.
   */
  const unitsBack = (i: string, add: bigint, taxAdd: bigint) => {
    const all = rowsOf(i);
    const per = all.map((r) => r.quantity > 0 && multiplyMinor(shareMinor(r.tax, 1n, BigInt(r.quantity)), BigInt(r.quantity)) === r.tax ? shareMinor(r.tax, 1n, BigInt(r.quantity)) : null);
    if (all.length !== 2 || per[0] === null || per[1] === null || per[1] <= per[0]) return spreadOver("refund-units", i, add, rowUnits);
    const units = sumMinor([named.get(`refund-units:${i}`) ?? 0n, add]);
    const tax = sumMinor([named.get(`refund-units-tax:${i}`) ?? 0n, taxAdd]);
    named.set(`refund-units:${i}`, units);
    named.set(`refund-units-tax:${i}`, tax);
    const before = named.get(`refund-units:${i}:0`) ?? 0n;
    const ideal = shareMinor(positiveMinor(subtractMinor(multiplyMinor(units, per[1]), tax)), 1n, subtractMinor(per[1], per[0]));
    const low = [before, positiveMinor(subtractMinor(units, BigInt(all[1].quantity)))].reduce((a, b) => a > b ? a : b);
    const first = subtractMinor(minMinor(minMinor(sumMinor([before, add]), BigInt(all[0].quantity)), ideal > low ? ideal : low), before);
    return [first, subtractMinor(add, first)];
  };
  const rowWorth = (r: (typeof lineRows)[number]) => subtractMinor(multiplyMinor(r.unitPrice, BigInt(r.quantity)), r.discount);
  /** Per refund, the tax each row's refund line stated beyond what it paid (a fee kept), by row id. */
  const statedRowTax = refundPlan.map(() => new Map<string, bigint>());
  const refundRows = refundPlan.map(({ split }, n) => split.lines.flatMap((rl) => {
    // Units first (unitsBack); then the money, only over the rows that took units (shareOverTakers), so a row holds money only
    // with units (cm__refund_lines.quantity > 0). A line in two parts gives back its cancelled units from the one and the rest from the other.
    const part = partOf(rl.lineIndex, rl.restockType);
    const all = rowsOf(part);
    // The units are the ones whose tax the refund stated: a fee it kept cut what it paid, not which units came back (Codex IMPREV5 #1).
    const units = unitsBack(part, BigInt(rl.quantity), rl.statedTaxMinor);
    const taking = all.flatMap((row, k) => units[k] > 0n ? [k] : []);
    const takers = taking.length ? taking : [0];
    const give = (key: string, add: bigint, cap: (r: (typeof lineRows)[number]) => bigint) => {
      const given = (k: number) => named.get(`${key}:${part}:${k}`) ?? 0n;
      const parts = shareOverTakers(add, takers.map((k) => ({ units: units[k], quantity: BigInt(all[k].quantity), cap: cap(all[k]), room: positiveMinor(subtractMinor(cap(all[k]), given(k))) })));
      takers.forEach((k, m) => named.set(`${key}:${part}:${k}`, sumMinor([given(k), parts[m]])));
      return parts;
    };
    const amounts = give("refund-amount", rl.amountMinor, rowWorth);
    const subtotals = give("refund-subtotal", rl.subtotalMinor, rowWorth);
    const taxes = give("refund-tax", rl.taxMinor, (r) => r.tax);
    give("refund-stated-tax", rl.statedTaxMinor, (r) => r.tax).forEach((stated, m) => {
      const beyond = positiveMinor(subtractMinor(stated, taxes[m]));
      if (beyond > 0n) statedRowTax[n].set(all[takers[m]].id, beyond);
    });
    takers.forEach((k) => named.set(`refund-units:${part}:${k}`, sumMinor([named.get(`refund-units:${part}:${k}`) ?? 0n, units[k]])));
    return takers.map((k, m) => ({
      orgId, orderId, orderLineId: all[k].id, quantity: minorAsNumber(units[k]), amountMinor: amounts[m], subtotalMinor: subtotals[m], taxMinor: taxes[m],
      // Shopify's restock choice is kept; no stock of ours moved (an imported order is history), so nothing was restocked here.
      restock: false, restockType: rl.restockType,
    }));
  }));
  // A line's discount is shared over its two rows by rounding, and Shopify's refunds round per unit, so a row its refunds finish can end a minor
  // unit past its worth while the other keeps one: the line's discount moves that minor unit to the row that has room. The line, its discount and
  // its refunds are unchanged; each row's refunds stay within its worth (scripts/check-invariants.sql refund_line_within_line_value).
  for (const i of new Set(lineRows.map((r) => r.part))) {
    const pair = rowsOf(i);
    if (pair.length !== 2) continue;
    const back = pair.map((row) => refundRows.flat().filter((x) => x.orderLineId === row.id)
      .reduce((n, x) => sumMinor([n, x.amountMinor > x.subtotalMinor ? x.amountMinor : x.subtotalMinor]), 0n));
    const unitsBackRow = pair.map((row) => refundRows.flat().filter((x) => x.orderLineId === row.id).reduce((n, x) => n + x.quantity, 0));
    for (const [k, j] of [[0, 1], [1, 0]]) {
      const over = positiveMinor(subtractMinor(back[k], rowWorth(pair[k])));
      const move = minMinor(minMinor(over, pair[k].discount), positiveMinor(subtractMinor(rowWorth(pair[j]), back[j])));
      pair[k].discount = subtractMinor(pair[k].discount, move);
      pair[j].discount = sumMinor([pair[j].discount, move]);
      // A row whose units are all back but whose refunds fell short of its worth would keep money no unit can be refunded for: it takes that much of
      // the other row's discount, so a preview of the other row's units left quotes what Shopify says remains (Codex IMPREV3 #1b).
      const short = unitsBackRow[k] >= pair[k].quantity ? positiveMinor(subtractMinor(rowWorth(pair[k]), back[k])) : 0n;
      const take = minMinor(short, pair[j].discount);
      pair[k].discount = sumMinor([pair[k].discount, take]);
      pair[j].discount = subtractMinor(pair[j].discount, take);
    }
  }
  const fulfilledQty = new Map<number, number>();
  for (const f of o.fulfillments ?? []) {
    if (f.status === "cancelled" || f.status === "failure") continue;
    for (const li of f.lineItems) {
      if (!o.lineItems[li.lineIndex]) throw new WriteError(400, `fulfillment ${f.sourceId} names line ${li.lineIndex}, which the order does not have`);
      fulfilledQty.set(li.lineIndex, (fulfilledQty.get(li.lineIndex) ?? 0) + li.quantity);
    }
  }
  for (const [i, q] of fulfilledQty) if (q > o.lineItems[i].quantity) throw new WriteError(400, `line ${i} is fulfilled ${q} times but was bought ${o.lineItems[i].quantity}`);
  // The ledger counts shipped units. Shopify can close an order after refunding unshipped units without restocking.
  const cancelledUnits = (i: number) => refundPlan.flatMap((p) => p.split.lines).filter((rl) => rl.lineIndex === i && rl.restockType === "CANCEL").reduce((n, rl) => n + rl.quantity, 0);
  const allDone = o.lineItems.every((l, i) => (fulfilledQty.get(i) ?? 0) >= l.quantity - cancelledUnits(i));
  const anyDone = [...fulfilledQty.values()].some((q) => q > 0);
  const fulfillmentStatus: "unfulfilled" | "partial" | "fulfilled" = !anyDone ? "unfulfilled" : allDone ? "fulfilled" : "partial";
  const snapshot = JSON.parse(JSON.stringify({
    presentmentCurrency: o.presentmentCurrency, presentmentTotalMinor: o.presentmentTotalMinor, currentTotalMinor: o.currentTotalMinor,
    ...(stored.shippingDiscount ? { [SHIPPING_DISCOUNT]: stored.shippingDiscount } : {}),
    ...(Object.keys(excess).length ? { [REFUND_EXCESS]: excess } : {}),
    transactions: o.transactions, taxLines: o.taxLines, shippingLines: o.shippingLines,
    discountApplications: o.discountApplications, fulfillmentStatus: o.fulfillmentStatus,
    // The tax convention as the source stated it (absent when the importer inferred it): orders/export.csv says it again only then (Codex IMPREV4 #2).
    taxesIncluded: o.taxesIncluded,
    // What the source's returns kept as fees, which Shopify counts in the order's total and current total and the stored total does not.
    ...(fees > 0n ? { [RETAINED_RETURN_FEES]: fees } : {}),
    // Whether the lines were stored with their own discounts, not the order's spread over them (src/orders/imported-refunds.ts OWN_LINE_DISCOUNTS).
    ...(stored.ownDiscounts ? { [OWN_LINE_DISCOUNTS]: true } : {}),
    // Shopify's subtotal, when the source states one its other figures constrain to it (src/orders/imported-refunds.ts statedSubtotalOf).
    ...(stored.subtotal === null ? {} : { [STATED_SUBTOTAL]: stored.subtotal }),
    // Shopify's source_name (web, pos, ...) when the file states it; the webhooks render an imported order's source_name from it, else "import".
    sourceName: blank(o.sourceName) ?? undefined,
    // What each refund that kept a fee stated it gave back beyond what it paid (src/orders/imported-refunds.ts).
    ...(() => {
      const beyond = Object.fromEntries(refundPlan.flatMap(({ r, split }, n) => {
        const shipping = positiveMinor(subtractMinor(split.stated.shippingMinor, split.shippingMinor));
        const taxBack = positiveMinor(subtractMinor(split.stated.taxMinor, split.taxMinor));
        return shipping > 0n || taxBack > 0n || statedRowTax[n].size
          ? [[`shopify:refund:${r.sourceId}`, { shipping, tax: taxBack, lines: Object.fromEntries(statedRowTax[n]) } satisfies StatedBeyondPaid]] : [];
      }));
      return Object.keys(beyond).length ? { [STATED_REFUNDS]: beyond } : {};
    })(),
    // Older exports spread freight across the products. Preserve those display discounts
    // separately when the ledger must reallocate just the merchandise share.
    lineItems: o.lineItems.map((line) => ({ taxLines: line.taxLines, sourceId: line.sourceId,
      ...(stored.spreadFreight ? { discountMinor: line.discountMinor, quantity: line.quantity } : {}) })),
    financialStatus: o.financialStatus, cancelledAt: o.cancelledAt, closedAt: o.closedAt, outstandingMinor: outstanding,
    fulfillments: o.fulfillments, refunds: o.refunds,
  }, (_key, value: unknown) => typeof value === "bigint" ? Number(value) : value));

  // Measure the residual against the exact rows the reader will see, including retained fees and split lines.
  if (o.currentTotalMinor !== undefined) {
    const initial = rawDisplayCurrentTotal({ source: "shopify", shopifyHistory: snapshot, totalMinor: total, exchangePaidMinor: 0n }, [],
      refundPlan.map(({ r, split }) => ({ id: r.sourceId, status: "succeeded", shippingMinor: split.shippingMinor, taxMinor: split.taxMinor })),
      refundRows.flatMap((rows, i) => rows.map((row) => ({ ...row, refundId: refundPlan[i].r.sourceId }))));
    const delta = subtractMinor(o.currentTotalMinor, initial);
    if (delta !== 0n) snapshot[CURRENT_TOTAL_DELTA] = minorAsNumber(delta);
  }

  // Which stored rows each counted fulfilment ships, line by line. The fulfilments are taken in date order (the file's order on the same date), and
  // a return comes back from a row that had shipped it by the refund's date: a shipment on the refund's day counts (Codex IMPREV6 #3, IMPREV7 #3).
  // Each shipment first covers the returns of a row that no shipment covers yet, the earliest return first (those dated on or after the shipment,
  // then any the file dates before every shipment); then units no refund took, so a later return can find them; then any room left. A row ships no
  // unit its refunds cancelled (Shopify ships no cancelled unit; Codex IMPREV4 #4). What passes every row's room (none should) goes on the first row.
  const shipRows = new Map<string, bigint>();
  const counts = (f: NonNullable<OrderImport["fulfillments"]>[number]) => f.status !== "cancelled" && f.status !== "failure";
  const shipOrder = (o.fulfillments ?? []).map((f, k) => ({ f, k, at: (f.createdAt ?? o.processedAt).getTime() })).filter(({ f }) => counts(f))
    .sort((a, b) => a.at - b.at || a.k - b.k);
  for (const i of new Set(lineRows.map((r) => r.position))) {
    const all = lineRows.filter((r) => r.position === i);
    const back = (row: (typeof lineRows)[number], type?: string) => BigInt(refundRows.flat().filter((x) => x.orderLineId === row.id && (type === undefined || x.restockType === type))
      .reduce((n, x) => n + x.quantity, 0));
    // Each row's returns, one date a unit, earliest first.
    const returns = all.map((row) => refundPlan.flatMap((p, n) => refundRows[n].filter((x) => x.orderLineId === row.id && x.restockType === "RETURN")
      .flatMap((x) => Array.from({ length: x.quantity }, () => p.at.getTime()))).sort((x, y) => x - y));
    const cancelled = all.map((row) => back(row, "CANCEL"));
    const kept = all.map((row) => subtractMinor(BigInt(row.quantity), back(row)));
    const shipped = all.map(() => 0n);
    for (const { f, k, at } of shipOrder) {
      let left = BigInt(f.lineItems.filter((li) => li.lineIndex === i).reduce((n, li) => n + li.quantity, 0));
      const room = (j: number) => subtractMinor(subtractMinor(BigInt(all[j].quantity), cancelled[j]), shipped[j]);
      const nextReturn = (j: number) => shipped[j] < BigInt(returns[j].length) ? returns[j][minorAsNumber(shipped[j])] : null;
      const pick = (): number => {
        const open = all.map((_, j) => j).filter((j) => room(j) > 0n);
        const due = open.filter((j) => nextReturn(j) !== null)
          .sort((x, y) => Number(nextReturn(x)! < at) - Number(nextReturn(y)! < at) || nextReturn(x)! - nextReturn(y)! || x - y);
        if (due.length) return due[0];
        const free = open.find((j) => shipped[j] < sumMinor([BigInt(returns[j].length), kept[j]]));
        return free ?? open[0] ?? 0;
      };
      while (left > 0n) {
        const j = pick();
        shipped[j] = sumMinor([shipped[j], 1n]);
        shipRows.set(`${k}:${all[j].id}`, sumMinor([shipRows.get(`${k}:${all[j].id}`) ?? 0n, 1n]));
        left = subtractMinor(left, 1n);
      }
    }
  }
  const shippedSoFar = new Map<string, bigint>();
  const fulfillmentPlans = (o.fulfillments ?? []).map((f, k) => {
    const fulfillmentId = randomUUIDv7();
    const counted = counts(f) ? "fulfilled" : "uncounted";
    const lines = [...new Set(f.lineItems.map((li) => li.lineIndex))].flatMap((i) => {
      const all = lineRows.filter((r) => r.position === i);
      // A counted fulfilment ships the rows planned for it (shipRows); one that does not count fills the rows by their units.
      let left = BigInt(f.lineItems.filter((li) => li.lineIndex === i).reduce((n, li) => n + li.quantity, 0));
      const rows = all.map((row) => {
        if (counted === "fulfilled") return { orgId, fulfillmentId, orderId, orderLineId: row.id, quantity: minorAsNumber(shipRows.get(`${k}:${row.id}`) ?? 0n) };
        const done = shippedSoFar.get(row.id) ?? 0n;
        const units = minMinor(left, positiveMinor(subtractMinor(BigInt(row.quantity), done)));
        left = subtractMinor(left, units);
        shippedSoFar.set(row.id, sumMinor([done, units]));
        return { orgId, fulfillmentId, orderId, orderLineId: row.id, quantity: minorAsNumber(units) };
      });
      if (counted !== "fulfilled" && left > 0n && rows.length) rows[0].quantity = minorAsNumber(sumMinor([BigInt(rows[0].quantity), left]));
      return rows.filter((x) => x.quantity > 0); // a fulfilment line of no units is never written (cm__fulfillment_lines.quantity > 0)
    });
    return { fulfillmentId, f, lines };
  });

  return { stored, captured, refunded, financial, fulfillmentStatus, lineRows, refundPlan, refundRows, snapshot, fulfillmentPlans };
}

export async function importOrder(live: Tx, orgId: string, o: OrderImport, now = new Date()) {
  const tx = importTx(live, o.liveEvents);
  if (o.email && await isRedactedEmail(tx, orgId, o.email)) throw new WriteError(409, "this order is from a person who was redacted at their request; it is not imported");

  // The customer the order will name comes before the shop's counter row (the lock order, src/customer/holders.ts): a transaction that holds the counter row and waits for the row of a customer whose erasure
  // is running holds up every other import, and the erasure may be waiting for a cart one of them holds. An address nobody holds yet takes no lock; its customer is made below, under the counter row.
  await lockHolders(tx, orgId, { emails: [o.email ?? guestEmail(o.sourceIdentifier)] });
  // The counter row next (src/db/shop-counters.ts): two imports of one order are serialized (the second finds the first's), and the number picked below stays free.
  const next = await lockOrderNumberInTx(tx, orgId);
  if (next === null) throw new WriteError(404, "Shop not found");
  const seen = await readOrderBySource(tx, orgId, o.sourceIdentifier);
  if (seen) return { ...seen, created: false };

  const orderId = randomUUIDv7();
  const plan = planImportedOrder(orgId, orderId, o);
  const { stored, captured, refunded, financial, fulfillmentStatus, lineRows, refundPlan, refundRows, snapshot, fulfillmentPlans } = plan;
  const { gross, discount, shipping, tax, shippingTax, taxesIncluded, taxInside, total } = stored;

  const email = o.email ?? guestEmail(o.sourceIdentifier);
  // The customer's row is held (shared) from here to the commit: an erasure of them holds it until it commits, so this order and the cart written for it either commit before the erasure reads
  // (and are erased) or wait for it and find the address held by nobody, and make a new customer (src/customer/holders.ts).
  let [customer] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.email, email))).for("key share");
  if (!customer) {
    const a = o.billingAddress ?? o.shippingAddress;
    // A live paid order (its ids come from a preallocated block, not under the counter row this import holds: src/db/shop-counters.ts) or a
    // sign-in may make this address's customer at the same moment. createCustomer's insert yields to the row that won and refuses; the order
    // then names that row, held as above.
    const made = await createCustomer(tx, orgId, customerInput({ email, firstName: a?.firstName, lastName: a?.lastName, phone: o.phone }), o.processedAt)
      .catch(async (error: unknown) => {
        if (!isEmailTaken(error)) throw error;
        [customer] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.email, email))).for("key share");
        if (!customer) throw error;
        return null;
      });
    if (made) [customer] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, made.id)));
  }

  // Number: Shopify's own when it is free, else the next one. The counter always ends above every number in use.
  const wanted = o.number ?? Number(/\d+/.exec(o.name ?? "")?.[0]);
  const [taken] = Number.isInteger(wanted) && wanted > 0
    ? await tx.select({ id: orders.id }).from(orders).where(and(eq(orders.orgId, orgId), eq(orders.number, wanted))) : [{ id: "no number" }];
  const number = taken ? next : wanted;
  await bumpOrderNumberFloorInTx(tx, orgId, number + 1);

  const [orderLegacyId] = await allocateLegacyIds(tx, orgId);
  const cartId = randomUUIDv7(), checkoutId = randomUUIDv7();
  await tx.insert(carts).values({ orgId, id: cartId, token: `shopify-import-${randomUUIDv7()}`, keySha256: "imported", currency: o.currency, buyerEmail: o.email ?? null, status: "completed", createdAt: o.processedAt, updatedAt: o.processedAt });
  await tx.insert(checkouts).values({
    orgId, id: checkoutId, cartId, cartVersion: 1, status: "completed", currency: o.currency, subtotalMinor: gross, discountMinor: discount, shippingMinor: shipping, taxMinor: tax,
    totalMinor: total, taxesIncluded: taxInside, lines: [], expiresAt: o.processedAt, createdAt: o.processedAt, mode: "payment",
  });

  const [order] = await tx.insert(orders).values({
    orgId, id: orderId, legacyId: orderLegacyId, number, displayName: o.name ?? `#${wanted}`, checkoutId, customerId: customer.id, email: o.email ?? "", phone: blank(o.phone), currency: o.currency,
    subtotalMinor: gross, discountMinor: discount, shippingMinor: shipping, shippingTaxMinor: shippingTax, taxMinor: tax, totalMinor: total, stripeAmountTotalMinor: total,
    capturedMinor: captured, refundedMinor: refunded, financialStatus: financial, fulfillmentStatus, taxesIncluded: taxInside,
    status: o.cancelledAt ? "cancelled" : o.closedAt ? "closed" : "open", cancelledAt: o.cancelledAt,
    shippingAddress: mailingAddress(o.shippingAddress), billingAddress: mailingAddress(o.billingAddress),
    shippingMethod: o.shippingTitle ? { title: o.shippingTitle, amountMinor: shipping.toString() } : null,
    note: blank(o.note), tags: o.tags ?? [], shopifyHistory: snapshot,
    attributes: [{ key: "shopify_order_name", value: o.name ?? `#${wanted}` }, ...(o.tags?.length ? [{ key: "shopify_tags", value: o.tags.join(", ") }] : []), ...(taxesIncluded ? [{ key: "taxes_included", value: "true" }] : [])],
    stripeCheckoutSessionId: `shopify:${o.sourceIdentifier}`, placedAt: o.processedAt, createdAt: o.processedAt, updatedAt: now, source: "shopify", sourceId: o.sourceIdentifier,
  }).returning();

  // Variant and product links are by SKU where the shop has the SKU; an order line never needs them.
  const skus = [...new Set(o.lineItems.map((l) => l.sku).filter((s): s is string => !!s))];
  const known = new Map<string, { variantId: string; productId: string }>();
  for (const sku of skus) {
    const [v] = await tx.select({ id: variants.id, productId: variants.productId }).from(variants).where(and(eq(variants.orgId, orgId), eq(variants.sku, sku))).limit(2);
    if (v) known.set(sku, { variantId: v.id, productId: v.productId });
  }
  await tx.insert(orderLines).values(lineRows.map(({ l, id, position, quantity, unitPrice, discount: d, tax: rowTax }) => ({
    orgId, id, orderId, shopifyLinePosition: position, variantId: l.sku ? known.get(l.sku)?.variantId ?? null : null, productId: l.sku ? known.get(l.sku)?.productId ?? null : null,
    productTitle: l.title, variantTitle: l.variantTitle ?? "", sku: blank(l.sku), quantity, unitPriceMinor: unitPrice, discountMinor: d,
    taxMinor: rowTax, requiresShipping: l.requiresShipping ?? true, isGiftCard: l.isGiftCard ?? null, attributes: [],
  })));

  if (discount > 0n || stored.shippingDiscount > 0n) {
    const codes = o.discountCodes?.length ? o.discountCodes : ["IMPORTED"];
    const [first] = codes;
    for (const [i, code] of codes.entries()) {
      const [dc] = await tx.select({ id: discountCodes.id }).from(discountCodes).where(and(eq(discountCodes.orgId, orgId), eq(discountCodes.code, code.toUpperCase())));
      await tx.insert(orderDiscounts).values({ orgId, id: randomUUIDv7(), orderId, discountCodeId: dc?.id ?? null, code: i === 0 ? first : code, kind: "fixed_amount", amountMinor: i === 0 ? discount : 0n });
    }
  }

  const event = `import:shopify:${o.sourceIdentifier}`;
  if (captured > 0n) {
    await tx.insert(paymentTransactions).values({ orgId, id: randomUUIDv7(), orderId, kind: "sale", status: "succeeded", amountMinor: captured, currency: o.currency, stripeObjectId: `shopify:${o.sourceIdentifier}:sale`, providerEventId: event, createdAt: o.processedAt });
  }
  const queue = (topic: string, payload: Record<string, unknown>) => tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic, payload: { ...payload, imported: true } });
  await queueOrderCreated(tx, order, { imported: true });
  // One refund record per Shopify refund, inserted in the order Shopify made them, so each takes its write_seq (db/0517) in that order.
  for (const [n, { r, at, split }] of refundPlan.entries()) {
    const stripeRefundId = `shopify:refund:${r.sourceId}`;
    const refundId = randomUUIDv7();
    const [row] = await tx.insert(refunds).values({ orgId, id: refundId, orderId, amountMinor: r.amountMinor, shippingMinor: split.shippingMinor, taxMinor: split.taxMinor,
      reason: blank(r.note), stripeRefundId, status: "succeeded", createdAt: at }).returning();
    if (split.lines.length) {
      await tx.insert(refundLines).values(refundRows[n].map((x) => ({ ...x, refundId })));
    }
    // A refund that paid nothing moved no money: it has no transaction (cm__payment_transactions.amount_minor > 0).
    if (r.amountMinor > 0n) await tx.insert(paymentTransactions).values({ orgId, id: randomUUIDv7(), orderId, kind: "refund", status: "succeeded", amountMinor: r.amountMinor, currency: o.currency, stripeObjectId: stripeRefundId, providerEventId: event, createdAt: at });
    await queueRefundCreated(tx, order, { id: row.id, rows: [row], imported: true });
  }
  const [location] = await tx.select({ id: locations.id }).from(locations).where(and(eq(locations.orgId, orgId), eq(locations.active, true))).orderBy(sql`${locations.isDefault} desc`, locations.id).limit(1);
  for (const { fulfillmentId, f, lines: shipped } of fulfillmentPlans) {
    if (!location) throw new WriteError(409, "The shop has no active location to attach fulfillments to");
    await tx.insert(fulfillments).values({ orgId, id: fulfillmentId, orderId, locationId: location.id, stockVariantIds: [] /* shipped before Archway saw the order: no stock of ours to take (db/0514) */, status: f.status ?? "success", trackingCompany: blank(f.trackingCompany), trackingNumber: blank(f.trackingNumber), trackingUrl: blank(f.trackingUrl), createdAt: f.createdAt ?? o.processedAt });
    if (shipped.length) await tx.insert(fulfillmentLines).values(shipped);
    await queue("fulfillments/create", { id: orderLegacyId.toString(), number, fulfillmentSourceId: f.sourceId, status: f.status ?? "success" });
  }
  if (o.cancelledAt) await queueOrderCancelled(tx, order, { id: orderLegacyId.toString(), number, imported: true });
  return { id: orderId, number, created: true };
}

export async function readOrderBySource(tx: Pick<Tx, "select">, orgId: string, sourceId: string) {
  const [o] = await tx.select({ id: orders.id, number: orders.number }).from(orders).where(and(eq(orders.orgId, orgId), eq(orders.source, "shopify"), eq(orders.sourceId, sourceId)));
  return o ?? null;
}

// ---- the run record ----------------------------------------------------------------------------

export async function recordRun(tx: Tx, orgId: string, input: ReturnType<typeof runInput>) {
  const [row] = await tx.insert(importRuns).values({ orgId, id: randomUUIDv7(), source: input.source, format: input.format, by: input.by, counts: input.counts, report: input.report }).returning();
  await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "imports/create", payload: { id: row.id, source: row.source, format: row.format, counts: row.counts } });
  return { id: row.id };
}
