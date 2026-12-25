// Native commit-time UUID webhook format (`payloadFormat: "archway_v1"`):
//   - Canonical native topics (`commerce.order.paid`, `commerce.order.created`, `commerce.order.refunded`, `commerce.order.cancelled`)
//   - Immutable commit-time snapshots captured on `base.cm__outbox.snapshot` inside the committing transaction
//   - Envelope (`schema: "archway.commerce.event.v1"`) and `X-Archway-*` / `X-Archway-Signature-V2` headers
import { createHash, createHmac } from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { orderEdits, orderLines, orders, refundLines, refunds, type Attribute, type OrderEditShippingChange } from "../db/schema.ts";
import { minorAsNumber, shareMinor, subtractMinor, sumMinor } from "../money/money.ts";
import { shopifyCharges, shopifyTotalMinor } from "../orders/imported-refunds.ts";
import type { SnapshotEligibility } from "../orders/fulfillment-eligibility.ts";
import type { LineState } from "../orders/state.ts";

export const WEBHOOK_PAYLOAD_FORMATS = ["shopify", "archway_v1"] as const;
export type WebhookPayloadFormat = (typeof WEBHOOK_PAYLOAD_FORMATS)[number];
export const ARCHWAY_V1_SCHEMA = "archway.commerce.event.v1";

export const ARCHWAY_V1_TOPICS = ["orders/create", "orders/paid", "refunds/create", "orders/cancelled"] as const;

const TO_NATIVE_TOPIC: Readonly<Record<string, string>> = {
  "orders/paid": "commerce.order.paid",
  "orders/create": "commerce.order.created",
  "refunds/create": "commerce.order.refunded",
  "orders/cancelled": "commerce.order.cancelled",
};

const FROM_NATIVE_TOPIC: Readonly<Record<string, string>> = {
  "commerce.order.paid": "orders/paid",
  "commerce.order.created": "orders/create",
  "commerce.order.refunded": "refunds/create",
  "commerce.order.cancelled": "orders/cancelled",
};

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);

/** Checked bigint-to-number conversion for native JSON payloads; throws on overflow or unexpected negative minor amounts. */
export function safeMinorAsNumber(value: bigint, opts: { allowNegative?: boolean } = {}): number {
  if (!opts.allowNegative && value < 0n) {
    throw new RangeError(`Minor amount must be non-negative, got ${value}`);
  }
  if (value > MAX_SAFE || value < MIN_SAFE) {
    throw new RangeError(`Minor amount ${value} exceeds safe integer range`);
  }
  return minorAsNumber(value);
}

/** True when a canonical catalogue topic captures an immutable commit-time snapshot for `archway_v1` delivery. */
export const isArchwayV1Topic = (topic: string): boolean =>
  Object.prototype.hasOwnProperty.call(TO_NATIVE_TOPIC, topic);

/** Maps a catalogue outbox topic to its native `archway_v1` topic name. */
export const archwayV1TopicName = (topic: string): string =>
  TO_NATIVE_TOPIC[topic] ?? `commerce.${topic.replace(/\//g, ".")}`;

/** Resolves a native `archway_v1` topic name back to its canonical catalogue topic, if known. */
export const resolveArchwayV1Topic = (raw: unknown): string | undefined =>
  typeof raw === "string" ? FROM_NATIVE_TOPIC[raw.trim()] : undefined;

/** Synthetic merchant-agnostic native `archway_v1` sample payload for `Send test notification`. */
export function archwayV1Sample(topic: string, now = new Date()): Record<string, unknown> {
  const ts = now.toISOString();
  switch (topic) {
    case "orders/paid":
    case "orders/create": {
      const base = {
        order_id: "00000000-0000-7000-8000-000000000001",
        order_number: 1001,
        placed_at: ts,
        currency: "USD",
        total_minor: 3000,
        email: "customer@example.com",
        shipping_address: {
          firstName: "Alex",
          lastName: "Mercer",
          address1: "100 Sample Way",
          city: "Austin",
          provinceCode: "TX",
          zip: "78701",
          countryCode: "US",
        },
        shipping_lines: [{
          title: "Standard",
          code: "Standard",
          kind: "shipping",
          rate_id: "00000000-0000-7000-8000-000000000006",
          price_minor: 500,
          discounted_price_minor: 500,
        }],
        risk_level: "LOW",
        hold_reason: null,
        attributes: [{ key: "gift_note", value: "Happy birthday" }],
        lines: [{
          line_item_id: "00000000-0000-7000-8000-000000000002",
          product_id: "00000000-0000-7000-8000-000000000003",
          variant_id: "00000000-0000-7000-8000-000000000004",
          sku: "SAMPLE-SKU-1",
          quantity: 1,
          unit_price_minor: 2500,
          discount_minor: 0,
          attributes: [{ key: "engraving", value: "Sample" }],
        }],
      };
      return topic === "orders/paid"
        ? { ...base, fulfillment_eligible: true, fulfillment_blockers: [] }
        : base;
    }
    case "refunds/create":
      return {
        order_id: "00000000-0000-7000-8000-000000000001",
        refund_id: "00000000-0000-7000-8000-000000000005",
        refunded_at: ts,
        currency: "USD",
        amount_minor: 2500,
        lines: [{
          line_item_id: "00000000-0000-7000-8000-000000000002",
          quantity: 1,
          restock_type: "cancel",
          current_quantity: 0,
          remaining_printable_quantity: 0,
        }],
      };
    case "orders/cancelled":
      return {
        order_id: "00000000-0000-7000-8000-000000000001",
        cancelled_at: ts,
        reason: "customer",
      };
    default:
      throw new Error(`Unsupported archway_v1 topic: ${topic}`);
  }
}

type OrderRow = typeof orders.$inferSelect;
type RefundRow = typeof refunds.$inferSelect;

export type OrderSnapshotLineInput = {
  id: string;
  productId: string | null;
  variantId: string | null;
  sku: string | null;
  quantity: number;
  editedQuantity: number | null;
  unitPriceMinor: bigint;
  discountMinor: bigint;
  editDiscountMinor: bigint;
  attributes: Attribute[] | null;
};

export type OrderSnapshotShippingLine = {
  title: string | null;
  code: string | null;
  kind: string | null;
  rate_id: string | null;
  price_minor: number;
  discounted_price_minor: number;
};

type StoredShippingMethod = {
  title?: unknown;
  code?: unknown;
  kind?: unknown;
  rateId?: unknown;
};

const cleanShippingText = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

/** Deterministic UUID identifying an order's placed shipping line across order-edit sessions and commit-time snapshots. */
export function placedShippingId(orderId: string): string {
  const h = createHash("sha256").update(`placed-shipping:${orderId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Resolves the order's active shipping lines at snapshot time from its placed shipping method/charges
 * plus any committed order-edit shipping changes (in chronological order).
 */
export function resolveOrderShippingLines(
  order: OrderRow,
  shippingChanges: readonly OrderEditShippingChange[] = [],
): OrderSnapshotShippingLine[] {
  const shown = shopifyCharges(order);
  const charged = subtractMinor(shown.shippingMinor, shown.shippingDiscountMinor);
  const rawMethod = order.shippingMethod;
  const method = rawMethod && typeof rawMethod === "object" && !Array.isArray(rawMethod)
    ? rawMethod as StoredShippingMethod
    : null;
  const title = cleanShippingText(method?.title);
  const code = cleanShippingText(method?.code) ?? title;
  const kind = cleanShippingText(method?.kind);
  const rateId = cleanShippingText(method?.rateId);

  const list: Array<OrderSnapshotShippingLine & { id: string }> = [];
  if (title !== null || code !== null || kind !== null || rateId !== null || shown.shippingMinor > 0n) {
    list.push({
      id: placedShippingId(order.id),
      title,
      code,
      kind,
      rate_id: rateId,
      price_minor: safeMinorAsNumber(shown.shippingMinor),
      discounted_price_minor: safeMinorAsNumber(charged),
    });
  }

  for (const change of shippingChanges) {
    if (change.op === "add_shipping") {
      const price = safeMinorAsNumber(BigInt(change.toPriceMinor ?? "0"));
      const addedTitle = cleanShippingText(change.title);
      list.push({
        id: change.shippingLineId,
        title: addedTitle,
        code: addedTitle,
        kind: null,
        rate_id: null,
        price_minor: price,
        discounted_price_minor: price,
      });
    } else if (change.op === "update_shipping") {
      const idx = list.findIndex((s) => s.id === change.shippingLineId);
      if (idx >= 0) {
        const prev = list[idx];
        const nextTitle = cleanShippingText(change.title);
        const titleChanged = nextTitle !== prev.title;
        const priceChanged = change.toPriceMinor != null && change.toPriceMinor !== change.fromPriceMinor;
        const nextPrice = priceChanged
          ? safeMinorAsNumber(BigInt(change.toPriceMinor!))
          : prev.price_minor;
        const nextDiscounted = priceChanged ? nextPrice : prev.discounted_price_minor;
        list[idx] = {
          ...prev,
          title: nextTitle,
          code: titleChanged ? nextTitle : prev.code,
          kind: titleChanged ? null : prev.kind,
          rate_id: titleChanged ? null : prev.rate_id,
          price_minor: nextPrice,
          discounted_price_minor: nextDiscounted,
        };
      }
    } else if (change.op === "remove_shipping") {
      const idx = list.findIndex((s) => s.id === change.shippingLineId);
      if (idx >= 0) list.splice(idx, 1);
    }
  }

  return list.map(({ id: _id, ...line }) => line);
}

/**
 * Pure commit-time order snapshot builder from already-loaded order lines (avoids redundant DB reads on hot paths).
 * Sorts lines deterministically by `id` ascending, respects `editedQuantity ?? quantity` (omitting lines reduced to 0),
 * and scales placed line discounts alongside edit discounts.
 */
export function buildOrderSnapshotFromLines(
  order: OrderRow,
  rows: readonly OrderSnapshotLineInput[],
  opts: { totalMinorOverride?: bigint; shippingChanges?: readonly OrderEditShippingChange[]; eligibility?: SnapshotEligibility } = {},
): Record<string, unknown> {
  const ordered = [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const activeLines = [];
  for (const line of ordered) {
    const effectiveQty = line.editedQuantity ?? line.quantity;
    if (effectiveQty <= 0) continue;
    const scaledPlacedDiscount = line.quantity > 0
      ? shareMinor(line.discountMinor, BigInt(effectiveQty), BigInt(line.quantity))
      : 0n;
    const effectiveDiscount = sumMinor([scaledPlacedDiscount, line.editDiscountMinor]);
    activeLines.push({
      line_item_id: line.id,
      product_id: line.productId,
      variant_id: line.variantId,
      sku: line.sku,
      quantity: effectiveQty,
      unit_price_minor: safeMinorAsNumber(line.unitPriceMinor),
      discount_minor: safeMinorAsNumber(effectiveDiscount),
      attributes: line.attributes ?? [],
    });
  }

  const eligibility = opts.eligibility;
  return {
    order_id: order.id,
    order_number: order.number,
    placed_at: order.placedAt.toISOString(),
    currency: order.currency.trim(),
    total_minor: safeMinorAsNumber(opts.totalMinorOverride ?? shopifyTotalMinor(order)),
    email: order.email,
    shipping_address: order.shippingAddress ?? null,
    shipping_lines: resolveOrderShippingLines(order, opts.shippingChanges),
    risk_level: eligibility ? eligibility.riskLevel : order.riskLevel,
    hold_reason: eligibility ? eligibility.holdReason : (order.holdResolution === null ? order.holdReason : null),
    ...(eligibility ? {
      fulfillment_eligible: eligibility.fulfillmentEligible,
      fulfillment_blockers: eligibility.fulfillmentBlockers,
    } : {}),
    attributes: order.attributes ?? [],
    lines: activeLines,
  };
}

/**
 * Captures the immutable commit-time order snapshot persisted on `cm__outbox.snapshot` for `orders/paid` and `orders/create`.
 * Includes active edit-added lines, respects `editedQuantity ?? quantity` (omitting lines reduced to 0),
 * accepts preloaded `lines` to avoid redundant SQL reads, and allows callers to supply `totalMinorOverride`.
 */
export async function buildOrderSnapshot(
  tx: Tx,
  order: OrderRow,
  opts: { totalMinorOverride?: bigint; lines?: readonly OrderSnapshotLineInput[]; shippingChanges?: readonly OrderEditShippingChange[]; eligibility?: SnapshotEligibility } = {},
): Promise<Record<string, unknown>> {
  const rows = opts.lines ?? await tx
    .select({
      id: orderLines.id,
      productId: orderLines.productId,
      variantId: orderLines.variantId,
      sku: orderLines.sku,
      quantity: orderLines.quantity,
      editedQuantity: orderLines.editedQuantity,
      unitPriceMinor: orderLines.unitPriceMinor,
      discountMinor: orderLines.discountMinor,
      editDiscountMinor: orderLines.editDiscountMinor,
      attributes: orderLines.attributes,
    })
    .from(orderLines)
    .where(and(eq(orderLines.orgId, order.orgId), eq(orderLines.orderId, order.id)))
    .orderBy(asc(orderLines.id));

  let shippingChanges = opts.shippingChanges;
  if (shippingChanges === undefined && order.editedAt !== null) {
    const edits = await tx
      .select({ shippingChanges: orderEdits.shippingChanges })
      .from(orderEdits)
      .where(and(eq(orderEdits.orgId, order.orgId), eq(orderEdits.orderId, order.id)))
      .orderBy(asc(orderEdits.createdAt), asc(orderEdits.id));
    shippingChanges = edits.flatMap((e) => e.shippingChanges ?? []);
  }

  return buildOrderSnapshotFromLines(order, rows, {
    totalMinorOverride: opts.totalMinorOverride,
    shippingChanges,
    eligibility: opts.eligibility,
  });
}

/** Captures the immutable commit-time refund snapshot persisted on `cm__outbox.snapshot` for `refunds/create`. */
export async function buildRefundSnapshot(
  tx: Tx,
  order: OrderRow,
  refundId: string,
  rows: readonly RefundRow[],
  amountMinor: bigint,
  states: readonly LineState[],
): Promise<Record<string, unknown>> {
  const ownerIds = [...new Set([refundId, ...rows.map((r) => r.id)])];
  const rLines = ownerIds.length
    ? await tx
        .select({
          orderLineId: refundLines.orderLineId,
          quantity: refundLines.quantity,
          restockType: refundLines.restockType,
        })
        .from(refundLines)
        .where(and(eq(refundLines.orgId, order.orgId), eq(refundLines.orderId, order.id), inArray(refundLines.refundId, ownerIds)))
        .orderBy(asc(refundLines.orderLineId))
    : [];
  const byLine = new Map(states.map((s) => [s.line.id, s]));
  const refundedAt = rows[0]?.createdAt ?? new Date();

  return {
    order_id: order.id,
    refund_id: refundId,
    refunded_at: refundedAt.toISOString(),
    currency: order.currency.trim(),
    amount_minor: safeMinorAsNumber(amountMinor),
    lines: rLines.map((rl) => {
      const state = byLine.get(rl.orderLineId);
      const currentQuantity = state ? state.currentQuantity : 0;
      const remainingPrintable = order.status === "cancelled"
        ? 0
        : state ? Math.min(state.remaining, state.currentQuantity) : 0;
      return {
        line_item_id: rl.orderLineId,
        quantity: rl.quantity,
        restock_type: rl.restockType,
        current_quantity: currentQuantity,
        remaining_printable_quantity: remainingPrintable,
      };
    }),
  };
}

/** Captures the immutable commit-time cancellation snapshot persisted on `cm__outbox.snapshot` for `orders/cancelled`. */
export function buildOrderCancelledSnapshot(order: OrderRow): Record<string, unknown> {
  return {
    order_id: order.id,
    cancelled_at: (order.cancelledAt ?? order.updatedAt).toISOString(),
    reason: order.cancelReason ?? null,
  };
}

/**
 * Wraps a commit-time snapshot into the `archway.commerce.event.v1` envelope without reading live DB tables.
 * Fails closed when `snapshot` is missing so internal outbox payloads are never leaked as `archway_v1` events.
 */
export function buildArchwayV1Envelope(o: {
  eventId: string;
  orgId: string;
  topic: string;
  occurredAt: Date;
  snapshot: Record<string, unknown> | null;
  personalData: boolean;
  redact?: (value: unknown) => unknown;
}): Record<string, unknown> {
  if (o.snapshot === null) {
    throw new Error(`archway_v1 delivery for ${o.topic} requires a commit-time snapshot`);
  }
  const data = o.personalData ? o.snapshot : (o.redact ? o.redact(o.snapshot) : o.snapshot);
  return {
    schema: ARCHWAY_V1_SCHEMA,
    event_id: o.eventId,
    org_id: o.orgId,
    topic: archwayV1TopicName(o.topic),
    occurred_at: o.occurredAt.toISOString(),
    data,
  };
}

/** Builds native `archway_v1` webhook headers with `X-Archway-Signature-V2: t=<unix>,v1=<hmac_sha256_hex("${t}.${rawBody}")>`. */
export function archwayV1Headers(o: {
  eventId: string;
  orgId: string;
  topic: string;
  body: string;
  secret: string;
  now: Date;
}): Record<string, string> {
  const timestamp = String(Math.floor(o.now.getTime() / 1000));
  const signature = createHmac("sha256", o.secret).update(`${timestamp}.${o.body}`).digest("hex");
  return {
    "content-type": "application/json",
    "user-agent": "Archway-Commerce-Webhooks/1",
    "x-archway-event-id": o.eventId,
    "x-archway-topic": archwayV1TopicName(o.topic),
    "x-archway-org-id": o.orgId,
    "x-archway-timestamp": timestamp,
    "x-archway-signature-v2": `t=${timestamp},v1=${signature}`,
  };
}
