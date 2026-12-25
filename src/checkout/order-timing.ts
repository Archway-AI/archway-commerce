import { setTimeout as delay } from "node:timers/promises";
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { orders } from "../db/schema.ts";
import { logger } from "../ops/log.ts";

/** A ready order can become visible just before another worker stores its post-COMMIT measurement.
 * Bound the response even if a pool checkout or SELECT stalls. No transaction spans a sleep. */
export async function awaitCommitDurationMs(db: Db, orgId: string, orderId: string): Promise<number | null> {
  let timer: NodeJS.Timeout;
  const deadline = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 380); });
  try {
    for (const ms of [20, 50, 100, 160]) {
      if (await Promise.race([delay(ms, true), deadline]) === null) break;
      const rows = await Promise.race([deadline, withOrg(orgId, () => db.select({ ms: orders.commitDurationMs }).from(orders)
        .where(and(eq(orders.orgId, orgId), eq(orders.id, orderId))))]);
      if (!rows?.length) break;
      if (rows[0].ms != null) return rows[0].ms;
    }
  } catch {
    // A telemetry read failure must leave the ready response intact.
    logger.warn("checkout.order_timing_read_failed", { orgId, orderId });
  } finally {
    clearTimeout(timer!);
  }
  return null;
}

/** Called only for a new order after withTx resolves. The webhook and other workers report the same PostgreSQL real value. */
export async function recordOrderCommit(db: Db, orgId: string, orderId: string, commitMs: number): Promise<number | undefined> {
  try {
    const [saved] = await withOrg(orgId, () => db.update(orders).set({ commitDurationMs: commitMs })
      .where(and(eq(orders.orgId, orgId), eq(orders.id, orderId), isNull(orders.commitDurationMs)))
      .returning({ ms: orders.commitDurationMs }));
    if (saved?.ms != null) return saved.ms;
  } catch {
    // A telemetry failure must never trigger payment retries or release a committed checkout.
    logger.warn("checkout.order_timing_failed", { orgId, orderId });
    return commitMs;
  }
  logger.warn("checkout.order_timing_missing", { orgId, orderId });
  return undefined;
}
