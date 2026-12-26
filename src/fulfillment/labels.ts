// Shipping labels (db/0833): quotes, purchases and voids of outbound and prepaid return labels through the shop's own label provider
// (src/fulfillment/label-port.ts, chosen by shipping.rateProvider with its sealed key: src/fulfillment/shop-ports.ts).
//
// A purchase runs in three steps and never holds a transaction while the provider is asked:
//   claim     one transaction under a row lock on the order (outbound) or the return: the target's live label is read. A purchased one is the
//             answer (no provider call); one bought but unreadable is read back with getLabel; a pending one still in flight is a 409; else a pending
//             row is written (or a stale one re-claimed by its version) holding the reference and the rate pair the provider is asked with.
//   provider  purchaseLabel with the row's reference and its persisted rate pair (or carrier service), outside any transaction.
//   finalize  one transaction moves the row to the provider's answer. A purchased outbound label of a fulfilment gives the fulfilment its tracking.
// A provider that is busy, down or silent may have taken the money: the row stays pending with the error, and the next purchase for the target asks
// again under the same reference with the same rate pair, which the port answers with the label it already sold.
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { UserError, WriteError } from "../admin/input.ts";
import { withTx } from "../db/client.ts";
import type { Db, Queryable, Tx } from "../db/client.ts";
import { fulfillments, orders, shippingLabels } from "../db/schema.ts";
import type { ReturnStatus, ShippingLabelDirection, ShippingLabelStatus } from "../db/schema.ts";
import { logger } from "../ops/log.ts";
import { mailingAddress } from "../orders/address.ts";
import type { MailingAddress } from "../orders/address.ts";
import type { CaptureDeps } from "../orders/capture.ts";
import { lockOrder, queueEvent } from "../orders/common.ts";
import { loadReturn } from "../returns/store.ts";
import type { ShopSettings } from "../shop/settings.ts";
import { MANAGED, managedAccount, managedKeyOfLabel, recordPurchase, recordVoid } from "./label-ledger.ts";
import type { ShippingAccount } from "./label-ledger.ts";
import { httpTestOrigin, LABEL_FORMATS, LabelPortError, redact, safeProviderUrl } from "./label-port.ts";
import type { LabelFormat, LabelPort, LabelRequest, PurchasedLabel } from "./label-port.ts";
import { buildCheckoutParcels } from "./live-rates.ts";
import type { PackageSize, PackLine } from "./live-rates.ts";
import { ShippingRatePortError, validateParcel } from "./rate-port.ts";
import type { Parcel, RateQuote } from "./rate-port.ts";
import { captureBeforeShipping, isActive, requireShippingPayment, updateFulfillment } from "./service.ts";
import { hostOf, labelKeyOf, labelPortFromSettings, ratePortFromSettings, voidPortFromSettings } from "./shop-ports.ts";
import type { RateOptions } from "./shop-ports.ts";

export type LabelRow = typeof shippingLabels.$inferSelect;
type Insert = typeof shippingLabels.$inferInsert;
/** A change to a label row: a value, or SQL the database computes (its clock). */
type Patch = { [K in keyof Insert]?: Insert[K] | SQL };

/** The only moves a label makes. A pending label stays pending (re-claimed, or with the error of a provider that may have taken the money). */
const MOVES: Readonly<Record<ShippingLabelStatus, readonly ShippingLabelStatus[]>> = {
  pending: ["pending", "purchased", "purchased_unreadable", "failed"],
  purchased_unreadable: ["purchased", "voided"],
  purchased: ["voided"],
  voided: [],
  failed: [],
};
/** A label that blocks another purchase for its target (the partial unique index cm__shipping_labels_one_active). */
const ACTIVE: readonly ShippingLabelStatus[] = ["pending", "purchased", "purchased_unreadable"];
/** How long a pending label with no error counts as a purchase still waiting on its provider (label-port.ts: one call in flight per reference). */
const IN_FLIGHT = sql`interval '2 minutes'`;

// ---- input ------------------------------------------------------------------------------------

export type LabelTarget = { orderId: string; direction: ShippingLabelDirection; fulfillmentId?: string; returnId?: string };
export type QuoteInput = { direction: ShippingLabelDirection; fulfillmentId?: string; returnId?: string; packageId?: string; parcel?: Parcel };
/** Resume a specific live label, or buy from a quoted rate (`rateId`, with its `shipmentId`), or directly from a carrier service (`carrierCode` and `serviceCode`). */
export type BuyInput = LabelTarget & {
  format: LabelFormat; resumeLabelId?: string; rateId?: string; shipmentId?: string; carrierCode?: string; serviceCode?: string; serviceName?: string; packageId?: string; parcel?: Parcel;
};

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** A provider's id or code: letters, digits and `_ . : -`, as ShipEngine's and EasyPost's are. */
const REF = /^[A-Za-z0-9_.:-]{1,200}$/;
const QUOTE_KEYS = ["direction", "fulfillmentId", "returnId", "packageId", "parcel"];
const BUY_KEYS = [...QUOTE_KEYS, "orderId", "resumeLabelId", "format", "rateId", "shipmentId", "carrierCode", "serviceCode", "serviceName"];

const object = (raw: unknown): Record<string, unknown> => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new UserError(400, "the body must be a JSON object", { field: "body" });
  return raw as Record<string, unknown>;
};
const known = (input: Record<string, unknown>, keys: readonly string[]) => {
  const unknown = Object.keys(input).filter((k) => input[k] !== undefined && !keys.includes(k));
  if (unknown.length) throw new UserError(400, `unknown field: ${unknown[0]}`, { field: unknown[0], code: "INVALID" });
};
const id = (v: unknown, field: string): string | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || !UUID.test(v)) throw new UserError(400, `${field} must be a UUID`, { field, code: "INVALID" });
  return v.toLowerCase();
};
const ref = (v: unknown, field: string): string | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || !REF.test(v.trim())) throw new UserError(400, `${field} is 1 to 200 letters, digits, '_', '.', ':' or '-'`, { field, code: "INVALID" });
  return v.trim();
};
const parcelOf = (v: unknown): Parcel | undefined => {
  if (v === undefined || v === null) return undefined;
  const p = object(v);
  known(p, ["weightGrams", "lengthMm", "widthMm", "heightMm"]);
  const parcel: Parcel = { weightGrams: p.weightGrams as number };
  for (const side of ["lengthMm", "widthMm", "heightMm"] as const) if (p[side] !== undefined && p[side] !== null) parcel[side] = p[side] as number;
  validateParcel(parcel, (message) => { throw new UserError(400, message, { field: "parcel", code: "INVALID" }); });
  return parcel;
};

/** The quote route's body. */
export function quoteInput(raw: unknown): QuoteInput {
  const input = object(raw ?? {});
  known(input, QUOTE_KEYS);
  const direction = input.direction ?? "outbound";
  if (direction !== "outbound" && direction !== "return") throw new UserError(400, "direction is outbound or return", { field: "direction", code: "INVALID" });
  const out: QuoteInput = { direction };
  const fulfillmentId = id(input.fulfillmentId, "fulfillmentId"), returnId = id(input.returnId, "returnId"), packageId = id(input.packageId, "packageId");
  if (direction === "return" && !returnId) throw new UserError(400, "a return label names its returnId", { field: "returnId", code: "BLANK" });
  if (direction === "outbound" && returnId) throw new UserError(400, "an outbound label has no returnId", { field: "returnId", code: "INVALID" });
  if (direction === "return" && fulfillmentId) throw new UserError(400, "a return label has no fulfillmentId", { field: "fulfillmentId", code: "INVALID" });
  if (fulfillmentId) out.fulfillmentId = fulfillmentId;
  if (returnId) out.returnId = returnId;
  if (packageId) out.packageId = packageId;
  const parcel = parcelOf(input.parcel);
  if (parcel) out.parcel = parcel;
  return out;
}

/**
 * A purchase's parameters, as the route reads them from its body (with the order and direction it adds) and as the executor reads the stored ones
 * again. They hold ids, a provider's rate and carrier codes and a parcel's numbers: never an address, never a key.
 */
export function buyInput(raw: unknown): BuyInput {
  const input = object(raw);
  known(input, BUY_KEYS);
  const orderId = id(input.orderId, "orderId");
  if (!orderId) throw new UserError(400, "orderId is required", { field: "orderId", code: "BLANK" });
  const target = quoteInput(Object.fromEntries(QUOTE_KEYS.map((k) => [k, input[k]])));
  const format = input.format ?? "pdf";
  if (!LABEL_FORMATS.includes(format as LabelFormat)) throw new UserError(400, "format is pdf, zpl or png", { field: "format", code: "INVALID" });
  const out: BuyInput = { orderId, ...target, format: format as LabelFormat };
  if (input.resumeLabelId !== undefined) {
    known(input, ["orderId", "direction", "returnId", "fulfillmentId", "resumeLabelId", "format"]);
    const resumeLabelId = id(input.resumeLabelId, "resumeLabelId");
    if (!resumeLabelId) throw new UserError(400, "resumeLabelId is required", { field: "resumeLabelId", code: "BLANK" });
    return { ...out, resumeLabelId };
  }
  for (const k of ["rateId", "shipmentId", "carrierCode", "serviceCode"] as const) {
    const v = ref(input[k], k);
    if (v) out[k] = v;
  }
  if (input.serviceName !== undefined && input.serviceName !== null) {
    if (typeof input.serviceName !== "string" || !input.serviceName.trim() || input.serviceName.length > 200) throw new UserError(400, "serviceName is 1 to 200 characters", { field: "serviceName", code: "INVALID" });
    out.serviceName = input.serviceName.trim();
  }
  if (!out.rateId && !(out.carrierCode && out.serviceCode)) {
    throw new UserError(400, "a label is bought from a quoted rate (rateId) or from a carrier service (carrierCode and serviceCode)", { field: "rateId", code: "BLANK" });
  }
  return out;
}

// ---- the view (the Admin's JSON contract) ----------------------------------------------------

export type ShippingLabelView = {
  id: string; orderId: string; fulfillmentId: string | null; returnId: string | null; direction: ShippingLabelDirection; reference: string; provider: string;
  providerLabelId: string | null; status: ShippingLabelStatus; format: LabelFormat; carrierCode: string | null; serviceCode: string | null; serviceName: string | null;
  trackingCompany: string | null; trackingNumber: string | null; trackingUrl: string | null; labelUrl: string | null; costMinor: string | null; currency: string | null;
  lastError: string | null; createdAt: string; updatedAt: string; voidedAt: string | null; version: number;
};

export const labelView = (r: LabelRow): ShippingLabelView => ({
  id: r.id, orderId: r.orderId, fulfillmentId: r.fulfillmentId, returnId: r.returnId, direction: r.direction, reference: r.reference, provider: r.provider,
  providerLabelId: r.providerLabelId, status: r.status, format: r.format, carrierCode: r.carrierCode, serviceCode: r.serviceCode, serviceName: r.serviceName,
  trackingCompany: r.trackingCompany, trackingNumber: r.trackingNumber, trackingUrl: r.trackingUrl, labelUrl: r.labelUrl,
  costMinor: r.costMinor === null ? null : String(r.costMinor), currency: r.currency, lastError: r.lastError,
  createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(), voidedAt: r.voidedAt?.toISOString() ?? null, version: r.version,
});

// ---- reads ------------------------------------------------------------------------------------

/** An order's labels, newest first. */
export async function listOrderLabels(db: Queryable, orgId: string, orderId: string): Promise<ShippingLabelView[]> {
  const rows = await db.select().from(shippingLabels).where(and(eq(shippingLabels.orgId, orgId), eq(shippingLabels.orderId, orderId)))
    .orderBy(desc(shippingLabels.createdAt), desc(shippingLabels.id));
  return rows.map(labelView);
}

/** The purchased prepaid return labels of these returns, by return id: what a customer may download. */
export async function activeReturnLabels(db: Queryable, orgId: string, returnIds: readonly string[]): Promise<Map<string, LabelRow>> {
  if (!returnIds.length) return new Map();
  const rows = await db.select().from(shippingLabels).where(and(eq(shippingLabels.orgId, orgId), eq(shippingLabels.direction, "return"),
    eq(shippingLabels.status, "purchased"), inArray(shippingLabels.returnId, [...returnIds])));
  return new Map(rows.map((r) => [r.returnId!, r]));
}

/** Whether the shop has a label provider, and which. */
export function labelProviderOf(settings: ShopSettings, opts: RateOptions = {}): string | null {
  return labelPortFromSettings(settings, opts)?.provider ?? null;
}

// ---- what a shipment is -----------------------------------------------------------------------

const keyOf = (settings: ShopSettings, provider: string) => labelKeyOf(settings.shipping, provider) ?? "";
/** A provider URL a person may open: https, or http on the injected loopback origin of a local mock provider. */
const safeUrl = (raw: string | null, provider: string, opts: RateOptions) => {
  const base = opts.baseUrls?.[hostOf(provider)];
  return safeProviderUrl(raw, base ? httpTestOrigin(base) : undefined);
};

const notConfigured = () => new UserError(409, "the shop has no label provider: set shipping.rateProvider and its API key", { code: "LABEL_PROVIDER_NOT_CONFIGURED" });

type Shipment = { origin: MailingAddress; destination: MailingAddress; parcel: Parcel; customs?: Exclude<ReturnType<typeof buildCheckoutParcels>, null>["customs"] };

/**
 * Where a label's parcel goes from and to, what it weighs and its customs, read in single statements with no transaction open. Outbound runs from
 * the shop's origin (its default active location's address, else the shop's) to the order's shipping address; a return runs back. The parcel packs
 * the fulfilment's lines (else the order's, or the return's) as checkout packs a cart (live-rates.ts), in the named package or the default one; a
 * parcel the caller gives replaces it.
 */
async function shipmentOf(db: Queryable, orgId: string, order: typeof orders.$inferSelect, target: QuoteInput): Promise<Shipment> {
  const lines = target.returnId
    ? sql`select ol.product_title, ol.variant_title, rl.quantity, ol.unit_price_minor, ol.requires_shipping, ol.variant_id from base.cm__return_lines rl
        join base.cm__order_lines ol on ol.org_id = rl.org_id and ol.id = rl.order_line_id where rl.org_id = ${orgId} and rl.return_id = ${target.returnId}`
    : target.fulfillmentId
      ? sql`select ol.product_title, ol.variant_title, fl.quantity, ol.unit_price_minor, ol.requires_shipping, ol.variant_id from base.cm__fulfillment_lines fl
          join base.cm__order_lines ol on ol.org_id = fl.org_id and ol.id = fl.order_line_id where fl.org_id = ${orgId} and fl.fulfillment_id = ${target.fulfillmentId}`
      : sql`select ol.product_title, ol.variant_title, coalesce(ol.edited_quantity, ol.quantity) as quantity, ol.unit_price_minor, ol.requires_shipping, ol.variant_id
          from base.cm__order_lines ol where ol.org_id = ${orgId} and ol.order_id = ${order.id}`;
  const pkgFilter = target.packageId ? sql`id = ${target.packageId}` : sql`is_default`;
  type Line = { title: string; variantTitle: string; quantity: number; unitMinor: string; requiresShipping: boolean; weightGrams: number | null; lengthMm: number | null; widthMm: number | null; heightMm: number | null; hsCode: string | null; countryHsCodes: Record<string, string>; countryOfOrigin: string | null };
  const [facts] = (await db.execute<{ origin: Record<string, string | null> | null; shop: Record<string, string | null> | null; pkg: PackageSize | null; lines: Line[] | null }>(sql`select
    (select address from base.cm__locations where org_id = ${orgId} and active order by is_default desc, id limit 1) as origin,
    (select address from base.cm__shops where org_id = ${orgId}) as shop,
    (select json_build_object('lengthMm', length_mm, 'widthMm', width_mm, 'heightMm', height_mm, 'emptyWeightGrams', empty_weight_grams)
      from base.cm__packages where org_id = ${orgId} and ${pkgFilter}) as pkg,
    (select json_agg(json_build_object('title', l.product_title, 'variantTitle', l.variant_title, 'quantity', l.quantity, 'unitMinor', l.unit_price_minor::text,
        'requiresShipping', l.requires_shipping, 'weightGrams', v.weight_grams, 'lengthMm', v.length_mm, 'widthMm', v.width_mm, 'heightMm', v.height_mm,
        'hsCode', v.hs_code, 'countryHsCodes', v.country_hs_codes, 'countryOfOrigin', v.country_of_origin))
      from (${lines}) l left join base.cm__variants v on v.org_id = ${orgId} and v.id = l.variant_id) as lines`)).rows;
  if (target.packageId && !facts?.pkg) throw new UserError(404, "package not found", { field: "packageId", code: "NOT_FOUND" });
  const shopOrigin = mailingAddress(facts?.origin ?? facts?.shop ?? null);
  if (!shopOrigin?.countryCode) throw new UserError(409, "the shop has no address to ship from: set its default location's address", { code: "LABEL_NO_ORIGIN" });
  const buyer = mailingAddress(order.shippingAddress);
  if (!buyer?.countryCode) throw new UserError(409, "the order has no shipping address", { code: "LABEL_NO_ADDRESS" });
  const route = target.direction === "return" ? { origin: buyer, destination: shopOrigin } : { origin: shopOrigin, destination: buyer };
  const packLines: PackLine[] = (facts?.lines ?? []).map((l) => ({
    title: [l.title, l.variantTitle === "Default Title" ? "" : l.variantTitle].filter(Boolean).join(" - "), quantity: l.quantity, unitMinor: BigInt(l.unitMinor),
    requiresShipping: l.requiresShipping, weightGrams: l.weightGrams, lengthMm: l.lengthMm, widthMm: l.widthMm, heightMm: l.heightMm, hsCode: l.hsCode, countryHsCodes: l.countryHsCodes, countryOfOrigin: l.countryOfOrigin,
  }));
  const packed = buildCheckoutParcels(packLines, facts?.pkg ?? null, order.currency, route);
  const parcel = target.parcel ?? packed?.parcels[0];
  if (!parcel) throw new UserError(422, "nothing on the label ships: give a parcel", { field: "parcel", code: "LABEL_NOTHING_TO_SHIP" });
  return { ...route, parcel, ...(packed?.customs ? { customs: packed.customs } : {}) };
}

/** A return that may still get a prepaid label, and that its customer may still download one for. */
export const RETURN_LABEL_STATUSES: readonly ReturnStatus[] = ["requested", "open"];

/**
 * The order and, for a return label, the return, checked to belong together and, for new postage, to still be shipping: a cancelled order gets no
 * new label in either direction (it was cancelled with nothing shipped: src/orders/cancel.ts), a fulfilment must be active, a return must be
 * requested or open. The claim checks again under its lock, so a new purchase approved or retried after a cancellation spends nothing.
 * `forExisting` describes a target that already has a live label (pending or purchased_unreadable): settling or reading back that label may have
 * been paid for already, so it is allowed after the cancellation, under its own reference, and the merchant can then void it.
 */
async function targetOf(db: Queryable, orgId: string, orderId: string, target: QuoteInput, lock: boolean, forExisting = false) {
  const [order] = await db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId)));
  if (!order) throw new UserError(404, "order not found", { code: "NOT_FOUND" });
  if (!forExisting && (order.status === "cancelled" || order.cancelledAt)) throw new UserError(409, `order #${order.number} is cancelled; it gets no shipping label`, { code: "ORDER_CANCELLED" });
  if (target.returnId) {
    const ret = await loadReturn(db, orgId, target.returnId, lock).catch((e) => {
      throw e instanceof WriteError && e.status === 404 ? new UserError(404, "return not found", { field: "returnId", code: "NOT_FOUND" }) : e;
    });
    if (ret.orderId !== order.id) throw new UserError(404, "return not found on this order", { field: "returnId", code: "NOT_FOUND" });
    if (!forExisting && !RETURN_LABEL_STATUSES.includes(ret.status)) throw new UserError(409, `this return is ${ret.status}; only a requested or open return gets a label`, { field: "returnId", code: "RETURN_NOT_OPEN" });
  }
  if (target.fulfillmentId) {
    const [f] = await db.select({ orderId: fulfillments.orderId, status: fulfillments.status }).from(fulfillments).where(and(eq(fulfillments.orgId, orgId), eq(fulfillments.id, target.fulfillmentId)));
    if (!f || f.orderId !== order.id) throw new UserError(404, "fulfillment not found on this order", { field: "fulfillmentId", code: "NOT_FOUND" });
    if (!forExisting && !isActive(f)) throw new UserError(409, `the fulfillment is ${f.status}; only a fulfillment that is shipping gets a label`, { field: "fulfillmentId", code: "FULFILLMENT_NOT_ACTIVE" });
  }
  return order;
}

/**
 * An order's outbound postage is bought either for the whole order or per fulfilment, never both: a live order-level label blocks a fulfilment's,
 * and a live label on any of its fulfilments blocks one for the whole order (two fulfilments of a split shipment may each have their own). Read
 * under the order's lock, which every outbound claim takes first.
 */
async function refuseOverlap(tx: Tx, orgId: string, input: BuyInput) {
  if (input.direction !== "outbound") return;
  const [other] = await tx.select({ id: shippingLabels.id }).from(shippingLabels).where(and(
    eq(shippingLabels.orgId, orgId), eq(shippingLabels.orderId, input.orderId), eq(shippingLabels.direction, "outbound"),
    inArray(shippingLabels.status, [...ACTIVE]), input.fulfillmentId ? isNull(shippingLabels.fulfillmentId) : isNotNull(shippingLabels.fulfillmentId),
  )).limit(1);
  if (!other) return;
  throw new UserError(409, input.fulfillmentId
    ? "the order already has a label for the whole order: void it before buying one for a fulfillment"
    : "a fulfillment of this order already has a label: void it, or buy the label for a fulfillment", { field: "fulfillmentId", code: "LABEL_TARGET_OVERLAP" });
}

const targetId = (t: { orderId: string; fulfillmentId?: string | null; returnId?: string | null }) => t.returnId ?? t.fulfillmentId ?? t.orderId;
const sameTarget = (orgId: string, t: LabelTarget) => and(eq(shippingLabels.orgId, orgId), eq(shippingLabels.direction, t.direction),
  sql`coalesce(${shippingLabels.returnId}, ${shippingLabels.fulfillmentId}, ${shippingLabels.orderId}) = ${targetId(t)}`);

/** The reference the target's next label is bought under: a voided or failed label spent its reference, so the next one counts past it. */
async function nextReference(db: Queryable, orgId: string, t: LabelTarget): Promise<string> {
  const [{ spent }] = await db.select({ spent: sql<number>`count(*)::int` }).from(shippingLabels)
    .where(and(sameTarget(orgId, t), inArray(shippingLabels.status, ["voided", "failed"])));
  return `${t.direction === "return" ? "ret" : "out"}:${targetId(t)}:${spent + 1}`;
}

// ---- quote ------------------------------------------------------------------------------------

/** What the shop's provider asks for the target's parcel, in the order's currency, cheapest first, quoted under the reference the label will be bought under. */
export async function quoteOrderLabelRates(db: Db, orgId: string, orderId: string, input: QuoteInput, settings: ShopSettings, opts: RateOptions = {}): Promise<{ provider: string; reference: string; rates: RateQuote[] }> {
  const port = ratePortFromSettings(settings, opts);
  if (!port) throw notConfigured();
  const order = await targetOf(db, orgId, orderId, input, false);
  const shipment = await shipmentOf(db, orgId, order, input);
  const reference = await nextReference(db, orgId, { orderId: order.id, ...input });
  try {
    const rates = await port.quoteRates({
      origin: shipment.origin, destination: shipment.destination, parcels: [shipment.parcel], currency: order.currency, reference, ...(shipment.customs ? { customs: shipment.customs } : {}),
    });
    return { provider: port.provider, reference, rates };
  } catch (e) {
    if (!(e instanceof ShippingRatePortError)) throw e;
    const message = redact(e.message, keyOf(settings, port.provider));
    logger.warn("shipping.label_quote_failed", { orgId, provider: port.provider, code: e.code });
    if (e.code === "rejected") throw new UserError(422, `the provider refused the quote: ${message}`, { code: "LABEL_RATE_REJECTED" });
    throw new UserError(502, `the label provider could not quote (${e.code}): ${message}`, { code: "LABEL_PROVIDER_ERROR" });
  }
}

// ---- the state machine ------------------------------------------------------------------------

/**
 * Moves a label the claim or finalize read under its lock, by its version. Null when another caller moved it first. A move the table does not allow is a
 * bug in this file, never a caller's mistake.
 */
async function move(tx: Tx, row: LabelRow, to: ShippingLabelStatus, patch: Patch = {}): Promise<LabelRow | null> {
  if (!MOVES[row.status].includes(to)) throw new Error(`a ${row.status} shipping label cannot become ${to}`);
  const [moved] = await tx.update(shippingLabels).set({ ...patch, status: to, updatedAt: sql`now()`, version: sql`${shippingLabels.version} + 1` })
    .where(and(eq(shippingLabels.orgId, row.orgId), eq(shippingLabels.id, row.id), eq(shippingLabels.version, row.version))).returning();
  return moved ?? null;
}

/** Locks what serializes the target's purchases: the return for a return label, else the order. Claim and finalize take it first, in that order. */
async function lockTarget(tx: Tx, orgId: string, t: { orderId: string; returnId?: string | null }) {
  if (!t.returnId) return lockOrder(tx, orgId, t.orderId);
  await loadReturn(tx, orgId, t.returnId, true);
  return null;
}

/** `account`: the managed account the label is bought through, for the ledger; null with the shop's own provider key. */
type Claimed = { kind: "done" | "recover" | "buy"; row: LabelRow; account: ShippingAccount | null };

/** New postage on Archway Shipping needs an active account, and a live account needs a deployment that allows live payments. */
function requireManagedPostage(account: ShippingAccount | null) {
  if (account?.status !== "active") throw new UserError(409, "Archway Shipping is not active for this shop", { code: "ARCHWAY_SHIPPING_NOT_ENABLED" });
  if (account.mode === "live" && process.env.ARCHWAY_ALLOW_LIVE_PAYMENTS !== "1") {
    throw new UserError(409, "live postage is not allowed on this deployment", { code: "LIVE_POSTAGE_NOT_ALLOWED" });
  }
}

/** The target's live label (pending, purchased or purchased_unreadable), if any; locked when read by the claim. */
async function liveLabel(db: Queryable, orgId: string, t: LabelTarget, lock: boolean) {
  const q = db.select({ row: shippingLabels, inFlight: sql<boolean>`${shippingLabels.lastError} is null and ${shippingLabels.updatedAt} > now() - ${IN_FLIGHT}` })
    .from(shippingLabels).where(and(sameTarget(orgId, t), inArray(shippingLabels.status, [...ACTIVE])));
  const [live] = lock ? await q.for("update") : await q;
  return live;
}

/**
 * Under the target's lock, the target's live label is read first: a purchased one is the answer, an unreadable one is read back, and a pending one is
 * asked for again under its own reference and rate pair, even after the order, fulfilment or return stopped shipping, so postage the provider may
 * already have charged for is settled and can be voided. Only a new purchase (no live label) is refused for a cancelled order, an inactive
 * fulfilment, a return that is not open, or an overlapping target, so no new postage is spent on them.
 */
async function claim(tx: Tx, orgId: string, input: BuyInput, provider: string): Promise<Claimed> {
  const order = await lockTarget(tx, orgId, input);
  const live = await liveLabel(tx, orgId, input, true);
  // A stale resume (including a delayed approval) must never create postage or settle a replacement.
  if (input.resumeLabelId && live?.row.id !== input.resumeLabelId) {
    throw new UserError(409, "This shipping label is no longer active. Reload the page.", { code: "LABEL_NOT_ACTIVE" });
  }
  await targetOf(tx, orgId, input.orderId, input, false, !!live);
  const account = provider === MANAGED ? await managedAccount(tx, orgId) : null;
  if (live) {
    const { row, inFlight } = live;
    if (row.provider !== provider) {
      throw new UserError(409, `the target's label is with ${row.provider}, not the shop's provider now (${provider}): void or settle it there first`, { code: "LABEL_PROVIDER_CHANGED" });
    }
    if (row.status === "purchased") return { kind: "done", row, account };
    if (row.status === "purchased_unreadable") return { kind: row.providerLabelId ? "recover" : "done", row, account };
    const busy = () => new UserError(409, "a purchase of this label is waiting on the provider; try again in a few minutes", { code: "LABEL_PURCHASE_IN_PROGRESS" });
    if (inFlight) throw busy();
    const claimed = await move(tx, row, "pending", { lastError: null });
    if (!claimed) throw busy();
    return { kind: "buy", row: claimed, account };
  }
  if (provider === MANAGED) requireManagedPostage(account);
  if (order) await requireShippingPayment(tx, order, new Date());
  await refuseOverlap(tx, orgId, input);
  const direct = !input.rateId;
  const [row] = await tx.insert(shippingLabels).values({
    orgId, id: randomUUID(), orderId: input.orderId, fulfillmentId: input.fulfillmentId ?? null, returnId: input.returnId ?? null, direction: input.direction,
    reference: await nextReference(tx, orgId, input), provider, status: "pending", format: input.format,
    providerRateId: direct ? null : input.rateId!, providerShipmentId: direct ? null : input.shipmentId ?? null,
    carrierCode: input.carrierCode ?? null, serviceCode: input.serviceCode ?? null, serviceName: input.serviceName ?? null,
  }).returning();
  return { kind: "buy", row, account };
}

/** What the provider answered a purchase or a read-back with, as the move it makes. */
type Outcome =
  | { to: "purchased"; label: PurchasedLabel }
  | { to: "purchased_unreadable"; labelId: string | null; error: string }
  | { to: "voided"; label: PurchasedLabel }
  | { to: "failed"; error: string }
  /** The provider may have taken the money: keep the reference and its rate pair for the next call. */
  | { to: "pending"; error: string };

function outcomeOfError(e: unknown, secret: string): Outcome {
  const error = redact(e instanceof Error ? e.message : String(e), secret);
  if (!(e instanceof LabelPortError)) return { to: "pending", error };
  if (e.code === "purchased_unreadable") return { to: "purchased_unreadable", labelId: e.labelId ?? null, error };
  if (e.code === "rate_limited" || e.code === "unavailable") return { to: "pending", error };
  return { to: "failed", error };
}

function outcomeOfLabel(label: PurchasedLabel, from: ShippingLabelStatus): Outcome {
  if (label.status === "purchased") return { to: "purchased", label };
  if (label.status === "voided") return from === "pending" ? { to: "failed", error: "the provider holds this reference's label as voided" } : { to: "voided", label };
  return { to: "failed", error: "the provider could not make the label and charged nothing" };
}

function patchOf(outcome: Outcome, row: LabelRow, provider: string, opts: RateOptions): Patch {
  switch (outcome.to) {
    case "purchased":
    case "voided": {
      const { label } = outcome;
      return {
        providerLabelId: label.labelId, providerShipmentId: label.shipmentId ?? row.providerShipmentId, format: label.format,
        trackingCompany: label.tracking.company, trackingNumber: label.tracking.number, trackingUrl: safeUrl(label.tracking.url, provider, opts),
        labelUrl: safeUrl(label.labelUrl, provider, opts), costMinor: BigInt(label.costMinor), currency: label.currency, lastError: null,
        ...(outcome.to === "voided" ? { voidedAt: sql`now()` } : {}),
      };
    }
    case "purchased_unreadable": return { providerLabelId: outcome.labelId ?? row.providerLabelId, lastError: outcome.error };
    case "failed":
    case "pending": return { lastError: outcome.error };
  }
}

/**
 * Gives a fulfilment the tracking of its purchased outbound label, through the fulfilment update (which queues fulfillments/update), when the
 * fulfilment is still shipping and has no tracking number of its own or already has this one. The fulfilment keeps its own notifyCustomer: a
 * customer who was to be told about the shipment is mailed the new tracking, as a person's tracking update would.
 */
async function syncTracking(tx: Tx, orgId: string, label: LabelRow, now: Date): Promise<void> {
  if (label.direction !== "outbound" || !label.fulfillmentId || !label.trackingNumber) return;
  const [f] = await tx.select().from(fulfillments).where(and(eq(fulfillments.orgId, orgId), eq(fulfillments.id, label.fulfillmentId)));
  if (!f || !isActive(f) || (f.trackingNumber !== null && f.trackingNumber !== label.trackingNumber)) return;
  if (f.trackingNumber === label.trackingNumber && f.trackingCompany === label.trackingCompany && f.trackingUrl === label.trackingUrl) return;
  await updateFulfillment(tx, orgId, f.id, f.version, {
    trackingCompany: label.trackingCompany, trackingNumber: label.trackingNumber, trackingUrl: label.trackingUrl, notifyCustomer: f.notifyCustomer,
  }, now);
}

/**
 * Takes a voided outbound label's tracking back off its fulfilment, so the replacement label's tracking is synced onto it (syncTracking keeps a
 * fulfilment's own different number). Only the voided label's own number is cleared: a number a person typed since is theirs and stays.
 */
async function clearTracking(tx: Tx, orgId: string, label: LabelRow, now: Date): Promise<void> {
  if (label.direction !== "outbound" || !label.fulfillmentId || !label.trackingNumber) return;
  const [f] = await tx.select().from(fulfillments).where(and(eq(fulfillments.orgId, orgId), eq(fulfillments.id, label.fulfillmentId)));
  if (!f || !isActive(f) || f.trackingNumber !== label.trackingNumber) return;
  await updateFulfillment(tx, orgId, f.id, f.version, { trackingCompany: null, trackingNumber: null, trackingUrl: null, notifyCustomer: f.notifyCustomer }, now);
}

/** Moves the claimed row to the provider's answer under the target's lock. A row another caller moved meanwhile is answered as it is now. */
async function finalize(db: Db, orgId: string, { row: claimed, account }: Pick<Claimed, "row" | "account">, outcome: Outcome, opts: RateOptions): Promise<LabelRow> {
  return withTx(db, async (tx) => {
    await lockTarget(tx, orgId, claimed);
    const [current] = await tx.select().from(shippingLabels).where(and(eq(shippingLabels.orgId, orgId), eq(shippingLabels.id, claimed.id))).for("update");
    if (current.version !== claimed.version || (outcome.to === "pending" && current.status !== "pending")) return current;
    const moved = await move(tx, current, outcome.to, patchOf(outcome, current, current.provider, opts));
    if (!moved) return current;
    if (moved.status === "purchased") {
      await recordPurchase(tx, moved, account);
      if (moved.direction === "return") await queueEvent(tx, orgId, "shipping_labels/return_purchased", { id: moved.id });
      else await syncTracking(tx, orgId, moved, new Date());
    }
    return moved;
  }, { orgId });
}

// ---- buy --------------------------------------------------------------------------------------

/**
 * Buys the target's label, or answers with the one it already has (`reused`). Idempotent on the target: asking again after a purchase calls no
 * provider; asking again after a provider that may have taken the money asks it again under the same reference and rate pair, and it answers with
 * the label it sold. A provider that refused the purchase charged nothing: the label is `failed` (422), and the next purchase is a new reference.
 */
export async function buyShippingLabel(db: Db, orgId: string, input: BuyInput, settings: ShopSettings, opts: RateOptions = {}, payment?: CaptureDeps & { requestId: string }): Promise<{ label: ShippingLabelView; reused: boolean }> {
  const port = labelPortFromSettings(settings, opts);
  if (!port) throw notConfigured();
  const secret = keyOf(settings, port.provider);
  // A direct purchase describes its shipment before anything is written, so an order with no address or nothing to ship is refused with no row. A
  // target that already has a live label is described as it is (the claim settles that label, and refuses only new postage, under the lock).
  const live = !input.resumeLabelId && await liveLabel(db, orgId, input, false);
  const described = input.rateId || input.resumeLabelId ? undefined
    : await shipmentOf(db, orgId, await targetOf(db, orgId, input.orderId, input, false, !!live), input);
  if (payment && !input.returnId && !input.resumeLabelId && !live) {
    await targetOf(db, orgId, input.orderId, input, false);
    await captureBeforeShipping(db, orgId, input.orderId, payment.requestId, payment);
  }
  const claimed = await withTx(db, (tx) => claim(tx, orgId, input, port.provider), { orgId });
  if (claimed.kind === "done") return { label: labelView(claimed.row), reused: true };
  if (claimed.kind === "recover") return { label: labelView(await recover(db, orgId, port, claimed, secret, opts)), reused: true };

  const row = claimed.row;
  let outcome: Outcome;
  try {
    const request = await labelRequestOf(db, orgId, row, input, described);
    outcome = outcomeOfLabel(await port.purchaseLabel(request), row.status);
  } catch (e) {
    if (e instanceof UserError) {
      // The shipment could no longer be described, so nothing was asked of the provider this time. A fresh row (version 1) was never sent and is
      // failed; a re-claimed one may have been paid for by an earlier call, so it keeps its reference (pending) rather than letting the next purchase
      // move to a new reference and pay twice.
      await finalize(db, orgId, claimed, row.version === 1 ? { to: "failed", error: e.message } : { to: "pending", error: e.message }, opts);
      throw e;
    }
    outcome = outcomeOfError(e, secret);
  }
  if (outcome.to !== "purchased") logger.warn("shipping.label_purchase", { orgId, provider: port.provider, reference: row.reference, outcome: outcome.to });
  const done = await finalize(db, orgId, claimed, outcome, opts);
  if (outcome.to === "failed" && done.status === "failed") {
    throw new UserError(422, `the label provider refused the label and charged nothing: ${outcome.error}`, { code: "LABEL_REJECTED" });
  }
  if (outcome.to === "pending" && done.status === "pending") {
    throw Object.assign(new UserError(502, `the label provider did not confirm the purchase; ask again to finish it under the same reference: ${outcome.error}`, { code: "LABEL_PROVIDER_ERROR" }), { outcomeUnknown: true });
  }
  return { label: labelView(done), reused: false };
}

/** The provider request for a claimed row: its reference and persisted rate pair, or its carrier service with the shipment described afresh. */
async function labelRequestOf(db: Db, orgId: string, row: LabelRow, input: BuyInput, described?: Shipment): Promise<LabelRequest> {
  const common = { reference: row.reference, format: row.format, isReturn: row.direction === "return" };
  if (row.providerRateId) return { ...common, rateId: row.providerRateId, ...(row.providerShipmentId ? { shipmentId: row.providerShipmentId } : {}) };
  const target: QuoteInput = { direction: row.direction, ...(row.fulfillmentId ? { fulfillmentId: row.fulfillmentId } : {}), ...(row.returnId ? { returnId: row.returnId } : {}), packageId: input.packageId, parcel: input.parcel };
  // The row is already claimed: it is described as it is, even for a target that stopped shipping since, so its label is settled and can be voided.
  const shipment = described ?? await shipmentOf(db, orgId, await targetOf(db, orgId, row.orderId, target, false, true), target);
  return { ...common, origin: shipment.origin, destination: shipment.destination, parcel: shipment.parcel, carrierCode: row.carrierCode!, serviceCode: row.serviceCode!, ...(shipment.customs ? { customs: shipment.customs } : {}) };
}

/** Reads back a label the provider sold but whose answer could not be read. A provider that has no such label, or cannot answer now, leaves it as it is. */
async function recover(db: Db, orgId: string, port: LabelPort, claimed: Claimed, secret: string, opts: RateOptions): Promise<LabelRow> {
  const { row } = claimed;
  let label: PurchasedLabel | null;
  try {
    label = await port.getLabel(row.providerLabelId!);
  } catch (e) {
    throw new UserError(502, `the label provider could not read the label back: ${redact(e instanceof Error ? e.message : String(e), secret)}`, { code: "LABEL_PROVIDER_ERROR" });
  }
  if (!label) return row;
  const outcome = outcomeOfLabel(label, row.status);
  if (outcome.to === "failed") return row;
  return finalize(db, orgId, claimed, outcome, opts);
}

// ---- void -------------------------------------------------------------------------------------

/**
 * Asks the provider that sold the label for the postage back, whichever provider the shop uses now: a managed label through the account it was bought
 * with, another through the shop's key for that provider. A voided label is answered as it is, with no provider call.
 */
export async function voidShippingLabel(db: Db, orgId: string, labelId: string, settings: ShopSettings, opts: RateOptions = {}): Promise<{ label: ShippingLabelView }> {
  const [row] = await withTx(db, (tx) => tx.select().from(shippingLabels).where(and(eq(shippingLabels.orgId, orgId), eq(shippingLabels.id, labelId))), { orgId });
  if (!row) throw new UserError(404, "shipping label not found", { code: "NOT_FOUND" });
  if (row.status === "voided") return { label: labelView(row) };
  if (row.status === "pending" || row.status === "failed" || !row.providerLabelId) {
    throw new UserError(409, `a ${row.status} label${row.providerLabelId ? "" : " with no provider label id"} cannot be voided`, { code: "LABEL_NOT_VOIDABLE" });
  }
  const accountKey = row.provider === MANAGED ? await managedKeyOfLabel(db, orgId, row.id) : null;
  const port = voidPortFromSettings(settings, row.provider, opts, accountKey);
  if (!port) {
    const now = labelProviderOf(settings, opts);
    if (!now) throw notConfigured();
    throw new UserError(409, `the label was bought with ${row.provider}, and the shop no longer has its key; the shop's provider is now ${now}`, { code: "LABEL_PROVIDER_CHANGED" });
  }
  const secret = accountKey ?? keyOf(settings, row.provider);
  try {
    await port.voidLabel(row.providerLabelId);
  } catch (e) {
    const message = redact(e instanceof Error ? e.message : String(e), secret);
    logger.warn("shipping.label_void_failed", { orgId, provider: port.provider, reference: row.reference, code: e instanceof LabelPortError ? e.code : "error" });
    if (e instanceof LabelPortError && e.code === "already_shipped") throw new UserError(409, `the carrier has the parcel; the label cannot be voided: ${message}`, { code: "LABEL_ALREADY_SHIPPED" });
    if (e instanceof LabelPortError && e.code === "not_found") throw new UserError(404, `the label provider has no such label: ${message}`, { code: "LABEL_NOT_FOUND" });
    if (e instanceof LabelPortError && e.code === "rejected") throw new UserError(422, `the label provider refused the void: ${message}`, { code: "LABEL_REJECTED" });
    // The void may have reached the provider; voiding again is not an error there, so the request may be run again.
    throw Object.assign(new UserError(502, `the label provider did not confirm the void: ${message}`, { code: "LABEL_PROVIDER_ERROR" }), { outcomeUnknown: true });
  }
  return { label: labelView(await settleVoid(db, orgId, row)) };
}

/** Moves a label the provider gave the postage back for to voided, once, with its ledger entry. */
function settleVoid(db: Db, orgId: string, row: LabelRow, refundReference?: string | null): Promise<LabelRow> {
  return withTx(db, async (tx) => {
    await lockTarget(tx, orgId, row);
    const [current] = await tx.select().from(shippingLabels).where(and(eq(shippingLabels.orgId, orgId), eq(shippingLabels.id, row.id))).for("update");
    if (current.status === "voided") return current;
    const voided = await move(tx, current, "voided", { voidedAt: sql`now()` });
    if (!voided) return current;
    await recordVoid(tx, voided, refundReference ?? voided.providerLabelId);
    await clearTracking(tx, orgId, voided, new Date());
    return voided;
  }, { orgId });
}

/**
 * The managed provider reports a refund it completed (src/webhooks/shipping.ts). The label is voided when it still stands; one already voided, and a
 * refund that names no label of the shop's, change nothing. Answers whether a label was voided.
 */
export async function recordManagedRefund(db: Db, orgId: string, refund: { id: string | null; providerLabelId: string }): Promise<boolean> {
  const [row] = await withTx(db, (tx) => tx.select().from(shippingLabels).where(and(eq(shippingLabels.orgId, orgId), eq(shippingLabels.provider, MANAGED),
    eq(shippingLabels.providerLabelId, refund.providerLabelId), inArray(shippingLabels.status, ["purchased", "purchased_unreadable"]))), { orgId });
  return row ? (await settleVoid(db, orgId, row, refund.id)).status === "voided" : false;
}
