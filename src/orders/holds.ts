// Ends a hold on an order: the admin action behind POST /admin/v1/orgs/:orgId/orders/:idOrNumber/hold. An order is held when the payment
// does not match what Archway asked for (another amount or currency, or a second payment for a cart that is already paid). It waits for a person.
//
//   released  the order is good. hold_reason is cleared and the confirmation email, which waited, goes out.
//   refunded  the order is not kept. It is cancelled and its stock and discount uses go back; hold_reason stays, so no confirmation is ever
//             sent. This does not move money: the person refunds in Stripe first, and ending the hold this way is refused until the
//             refund's own events show the order refunded in full (refunded_minor has reached captured_minor), or the order captured
//             nothing. It is also refused while a payment is still processing: its success would land on a cancelled order.
//
// Either way the order records who ended the hold, when and why (hold_resolution, hold_resolved_by, hold_resolved_at, hold_resolution_note).
// "Who" comes from the authenticated governance key (requester.display); an optional `by` in the body is kept only as a display note.
import { randomUUIDv7 } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { withTx } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { orders, paymentTransactions } from "../db/schema.ts";
import { assertKnownKeys, WriteError } from "../admin/input.ts";
import type { UserErrorEntry } from "../admin/input.ts";
import { cancelOrder, lockCartOf } from "../checkout/orders.ts";
import { issueCardsForOrder, settleVoidedCardsOnRelease } from "../giftcards/products.ts";
import { issueDigitalGrants } from "../digital/store.ts";
import { logger } from "../ops/log.ts";
import { processPaidOrder } from "./processing.ts";

export const HOLD_RESOLUTIONS = ["released", "refunded"] as const;
export type HoldResolution = (typeof HOLD_RESOLUTIONS)[number];

export class HoldError extends Error {
  readonly status: 400 | 404 | 409;
  readonly userErrors?: UserErrorEntry[];
  constructor(status: HoldError["status"], message: string, userErrors?: UserErrorEntry[]) {
    super(message);
    this.status = status;
    this.userErrors = userErrors;
  }
}

const MAX_TEXT = 500;

/** Reads and checks the request body. Throws HoldError(400) on anything that is not a resolution, a note, and an optional display note `by`. */
export function parseHoldBody(body: unknown): { resolution: HoldResolution; by?: string; note: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HoldError(400, "the body must be a JSON object", [{ field: null, message: "the body must be a JSON object", code: "INVALID" }]);
  }
  const input = body as Record<string, unknown>;
  try {
    assertKnownKeys(input, ["resolution", "by", "note"]);
  } catch (error) {
    if (error instanceof WriteError) throw new HoldError(400, error.message, error.userErrors);
    throw error;
  }
  const { resolution, by, note } = input;
  if (!(HOLD_RESOLUTIONS as readonly unknown[]).includes(resolution)) {
    const message = `resolution must be one of ${HOLD_RESOLUTIONS.join(", ")}`;
    throw new HoldError(400, message, [{ field: ["resolution"], message, code: "INVALID" }]);
  }
  const text = (value: unknown, field: string, missing: string) => {
    if (typeof value !== "string" || !value.trim()) {
      throw new HoldError(400, missing, [{ field: [field], message: missing, code: "INVALID" }]);
    }
    if (value.includes("\0")) {
      const message = `${field} must not contain NUL bytes`;
      throw new HoldError(400, message, [{ field: [field], message, code: "INVALID" }]);
    }
    if (value.trim().length > MAX_TEXT) {
      const message = `${field} may be at most ${MAX_TEXT} characters`;
      throw new HoldError(400, message, [{ field: [field], message, code: "INVALID" }]);
    }
    return value.trim();
  };
  const parsedNote = text(note, "note", "note is required: say why the hold is ending");
  const parsedBy = by === undefined ? undefined : text(by, "by", "by must not be empty");
  return parsedBy === undefined ? { resolution: resolution as HoldResolution, note: parsedNote } : { resolution: resolution as HoldResolution, by: parsedBy, note: parsedNote };
}

export type ParsedOrderRef = { kind: "number"; value: number } | { kind: "legacy"; value: bigint } | { kind: "id"; value: string };

/** Parses what a person types to name an order: its number, its Shopify-era id or its UUID (lowercased). Null when none of those. */
export function parseOrderRef(ref: string): ParsedOrderRef | null {
  if (/^\d{1,9}$/.test(ref)) return { kind: "number", value: Number(ref) };
  if (/^\d{10,18}$/.test(ref)) return { kind: "legacy", value: BigInt(ref) };
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref)) return { kind: "id", value: ref.toLowerCase() };
  return null;
}

/** The condition that picks an order by what a person types: its number, its Shopify-era id or its UUID. Undefined when the text is none of those. */
export function orderRefMatch(ref: string) {
  const parsed = parseOrderRef(ref);
  if (!parsed) return undefined;
  return parsed.kind === "number" ? eq(orders.number, parsed.value)
    : parsed.kind === "legacy" ? eq(orders.legacyId, parsed.value)
    : eq(orders.id, parsed.value);
}

export async function resolveHold(db: Db, orgId: string, ref: string, input: { resolution: HoldResolution; by: string; note: string; displayBy?: string | null }, now: Date = new Date()) {
  const match = orderRefMatch(ref);
  if (!match) throw new HoldError(404, "order not found");
  return withTx(db, async (tx) => {
    const [found] = await tx.select({ id: orders.id, checkoutId: orders.checkoutId }).from(orders).where(and(eq(orders.orgId, orgId), match)).limit(1);
    if (!found) throw new HoldError(404, "order not found");
    if (found.checkoutId) await lockCartOf(tx, orgId, found.checkoutId); // lock order: the cart row first, as every other writer of this cart's order does
    const [order] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, found.id))).for("update");
    if (order.holdResolution !== null) throw new HoldError(409, `the hold on order #${order.number} was already ended (${order.holdResolution})`);
    if (order.holdReason === null) throw new HoldError(409, `order #${order.number} is not held`);
    const ctx = { orgId, eventId: `hold:${randomUUIDv7()}`, now };
    if (input.resolution === "refunded") {
      await requireMoneyBack(tx, orgId, order);
      await cancelOrder(tx, ctx, order, { voidMoney: false });
    }
    const resolutionNote = input.displayBy ? `${input.note} (by: ${input.displayBy})` : input.note;
    const [after] = await tx.update(orders).set({
      holdReason: input.resolution === "released" ? null : order.holdReason,
      holdResolution: input.resolution, holdResolvedBy: input.by, holdResolutionNote: resolutionNote, holdResolvedAt: now,
      updatedAt: now, version: sql`${orders.version} + 1`,
    }).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id))).returning();
    logger.info("order.hold_resolved", { orgId, orderId: order.id, number: order.number, resolution: input.resolution, by: input.by });
    if (input.resolution === "released") {
      await settleVoidedCardsOnRelease(tx, after); // the cards the hold voided: restored, or disabled for good when the order had a refund meanwhile
      await issueCardsForOrder(tx, after);
      await issueDigitalGrants(tx, after);
      await processPaidOrder(tx, after);
      const [released] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
      return released;
    }
    return after;
  });
}

/** Cancelling an order that was paid is only final once the money is back. Reads the order's own money records, which the caller has locked. */
async function requireMoneyBack(tx: Tx, orgId: string, order: typeof orders.$inferSelect): Promise<void> {
  if (order.financialStatus === "authorized") throw new HoldError(409, "Void the authorization before closing this order");
  const [processing] = order.financialStatus === "pending"
    ? await tx.select({ id: paymentTransactions.id }).from(paymentTransactions)
      .where(and(eq(paymentTransactions.orgId, orgId), eq(paymentTransactions.orderId, order.id), eq(paymentTransactions.kind, "sale"), eq(paymentTransactions.status, "pending"))).limit(1)
    : [];
  if (processing) throw new HoldError(409, `the payment of order #${order.number} is still processing: wait until it succeeds or fails, then refund it if it succeeded`);
  if (order.refundedMinor < order.capturedMinor) {
    throw new HoldError(409, `order #${order.number} is not refunded in full: ${order.currency} ${order.refundedMinor} of ${order.capturedMinor} (minor units) is refunded. Refund it in Stripe, wait for the refund to succeed, then end the hold`);
  }
}
