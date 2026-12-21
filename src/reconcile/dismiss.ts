// An owner closes a finding by hand: cm.reconcile.dismiss (POST /payments-check/findings/:id/dismiss, {reason}).
//
// Some findings no run can resolve: a payment Stripe holds that no order will ever own, once it is older than the check's window. Without a way out they keep
// the health alert and the preview scheduler red for good. A dismissal says who closed the finding and why, and it is the finding's end like a run's: resolved_at is
// set at the same instant, so everything that counts open findings leaves it out, and the order's review flag goes. A difference seen again later is a new finding.
import { and, eq, isNull } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import type { Tx } from "../db/client.ts";
import { reconcileFindings } from "../db/schema.ts";
import { syncFlags } from "./store.ts";

export const MAX_DISMISS_REASON = 500;

/** Reads a dismissal: a reason of 1 to 500 characters and nothing else. */
export function dismissInput(body: Record<string, unknown>): { reason: string } {
  const { reason, ...rest } = body;
  const extra = Object.keys(rest)[0];
  if (extra) throw new WriteError(400, `${extra} is not a field of a dismissal: say why in reason`);
  if (typeof reason !== "string" || !reason.trim() || reason.trim().length > MAX_DISMISS_REASON) {
    throw new WriteError(400, `reason must be text of 1 to ${MAX_DISMISS_REASON} characters: say why this difference needs no more attention`);
  }
  return { reason: reason.trim() };
}

export async function dismissFinding(tx: Tx, orgId: string, id: string, by: { id: string; display: string }, reason: string, now: Date) {
  const [row] = await tx.select().from(reconcileFindings).where(and(eq(reconcileFindings.orgId, orgId), eq(reconcileFindings.id, id))).for("update");
  if (!row) throw new WriteError(404, "no such finding");
  if (row.resolvedAt !== null) throw new WriteError(409, row.dismissedAt ? "this finding was already dismissed" : "this finding was already resolved by a check");
  await tx.update(reconcileFindings).set({ resolvedAt: now, dismissedAt: now, dismissedById: by.id, dismissedByName: by.display, dismissedReason: reason })
    .where(and(eq(reconcileFindings.orgId, orgId), eq(reconcileFindings.id, id), isNull(reconcileFindings.resolvedAt)));
  if (row.orderId) await syncFlags(tx, orgId, [row.orderId]);
  return { finding: { id, kind: row.kind, orderId: row.orderId, stripeId: row.subjectRef || null, dismissedAt: now.toISOString(), dismissedBy: by.display, reason }, userErrors: [] };
}
