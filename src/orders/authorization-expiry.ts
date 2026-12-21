import { and, eq, lte, ne, or, sql } from "drizzle-orm";
import { withTx, type Db } from "../db/client.ts";
import { orders } from "../db/schema.ts";
import { logger } from "../ops/log.ts";
import { editFlag, withSegment } from "./attention.ts";
import { expiryPrefix, reconcileAuthorization, type CaptureDeps } from "./capture.ts";
import { lockOrder } from "./common.ts";

export async function sweepAuthorizations(db: Db, orgId: string, opts: CaptureDeps & { limit?: number; deadline?: number } = {}) {
  const now = opts.now ?? new Date();
  const outstanding = sql<boolean>`exists (
    select 1 from base.cm__provider_operations p
    where p.org_id = ${orders.orgId} and p.operation_key like 'order:' || ${orders.id} || ':%'
      and p.state in ('sent','unknown') and (p.lease_until is null or p.lease_until <= ${now})
  )`;
  const due = await db.select({ order: orders, outstanding }).from(orders).where(and(
    eq(orders.orgId, orgId), eq(orders.financialStatus, "authorized"), ne(orders.captureMethod, "automatic"),
    or(outstanding, lte(orders.authorizationExpiresAt, now), and(
      lte(orders.authorizationExpiresAt, new Date(now.getTime() + 86400000)),
      sql`coalesce(${orders.attentionReason}, '') not like ${"%" + expiryPrefix + "expires within 24 hours%"}`,
    )),
  )).orderBy(sql`random()`).limit(opts.limit ?? 100);
  const result = { warned: 0, voided: 0, captured: 0, unresolved: 0 };
  for (const { order, outstanding: pending } of due) {
    if (opts.deadline && Date.now() >= opts.deadline) break;
    try {
      const remaining = (order.authorizationExpiresAt?.getTime() ?? 0) - now.getTime();
      if (remaining <= 86400000) {
        const changed = await withTx(db, async tx => {
          const current = await lockOrder(tx, orgId, order.id);
          if (current.financialStatus !== "authorized") return false;
          const overdue = current.paymentProvider === "adyen" ? "overdue, verify cancellation with Adyen" : "overdue, awaiting provider confirmation";
          const reason = expiryPrefix + (remaining <= 0 ? overdue : "expires within 24 hours");
          const after = await editFlag(tx, current, old => withSegment(old, expiryPrefix, reason), now);
          return current.attentionReason !== after.attentionReason;
        });
        if (changed) result.warned++;
      }
      if (remaining > 0 && !pending) continue;
      const after = await reconcileAuthorization(db, order, opts);
      if (after.financialStatus === "voided") result.voided++;
      else if (after.financialStatus === "paid") result.captured++;
      else result.unresolved++;
    } catch (error) {
      result.unresolved++;
      logger.error("authorization.reconcile_failed", error, { orgId, orderId: order.id });
    }
  }
  return result;
}
