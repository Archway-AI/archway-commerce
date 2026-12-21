import { sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { RECONCILE_BUDGET_MS } from "../reconcile/run.ts";
import type { ReconcileJobResult } from "./reconcile-job.ts";
import { logger } from "./log.ts";
import { runShopSchedule } from "./shop-schedule.ts";

/** Dispatches each shop through its existing cron route, with one deadline for the request. */
export async function runHourlyReconcile(db: Db, checkShop: (orgId: string, deadline: number) => Promise<Response>) {
  const batch = await runShopSchedule({
    async order() {
      // Every shop, least recently reconciled first: a SECURITY DEFINER function (db/0749_rls_lookups.sql) that refuses rather than see one org's runs.
      const { rows } = await db.execute<{ org_id: string }>(sql`select org_id from base.cm_reconcile_shop_order() as org_id`);
      return rows.map(row => row.org_id);
    },
    mark: (orgId, now) => db.execute(sql`
        insert into base.cm__reconcile_schedule as schedule (org_id, attempted_at)
        values (${orgId}, ${new Date(now)})
        on conflict (org_id) do update
        set attempted_at = greatest(schedule.attempted_at, excluded.attempted_at)
    `),
  }, checkShop, { budgetMs: RECONCILE_BUDGET_MS });
  const counts: ReconcileJobResult = { shops: 0, skipped: 0, differences: 0, failed: 0, unfinished: batch.deferred, noStripe: 0 };
  let unavailable = 0;
  for (const attempt of batch.attempts) {
    const { orgId } = attempt;
    try {
      if ("error" in attempt) throw attempt.error;
      const response = attempt.value;
      if (batch.shops === 1) return response;
      if (!response.ok) {
        logger.warn("ops.reconcile.shop_unavailable", { orgId, status: response.status });
        unavailable++;
        continue;
      }
      const shop = await response.json() as ReconcileJobResult;
      for (const key of Object.keys(counts) as (keyof ReconcileJobResult)[]) counts[key] += shop[key];
    } catch (error) {
      logger.error("ops.reconcile.dispatch_failed", error, { orgId });
      unavailable++;
    }
  }
  counts.failed += unavailable;
  return Response.json(counts, { status: unavailable ? 503 : 200 });
}
