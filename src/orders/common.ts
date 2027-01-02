// What the order and fulfilment writes share: finding an order by what a person types, the readers for request fields, Shopify-shaped webhook
// payloads, and the outbox row every state change writes in its own transaction.
import { displayOrderName } from "./name.ts";
import { shopifyTotalMinor } from "./imported-refunds.ts";
import { randomUUIDv7 } from "node:crypto";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { UserError, WriteError } from "../admin/input.ts";
import { prepared } from "../db/prepared.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { orderLines, outbox, orders, products, variants, type Attribute } from "../db/schema.ts";
import { decimal, fractionDigits, gid } from "../format.ts";
import { issueCardsForOrder } from "../giftcards/products.ts";
import { issueDigitalGrants } from "../digital/store.ts";
import { isQuietTx } from "../importer/quiet.ts";
import { orderRefMatch, parseOrderRef } from "./holds.ts";
import { computePaidSnapshotEligibility } from "./fulfillment-eligibility.ts";
import { processPaidOrder } from "./processing.ts";
import { buildOrderCancelledSnapshot, buildOrderSnapshot, buildOrderSnapshotFromLines, type OrderSnapshotLineInput } from "../events/archway-v1.ts";

export type OrderRow = typeof orders.$inferSelect;
export type PaymentTiming = "placement" | "separate" | "async";

const insertEvent = prepared<[orgId: string, id: string, topic: string, payload: string, snapshot: string | null], never>("queue_order_event", sql`
  insert into ${outbox} (org_id, id, topic, payload, snapshot) values ($1, $2, $3, $4::jsonb, $5::jsonb)`);

/** Queues one outbox row unless the caller's transaction is quiet. Topics are Shopify's names where Shopify has one. */
export async function queueEvent(
  tx: Tx,
  orgId: string,
  topic: string,
  payload: Record<string, unknown>,
  id = randomUUIDv7(),
  snapshot: Record<string, unknown> | null = null,
): Promise<void> {
  if (isQuietTx(tx)) return;
  await insertEvent(tx, orgId, id, topic, JSON.stringify(payload), snapshot === null ? null : JSON.stringify(snapshot));
}

/** Whether an order was imported from another platform. An order this store took itself has no source (db/0015_import.sql). */
export const isImportedOrder = (order: Pick<OrderRow, "source">): boolean => order.source !== null;

/** The same question in SQL: imported orders (`true`), or orders this store took itself (`false`). */
export const importedOrderPredicate = (imported: boolean) => (imported ? isNotNull(orders.source) : isNull(orders.source));

/** An order imported from Shopify is history: no edit, payment, refund, risk assessment or note changes it. */
export function refuseImported(order: Pick<OrderRow, "source">): void {
  if (isImportedOrder(order)) throw new WriteError(409, "Imported Shopify orders are read-only");
}

/** The order a person named (number, legacy id or uuid), locked for the rest of the transaction. */
export async function lockOrder(tx: Tx, orgId: string, ref: string): Promise<OrderRow> {
  const match = orderRefMatch(ref);
  if (!match) throw new WriteError(404, "order not found");
  const [order] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), match)).limit(1).for("update");
  if (!order) throw new WriteError(404, "order not found");
  refuseImported(order);
  return order;
}

/** The same lookup without the lock, for planners and reads. */
export async function findOrder(db: Queryable, orgId: string, ref: string): Promise<OrderRow> {
  const match = orderRefMatch(ref);
  if (!match) throw new WriteError(404, "order not found");
  const [order] = await db.select().from(orders).where(and(eq(orders.orgId, orgId), match)).limit(1);
  if (!order) throw new WriteError(404, "order not found");
  return order;
}

export type OrderIdFilterResult = { empty: true } | { empty: false; orderId?: string };

/** Resolves optional orderId (UUID) and orderRef (number, legacy id, or UUID) query filters into one canonical order UUID or an empty-result signal. */
export async function resolveOrderIdFilter(
  q: Queryable,
  orgId: string,
  orderId: string | null | undefined,
  orderRef: string | null | undefined,
  orderIdField = "orderId",
): Promise<OrderIdFilterResult> {
  let resolved = orderId !== null && orderId !== undefined ? uuidOf(orderId, orderIdField) : undefined;
  const trimmedRef = orderRef?.trim();
  if (trimmedRef) {
    const parsed = parseOrderRef(trimmedRef);
    if (!parsed) return { empty: true };
    let refOrderId: string;
    if (parsed.kind === "id") {
      refOrderId = parsed.value;
    } else {
      try {
        refOrderId = (await findOrder(q, orgId, trimmedRef)).id;
      } catch (error) {
        if (error instanceof WriteError && error.status === 404) return { empty: true };
        throw error;
      }
    }
    if (resolved && resolved !== refOrderId) return { empty: true };
    resolved = refOrderId;
  }
  return { empty: false, orderId: resolved };
}

export const orderGid = (order: Pick<OrderRow, "legacyId">) => gid("Order", order.legacyId);

/** An order as the `orders/*` webhooks carry it: the fields a consumer routes on, with Shopify's names. */
export function orderPayload(order: OrderRow, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: Number(order.legacyId), admin_graphql_api_id: orderGid(order), name: displayOrderName(order), order_number: order.number, email: order.email,
    financial_status: order.financialStatus, fulfillment_status: order.fulfillmentStatus === "unfulfilled" ? null : order.fulfillmentStatus,
    cancelled_at: order.cancelledAt?.toISOString() ?? null, cancel_reason: order.cancelReason, tags: order.tags.join(", "), note: order.note,
    currency: order.currency, total_price: decimal(shopifyTotalMinor(order), order.currency), updated_at: order.updatedAt.toISOString(),
    ...(order.agentSource ? { source: order.agentSource, source_name: order.agentSource } : {}),
    ...(order.agentProfileUrl ? { agent_profile_url: order.agentProfileUrl } : {}),
    ...extra,
  };
}

type CreatedLine = {
  id: string; productId: string | null; variantId: string | null; productUuid: string | null; variantUuid: string | null;
  title: string; variantTitle: string; sku: string | null;
  quantity: number; editedQuantity: number | null; unitPrice: string; discount: string; editDiscount: string;
  requiresShipping: boolean; attributes: Attribute[] | null;
};

const createdLines = prepared<[orgId: string, orderId: string], CreatedLine>("order_created_lines", sql`
  select l.id, p.legacy_id as "productId", v.legacy_id as "variantId", l.product_id as "productUuid", l.variant_id as "variantUuid",
    l.product_title as title, l.variant_title as "variantTitle",
    l.sku, l.quantity, l.edited_quantity as "editedQuantity", l.unit_price_minor as "unitPrice", l.discount_minor as discount,
    l.edit_discount_minor as "editDiscount", l.requires_shipping as "requiresShipping", l.attributes
  from ${orderLines} l
    left join ${products} p on p.org_id = $1 and p.id = l.product_id
    left join ${variants} v on v.org_id = $1 and v.id = l.variant_id
  where l.org_id = $1 and l.order_id = $2 and l.added_by_edit_id is null
  order by l.id`);

/** `id` lets a caller take its place in the outbox order before the order's final state is known: `orders/create` must sort before `orders/paid`. */
export async function queueOrderCreated(tx: Tx, order: OrderRow, extra: Record<string, unknown> = {}, id?: ReturnType<typeof randomUUIDv7>): Promise<void> {
  const { orgId, currency } = order;
  const lines = await createdLines(tx, orgId, order.id);
  const money = (minor: bigint) => {
    const digits = fractionDigits(currency);
    const [whole, fraction] = decimal(minor, currency).split(".");
    return digits ? `${whole}.${fraction.padEnd(digits, "0")}` : whole;
  };

  const snapshot = isQuietTx(tx) ? null : buildOrderSnapshotFromLines(order, lines.map((line) => ({
    id: line.id,
    productId: line.productUuid,
    variantId: line.variantUuid,
    sku: line.sku,
    quantity: line.quantity,
    editedQuantity: line.editedQuantity,
    unitPriceMinor: BigInt(line.unitPrice),
    discountMinor: BigInt(line.discount),
    editDiscountMinor: BigInt(line.editDiscount),
    attributes: line.attributes,
  })));
  await queueEvent(tx, orgId, "orders/create", orderPayload(order, {
    id: order.legacyId.toString(), number: order.number, totalMinor: shopifyTotalMinor(order).toString(), total_price: money(shopifyTotalMinor(order)),
    created_at: order.createdAt.toISOString(), processed_at: order.placedAt.toISOString(),
    ...(Object.keys(order.checkoutExperiments).length ? { checkout_experiments: order.checkoutExperiments } : {}),
    line_items: lines.map((line) => ({
      id: line.id, product_id: line.productId === null ? null : Number(line.productId),
      variant_id: line.variantId === null ? null : Number(line.variantId), title: line.title, variant_title: line.variantTitle,
      sku: line.sku, quantity: line.quantity, price: money(BigInt(line.unitPrice)), total_discount: money(BigInt(line.discount)),
      requires_shipping: line.requiresShipping,
    })),
    ...extra,
  }), id, snapshot);
}

/**
 * `orders/paid`: queued once, in the transaction that makes the order paid (checkout completion, a delayed payment that succeeded, a draft order's payment
 * link, a renewal's invoice, a draft order with nothing to pay). `order` is the row as the update left it. `number` and `totalMinor` are the names
 * `orders/create` uses, kept so a consumer of either topic reads the same fields; the server-side events dispatcher reads them.
 */
export async function queueOrderPaid(tx: Tx, order: OrderRow, opts: {
  timing?: PaymentTiming;
  paymentMinor?: bigint;
  awaitsStripeRisk?: boolean;
  commitStock?: () => Promise<void>;
  lines?: readonly OrderSnapshotLineInput[];
  riskAssessment?: { order: OrderRow; riskReady: boolean; holdHighRiskOrders: boolean };
} = {}): Promise<void> {
  const eligibility = isQuietTx(tx) ? undefined : await computePaidSnapshotEligibility(tx, order, {
    timing: opts.timing,
    awaitsStripeRisk: opts.awaitsStripeRisk,
    riskAssessment: opts.riskAssessment,
  });
  const snapshot = isQuietTx(tx) ? null : await buildOrderSnapshot(tx, order, { lines: opts.lines, eligibility });
  await queueEvent(tx, order.orgId, "orders/paid", orderPayload(order, {
    number: order.number, totalMinor: shopifyTotalMinor(order).toString(), paid_at: order.updatedAt.toISOString(),
    ...(opts.timing === "async" ? { async_payment: true } : opts.timing === "separate" ? { separate_payment: true, payment_minor: (opts.paymentMinor ?? order.capturedMinor).toString() } : {}),
  }), undefined, snapshot);
  // A paid order that holds gift card products owes the buyer their cards (src/giftcards/products.ts); the same transaction makes them.
  await issueCardsForOrder(tx, order);
  // A paid order that holds variants with digital files owes their download links (src/digital/store.ts); the same transaction makes them.
  await issueDigitalGrants(tx, order);
  // Settings > Checkout, "order processing": fulfil and archive with no one's action when the shop asks for it.
  await processPaidOrder(tx, order, opts.awaitsStripeRisk ?? false, opts.commitStock, opts.riskAssessment);
}

/** Queues `orders/cancelled` with its immutable commit-time snapshot for `archway_v1` subscribers. */
export async function queueOrderCancelled(tx: Tx, order: OrderRow, extra: Record<string, unknown> = {}): Promise<void> {
  const snapshot = isQuietTx(tx) ? null : buildOrderCancelledSnapshot(order);
  await queueEvent(tx, order.orgId, "orders/cancelled", orderPayload(order, extra), undefined, snapshot);
}

// ---- readers: each throws WriteError(400) with the field's name ---------------------------------------

export type Input = Record<string, unknown>;

export function obj(value: unknown, field: string): Input {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new UserError(400, `${field} must be an object`, { field: field === "body" ? null : field });
  return value as Input;
}

export function str(value: unknown, field: string, max = 500): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0")) throw new UserError(400, `${field} must be text of 1 to ${max} characters`, { field });
  return value.trim();
}

export const optStr = (value: unknown, field: string, max = 500): string | null | undefined => (value === undefined ? undefined : value === null ? null : str(value, field, max));

export function int(value: unknown, field: string, min = 0, max = 1_000_000): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new UserError(400, `${field} must be a whole number from ${min} to ${max}`, { field });
  return value;
}

/** Money in minor units: a whole number of at least 0. */
export const minor = (value: unknown, field: string): bigint => BigInt(int(value, field, 0, Number.MAX_SAFE_INTEGER));

export function uuidOf(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) throw new UserError(400, `${field} must be a UUID`, { field });
  return value.toLowerCase();
}

export function array(value: unknown, field: string, max = 100): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw new UserError(400, `${field} must be a list of at most ${max}`, { field });
  return value;
}

export function bool(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new UserError(400, `${field} must be true or false`, { field });
  return value;
}

/** Shopify's limit on one tag of an Order (and of a Customer, src/customer/profile-input.ts MAX_TAG). */
export const MAX_TAG_LENGTH = 255;
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Tags the way Shopify keeps them: trimmed, no commas or control characters, at most 255 characters, no repeats (case-insensitive), at most 250. Order is kept.
 * `control: false` refuses only a comma and a NUL among the characters: for tags read from Shopify by the importer,
 * tags to remove, and a full list that may keep stored tags (refuseNewControlTags then checks the ones it adds).
 */
export function tagList(value: unknown, field: string, { control = true }: { control?: boolean } = {}): string[] {
  const items = typeof value === "string" ? value.split(",") : array(value, field, 250);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    if (typeof raw !== "string") throw new UserError(400, `${field} must be text or a list of text`, { field });
    const tag = raw.trim();
    if (!tag) continue;
    if (tag.length > MAX_TAG_LENGTH || tag.includes(",") || (control ? CONTROL.test(tag) : tag.includes("\0"))) {
      throw new UserError(400, `${field}: a tag is at most ${MAX_TAG_LENGTH} characters and has no comma or ${control ? "control character" : "NUL"}`, { field });
    }
    if (!seen.has(tag.toLowerCase())) { seen.add(tag.toLowerCase()); out.push(tag); }
  }
  if (out.length > 250) throw new UserError(400, `${field} may hold at most 250 tags`, { field });
  return out;
}

/** Refuses a tag of `next` with a control character that `stored` does not hold (case-insensitive): a stored one was taken under the rules of its day. */
export function refuseNewControlTags(next: readonly string[], stored: readonly string[], field: string): void {
  const kept = new Set(stored.map((t) => t.toLowerCase()));
  if (next.some((t) => !kept.has(t.toLowerCase()) && CONTROL.test(t))) {
    throw new UserError(400, `${field}: a tag is at most ${MAX_TAG_LENGTH} characters and has no comma or control character`, { field });
  }
}

/**
 * Stored tags with new ones added after them, no repeats (case-insensitive), at most 250. The new tags were read by tagList; a stored tag is kept as it is,
 * because it was taken under the rules of its day (one with a tab, from before control characters were refused, must not make the order refuse a new tag).
 */
export function addTags(stored: readonly string[], added: readonly string[], field: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of [...stored, ...added]) if (!seen.has(tag.toLowerCase())) { seen.add(tag.toLowerCase()); out.push(tag); }
  if (out.length > 250) throw new UserError(400, `${field} may hold at most 250 tags`, { field });
  return out;
}

export const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/** How long a combined cancel holds its order (see cancelOrder): longer than any one Stripe call, short enough that a crashed request cannot hold an order for good. */
export const CANCEL_LEASE_MS = 10 * 60 * 1000;
/** The request that holds this order for a cancel in progress, or null (none, or its lease has lapsed). */
export const cancelReservation = (order: Pick<OrderRow, "cancelReservedBy" | "cancelReservedAt">, now: Date): string | null =>
  order.cancelReservedBy && order.cancelReservedAt && now.getTime() - order.cancelReservedAt.getTime() < CANCEL_LEASE_MS ? order.cancelReservedBy : null;
