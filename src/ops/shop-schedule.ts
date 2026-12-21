import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { Db } from "../db/client.ts";

export const shopCronDeadline = Symbol("shop cron deadline");
export type ShopCronBindings = { [shopCronDeadline]?: number };
const SHOP_CRON_BUDGET_MS = 50_000;

type ShopSchedule = {
  order: () => Promise<string[]>;
  mark: (orgId: string, now: number) => Promise<unknown>;
};

type Attempt<T> = { orgId: string; value: T } | { orgId: string; error: unknown };

/**
 * Runs each shop's work in the schedule's order, up to `concurrency` shops at a time (default 1: one after another), so a shop whose work stalls
 * holds one slot. Each worker checks latestStart after setup and keeps the original deadline for work in flight.
 * With a response window, rotate only after an attempt (including errors). A shop returning undefined after setup keeps its place.
 * Other jobs rotate before setup as before. A slow rotation write must not consume a reserved window.
 */
export async function runShopSchedule<T>(
  schedule: ShopSchedule,
  run: (orgId: string, deadline: number, latestStart: number) => Promise<T | undefined>,
  { budgetMs = SHOP_CRON_BUDGET_MS, concurrency = 1, minRemainingMs = 1 }: { budgetMs?: number; concurrency?: number; minRemainingMs?: number } = {},
) {
  const slots = Math.max(1, Math.floor(concurrency) || 1);
  const deadline = Date.now() + budgetMs;
  const latestStart = deadline - Math.max(1, minRemainingMs);
  const reserveWindow = minRemainingMs > 1;
  const rotate = async (orgId: string, now: number) => {
    try {
      await schedule.mark(orgId, now);
    } catch {
      // The order is a fairness aid. A failed rotation write must not stop any shop.
    }
  };
  const shops = await schedule.order();
  const attempts: (Attempt<T> | undefined)[] = [];
  let next = 0;
  let outOfTime = false;
  const lane = async () => {
    while (!outOfTime && next < shops.length) {
      const index = next++;
      const orgId = shops[index]!;
      const now = Date.now();
      if (now > latestStart) break;
      if (!reserveWindow) {
        await rotate(orgId, now);
        if (outOfTime || Date.now() > latestStart) break;
      }
      try {
        const value = await run(orgId, deadline, latestStart);
        if (value === undefined) {
          outOfTime = true;
          break;
        }
        attempts[index] = { orgId, value };
      } catch (error) {
        attempts[index] = { orgId, error };
      }
      if (reserveWindow) await rotate(orgId, now);
    }
  };
  await Promise.all(Array.from({ length: Math.min(slots, shops.length) }, lane));
  const done = attempts.filter(attempt => attempt !== undefined);
  return { attempts: done, shops: shops.length, deferred: shops.length - done.length };
}

export function queueSchedule(db: Db, job: string, eligible: SQL = sql`true`): ShopSchedule {
  return {
    async order() {
      const { rows } = await db.execute<{ org_id: string }>(sql`
        select shop.org_id from base.cm__shops shop
        left join base.cm__shop_cron_schedule s on s.org_id = shop.org_id and s.job = ${job}
        where shop.disabled_at is null and ${eligible}
        order by s.attempted_at nulls first, shop.org_id
      `);
      return rows.map(row => row.org_id);
    },
    mark: (orgId) => db.execute(sql`
      insert into base.cm__shop_cron_schedule as schedule (org_id, job, attempted_at)
      values (${orgId}, ${job}, clock_timestamp())
      on conflict (org_id, job) do update
      set attempted_at = greatest(schedule.attempted_at, excluded.attempted_at)
    `),
  };
}
