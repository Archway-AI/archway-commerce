// What the Payments check keeps: one finding row per difference (db/0600_reconcile_findings.sql), and the review flag on the order.
//
// A finding is opened by the first run that sees a difference. Each later run that still sees it moves `last_seen_at` forward and takes over the figures.
// A finding is resolved by a later run that examined its order (or, for a Stripe record no order owns, its Stripe object) and found the two sides equal.
// Nothing is deleted: a resolved row is history, and a difference that comes back is a new row.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, count, eq, gt, inArray, isNull, ne } from "drizzle-orm";
import type { Db, Queryable } from "../db/client.ts";
import { orders, reconcileFindings } from "../db/schema.ts";
import { identityOf } from "./findings.ts";
import type { FindingFigures } from "./findings.ts";

/** What the Payments check writes on an order's review flag (orders.attention_reason is a list of segments joined by "; "). */
export const FLAG_PREFIX = "Payments check: ";

export type Seen = { orderId: string | null; figures: FindingFigures };

/** Records each difference as seen by `runId` at `now`: a new finding, or the open one it already is. Returns how many were new. */
export async function recordFindings(db: Db, orgId: string, runId: string, now: Date, seen: Seen[]): Promise<{ opened: number; seen: number }> {
  const byIdentity = new Map<string, Seen>();
  for (const s of seen) byIdentity.set(identityOf(s.figures.kind, s.orderId, s.figures.subjectRef), s);
  let opened = 0;
  for (const [identity, s] of byIdentity) {
    const f = s.figures;
    const row = {
      orgId, id: randomUUIDv7(), identity, kind: f.kind, orderId: s.orderId, subjectRef: f.subjectRef, paymentIntent: f.paymentIntent ?? null,
      commerceMinor: f.commerceMinor ?? null, stripeMinor: f.stripeMinor ?? null, commerceStatus: f.commerceStatus ?? null, stripeStatus: f.stripeStatus ?? null,
      currency: f.currency ?? null, firstSeenAt: now, lastSeenAt: now, firstRunId: runId, lastRunId: runId,
    };
    const [done] = await db.insert(reconcileFindings).values(row).onConflictDoUpdate({
      target: [reconcileFindings.orgId, reconcileFindings.identity], targetWhere: isNull(reconcileFindings.resolvedAt),
      // The figures are the latest ones; when and by which run it was first seen stay.
      set: { commerceMinor: row.commerceMinor, stripeMinor: row.stripeMinor, commerceStatus: row.commerceStatus, stripeStatus: row.stripeStatus, currency: row.currency, lastSeenAt: now, lastRunId: runId },
    }).returning({ id: reconcileFindings.id, firstRunId: reconcileFindings.firstRunId, firstSeenAt: reconcileFindings.firstSeenAt });
    if (done && done.id === row.id) opened++;
  }
  return { opened, seen: byIdentity.size };
}

/**
 * Resolves the open findings the run examined and did not see again. `orderIds` are the orders the run read from Stripe in full; `subjectRefs` are the
 * Stripe objects it listed that no order owns. Findings of anything else are left open: the run said nothing about them.
 */
export async function resolveUnseen(db: Db, orgId: string, runId: string, now: Date, scope: { orderIds?: string[]; subjectRefs?: string[] }): Promise<{ resolved: number; orderIds: string[] }> {
  const unseen = and(eq(reconcileFindings.orgId, orgId), isNull(reconcileFindings.resolvedAt), ne(reconcileFindings.lastRunId, runId));
  const done: { orderId: string | null }[] = [];
  if (scope.orderIds?.length) done.push(...await db.update(reconcileFindings).set({ resolvedAt: now })
    .where(and(unseen, inArray(reconcileFindings.orderId, scope.orderIds))).returning({ orderId: reconcileFindings.orderId }));
  if (scope.subjectRefs?.length) done.push(...await db.update(reconcileFindings).set({ resolvedAt: now })
    .where(and(unseen, isNull(reconcileFindings.orderId), inArray(reconcileFindings.subjectRef, scope.subjectRefs))).returning({ orderId: reconcileFindings.orderId }));
  return { resolved: done.length, orderIds: [...new Set(done.flatMap((d) => (d.orderId ? [d.orderId] : [])))] };
}

/** `current` with the Payments check's segment replaced by `next` (removed when null). */
export function withFlag(current: string | null, next: string | null): string | null {
  const kept = (current ? current.split("; ") : []).filter((s) => !s.startsWith(FLAG_PREFIX));
  if (next) kept.push(next);
  return kept.length ? kept.join("; ") : null;
}

/** The segment for an order with `open` open findings. */
export const flagText = (open: number): string => `${FLAG_PREFIX}${open} ${open === 1 ? "difference" : "differences"} with Stripe, see Payments check`;

/**
 * Brings the review flag of each order in line with its open findings: set while it has any, removed when the last one resolves. An order is written only when
 * its flag changes, so a run that finds nothing new does not touch it.
 *
 * `attention_reason` is shared: the Stripe webhooks, the dispute and risk code and order edits each add their own segment under the order's row lock. So the
 * flag is read and written under that same lock, one order per transaction (LESSONS 26), and a segment another writer added a moment ago is kept. The flag is
 * not a change to the order the admin edits, so it leaves `version` and `updated_at` alone: an edit already open is not refused because of it.
 */
export async function syncFlags(db: Queryable, orgId: string, orderIds: string[]): Promise<number> {
  if (!orderIds.length) return 0;
  const open = await db.select({ orderId: reconcileFindings.orderId, n: count() }).from(reconcileFindings)
    .where(and(eq(reconcileFindings.orgId, orgId), isNull(reconcileFindings.resolvedAt), inArray(reconcileFindings.orderId, orderIds))).groupBy(reconcileFindings.orderId);
  const openBy = new Map(open.map((o) => [o.orderId, o.n]));
  let changed = 0;
  for (const id of orderIds) {
    const wrote = await db.transaction(async (tx) => {
      const [row] = await tx.select({ attentionReason: orders.attentionReason }).from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, id))).for("update");
      if (!row) return false;
      const n = openBy.get(id) ?? 0;
      const next = withFlag(row.attentionReason, n ? flagText(n) : null);
      if (next === row.attentionReason) return false;
      await tx.update(orders).set({ attentionReason: next }).where(and(eq(orders.orgId, orgId), eq(orders.id, id)));
      return true;
    });
    if (wrote) changed++;
  }
  return changed;
}

/** True when `attentionReason` holds a segment that is not the Payments check's own: what the shopper's status page may say "we are reviewing" for. */
export const hasOtherReason = (attentionReason: string | null): boolean => (attentionReason ? attentionReason.split("; ").some((s) => !s.startsWith(FLAG_PREFIX)) : false);

export async function countOpen(db: Db, orgId: string): Promise<number> {
  const [row] = await db.select({ n: count() }).from(reconcileFindings).where(and(eq(reconcileFindings.orgId, orgId), isNull(reconcileFindings.resolvedAt)));
  return row?.n ?? 0;
}

export type FindingRow = typeof reconcileFindings.$inferSelect;

/** Open findings in id order (oldest first: the one that has waited longest comes first), `limit + 1` of them after the id `after`, each with its order number. */
export async function listOpen(db: Db, orgId: string, page: { limit: number; after?: string }): Promise<(FindingRow & { orderNumber: number | null })[]> {
  const rows = await db.select({ f: reconcileFindings, orderNumber: orders.number }).from(reconcileFindings)
    .leftJoin(orders, and(eq(orders.orgId, reconcileFindings.orgId), eq(orders.id, reconcileFindings.orderId)))
    .where(and(eq(reconcileFindings.orgId, orgId), isNull(reconcileFindings.resolvedAt), page.after ? gt(reconcileFindings.id, page.after) : undefined))
    .orderBy(asc(reconcileFindings.id)).limit(page.limit + 1);
  return rows.map((r) => ({ ...r.f, orderNumber: r.orderNumber }));
}
