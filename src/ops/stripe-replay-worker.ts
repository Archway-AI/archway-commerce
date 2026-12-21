import { reconcileConnectPaymentMethodDomains } from "../payments/connect-domains.ts";
import { sweepLandedCost } from "../landed-cost/worker.ts";
import { drainProviderEvents } from "./provider-replay-worker.ts";
import { drainFraudWork } from "./fraud-replay-worker.ts";
import type { CheckoutDeps } from "../checkout/config.ts";
import type { Db } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { paymentsFor } from "../shop/payments.ts";
import { loadShopSettings, withShopSettings } from "../shop/settings.ts";
import { logger } from "./log.ts";
import { queueSchedule, runShopSchedule } from "./shop-schedule.ts";

const empty = () => ({ processed: 0, duplicate: 0, failed: 0, skipped: 0, deadLettered: 0 });
type Counts = ReturnType<typeof empty> & { busy?: boolean };

/** Preserve the original scheduler entry point and lease namespace during rollout. */
export const drainStripeEvents = drainProviderEvents;

export async function replayShop(db: Db, orgId: string, payments: Pick<CheckoutDeps, "stripe" | "registry" | "scheduledRegistry">, deadline: number, signal?: AbortSignal, env: NodeJS.ProcessEnv = process.env) {
  try {
    const { stripe, registry, scheduledRegistry } = payments;
    return await drainStripeEvents(db, { stripe, registry, scheduledRegistry, paymentsShop: orgId }, orgId, deadline, undefined, signal);
  } finally {
    if (!signal?.aborted && Date.now() < deadline) {
      try {
        const fraud = await drainFraudWork(db, orgId, signal ? { stopped: () => signal.aborted } : {}, deadline);
        if (fraud.processed || fraud.failed || fraud.submitted || fraud.operations) logger.info("fraud.worker", { orgId, ...fraud });
      } catch (error) {
        logger.warn("fraud.worker_failed", { orgId, error });
      }
    }
    if (!signal?.aborted && Date.now() < deadline) {
      try {
        await sweepLandedCost(db, orgId, deadline);
      } catch (error) {
        logger.warn("landed_cost.worker_failed", { orgId, error });
      }
    }
    if (!signal?.aborted && Date.now() < deadline && env.ARCHWAY_STRIPE_CONNECT_ENABLED === "1") {
      try {
        await reconcileConnectPaymentMethodDomains(db, orgId, { deadline, env, queuedOnly: true });
      } catch {
        logger.warn("stripe.domain_reconciliation_failed", { orgId });
      }
    }
  }
}

// Standalone has no request scope. Resolve each enabled shop's own account just as the HTTP dispatcher does.
export async function replayScheduledShops(db: Db, budgetMs = 8000, signal?: AbortSignal) {
  const batch = await runShopSchedule(queueSchedule(db, "stripe-replay-standalone"), (orgId, deadline) => withOrg(orgId, async () => {
    if (signal?.aborted) return undefined;
    const settings = await loadShopSettings(db, orgId);
    return withShopSettings(orgId, settings, () => replayShop(db, orgId, paymentsFor(orgId), deadline, signal));
  }), { budgetMs });
  const totals: Counts = empty();
  for (const attempt of batch.attempts) {
    if ("error" in attempt) {
      logger.error("stripe.replay.shop_failed", attempt.error, { orgId: attempt.orgId });
      totals.failed++;
      continue;
    }
    for (const key of ["processed", "duplicate", "skipped", "deadLettered", "failed"] as const) totals[key] += attempt.value[key];
    if (attempt.value.busy) totals.busy = true;
  }
  return totals;
}

export function startStripeReplayWorker(run: (signal: AbortSignal) => Promise<unknown>, env: NodeJS.ProcessEnv = process.env) {
  const interval = Number(env.ARCHWAY_STRIPE_REPLAY_INTERVAL_MS?.trim() || 15_000);
  if (!Number.isInteger(interval) || interval < 0 || interval > 2_147_483_647) throw new Error("Invalid ARCHWAY_STRIPE_REPLAY_INTERVAL_MS");
  const shutdown = new AbortController();
  let active: Promise<unknown> | undefined;
  const timer = interval ? setInterval(() => {
    active ??= Promise.resolve().then(() => run(shutdown.signal)).catch(error => logger.error("stripe.replay.tick_failed", error))
      .finally(() => { active = undefined; });
  }, interval).unref() : undefined;
  function beginStop() {
    clearInterval(timer);
    shutdown.abort();
  }
  return { beginStop, async stop() { beginStop(); await active; } };
}
