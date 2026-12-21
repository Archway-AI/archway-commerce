// An order's attention flag (`attention_reason`) is a list of segments joined by "; ". Each writer owns its segment and finds it by its prefix, so it can replace or remove
// its own and leave the others alone: one dispute's segment by `Dispute <id> `, one fulfilment order's refused automatic fulfilment by `Automatic fulfilment did not run (fulfilment order <n>): `.
// A segment never holds "; ". A flag is shown to staff and read by reconciliation for as long as it stays, so a segment goes the moment it stops being true.
import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { orders } from "../db/schema.ts";
import type { OrderRow } from "./common.ts";

/** `current` with the segments that start with `prefix` replaced by `next` in place (added at the end when there was none, removed when null), the others kept in order. */
export function withSegment(current: string | null, prefix: string, next: string | null): string | null {
  const parts = current ? current.split("; ") : [];
  const at = parts.findIndex((s) => s.startsWith(prefix));
  const kept = parts.filter((s) => !s.startsWith(prefix));
  if (next) kept.splice(at < 0 ? kept.length : at, 0, next);
  return kept.length ? kept.join("; ") : null;
}

/** Reads the flag as it is now (the caller holds the order's lock), applies `edit`, and writes it with a version bump only if it changed. Returns the order as it is now. */
export async function editFlag(tx: Tx, order: Pick<OrderRow, "orgId" | "id">, edit: (current: string | null) => string | null, now: Date): Promise<OrderRow> {
  const [fresh] = await tx.select().from(orders).where(and(eq(orders.orgId, order.orgId), eq(orders.id, order.id)));
  const next = edit(fresh.attentionReason);
  if (next === fresh.attentionReason) return fresh;
  const [after] = await tx.update(orders).set({ attentionReason: next, updatedAt: now, version: sql`${orders.version} + 1` }).where(and(eq(orders.orgId, order.orgId), eq(orders.id, order.id))).returning();
  return after;
}

/** The segments of automatic fulfilment that did not run. */
export const AUTO_FULFIL = "Automatic fulfilment did not run";
/** The one segment of a fulfilment order: it goes when that fulfilment order is shipped or cancelled. */
export const autoFulfilPrefix = (fo: { legacyId: bigint }) => `${AUTO_FULFIL} (fulfilment order ${fo.legacyId}): `;
/** The segment for a shop with nowhere to ship from (no fulfilment order to name). */
export const NO_LOCATION = `${AUTO_FULFIL}: `;
/** What the shopper's order page may act on: the flag without the segments of automatic fulfilment. Why a fulfilment order did not ship is for staff; it does not make the shopper's order "under review". */
export const shopperFlag = (flag: string | null) => withSegment(flag, AUTO_FULFIL, null);
/** A reason as a segment's text: the separator of the segments cannot appear in it. */
export const segmentText = (prefix: string, reason: string) => `${prefix}${reason.replaceAll("; ", ", ")}`;
