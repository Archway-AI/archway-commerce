import { and, eq, like, sql } from "drizzle-orm";
import { shopCronSchedule } from "../db/schema.ts";
import { withTx, type Db } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { emailDepsFromEnv, isProduction, type EmailDeps } from "../email/config.ts";
import { deliverEmailsInBackground } from "../email/deliver.ts";
import { syncCarrierTracking } from "../fulfillment/events.ts";
import { carrierPortsFromSettings, type TrackingOptions } from "../fulfillment/shop-ports.ts";
import { loadShopSettings, shopSettings, withShopSettings, type ShopSettings } from "../shop/settings.ts";
import { logger } from "./log.ts";
import { queueSchedule, runShopSchedule } from "./shop-schedule.ts";

type ScheduleOptions = TrackingOptions & {
  budgetMs?: number;
  limit?: number;
  env?: NodeJS.ProcessEnv;
};

const standaloneEmailDeps = new WeakMap<ShopSettings, { production: boolean; allowlist?: string; deps: EmailDeps }>();

function trackingEmailDeps(settings: ShopSettings, env: NodeJS.ProcessEnv): EmailDeps {
  const production = isProduction(env);
  const allowlist = production ? undefined : env.EMAIL_ALLOWED_RECIPIENTS;
  const cached = standaloneEmailDeps.get(settings);
  if (cached && cached.production === production && cached.allowlist === allowlist) return cached.deps;
  const deps = emailDepsFromEnv(env, settings);
  standaloneEmailDeps.set(settings, { production, allowlist, deps });
  return deps;
}

// The HTTP dispatcher already binds the shop and its settings. Standalone runs bind them below.
export async function syncShopTracking(db: Db, orgId: string, deadline: number, email?: EmailDeps, opts: ScheduleOptions = {}) {
  const settings = shopSettings(orgId);
  const ports = carrierPortsFromSettings(settings, opts);
  if (!Object.keys(ports).length) return { checked: 0, recorded: 0, skipped: 0, failed: 0 };
  const prefix = "tracking-sync-cursor:";
  const scope = and(eq(shopCronSchedule.orgId, orgId), like(shopCronSchedule.job, prefix + "%"));
  const [cursor] = await db.select().from(shopCronSchedule).where(scope).limit(1);
  const afterId = cursor?.job.slice(prefix.length);
  const { lastId, ...result } = await syncCarrierTracking(db, ports, orgId, { deadline, afterId, limit: opts.limit });
  if (lastId !== afterId) {
    // Serialize only the cursor swap. A concurrent run may already have moved it during carrier I/O.
    await withTx(db, async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${prefix + orgId}, 0))`);
      const [current] = await tx.select().from(shopCronSchedule).where(scope).limit(1);
      if (current?.job !== cursor?.job) return;
      await tx.delete(shopCronSchedule).where(scope);
      if (lastId) await tx.insert(shopCronSchedule).values({ orgId, job: prefix + lastId, attemptedAt: new Date() });
    }, { orgId });
  }
  if (result.recorded) {
    const deps = email ?? trackingEmailDeps(settings, opts.env ?? process.env);
    void deliverEmailsInBackground(db, deps, orgId);
  }
  return { ...result, failed: result.failed.length };
}

export async function syncScheduledTracking(db: Db, opts: ScheduleOptions = {}) {
  const batch = await runShopSchedule(queueSchedule(db, "tracking-sync"), (orgId, deadline) => withOrg(orgId, async () => {
    const settings = await loadShopSettings(db, orgId);
    if (Date.now() >= deadline) return undefined;
    return withShopSettings(orgId, settings, () => syncShopTracking(db, orgId, deadline, undefined, opts));
  }), { budgetMs: opts.budgetMs, concurrency: 2 });

  const totals = { shops: batch.attempts.length, deferred: batch.deferred, checked: 0, recorded: 0, skipped: 0, failed: 0 };
  for (const attempt of batch.attempts) {
    if ("error" in attempt) {
      logger.error("tracking.sync.shop_failed", attempt.error, { orgId: attempt.orgId });
      totals.failed++;
    } else {
      totals.checked += attempt.value.checked;
      totals.recorded += attempt.value.recorded;
      totals.skipped += attempt.value.skipped;
      totals.failed += attempt.value.failed;
    }
  }
  return totals;
}
