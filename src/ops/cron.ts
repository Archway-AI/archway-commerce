// Routes for the scheduler. Each one needs `Authorization: Bearer $CRON_SECRET`. Vercel Cron sends it with GET; POST serves other schedulers (scripts/docker-cron.ts).
import { sweepAuthorizations } from "../orders/authorization-expiry.ts";
import { sweepPostPurchaseOffers } from "../checkout/post-purchase.ts";
import { syncGatewayBatches } from "../payments/gateway-finance.ts";
import { sweepLandedCost } from "../landed-cost/worker.ts";
import { pollBraintreeTransactions, isBraintreeGateway } from "../payments/braintree-poller.ts";
import { runDueMitCycles } from "../subscriptions/mit-scheduler.ts";
import { runDuePaymentSchedules } from "../orders/deferred-balance.ts";
import { settlementTax } from "../tax/operations.ts";
import { Hono } from "hono";
import type { CheckoutDeps } from "../checkout/config.ts";
import { reconcileAgentPayments } from "../checkout/agent-payments.ts";
import { sweepExpiredCheckouts } from "../checkout/sweep.ts";
import { sweepStripeTax } from "../checkout/tax-sale.ts";
import { recoverHistoricalLineTaxes } from "../tax/historical-line-tax.ts";
import { sweepEditTax } from "../orders/edit-tax.ts";
import type { Db } from "../db/client.ts";
import { hasBearer } from "../http/bearer.ts";
import { announceScheduledPublishing } from "./publish-job.ts";
import { runDailyReconcile } from "./reconcile-job.ts";
import { paymentsFromSettings } from "../shop/payments.ts";
import { loadShopSettings } from "../shop/settings.ts";
import { UserError } from "../admin/input.ts";
import { replayScheduledShops, replayShop } from "./stripe-replay-worker.ts";
import { shopCronDeadline } from "./shop-schedule.ts";
import type { ShopCronBindings } from "./shop-schedule.ts";
import type { EmailDeps } from "../email/config.ts";
import { syncScheduledTracking, syncShopTracking } from "./tracking-sync-worker.ts";
import { runDueBackups } from "./backups.ts";
import type { BackupDeps } from "./backups.ts";

export const TRACKING_CRON_PATH = "/internal/cron/sync-tracking";
export const REPLAY_CRON_PATH = "/internal/cron/replay-stripe-events";
export const RECONCILE_CRON_PATH = "/internal/cron/reconcile-stripe";
export const BACKUPS_CRON_PATH = "/internal/cron/store-backups";

export function cronRoutes(db: Db, deps: CheckoutDeps, secret: string | undefined = process.env.CRON_SECRET, email?: EmailDeps, env?: NodeJS.ProcessEnv, backups?: () => BackupDeps) {
  const app = new Hono<{ Bindings: ShopCronBindings }>();

  app.use("/internal/cron/*", async (c, next) => {
    if (!secret) return c.json({ error: "CRON_SECRET is not set" }, 503);
    if (!hasBearer(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
    c.header("Cache-Control", "no-store");
    await next();
  });

  app.on(["GET", "POST"], TRACKING_CRON_PATH, async (c) => {
    const deadline = c.env?.[shopCronDeadline] ?? Date.now() + 50_000;
    return c.json(deps.paymentsShop
      ? await syncShopTracking(db, deps.paymentsShop, deadline, email)
      : await syncScheduledTracking(db, { budgetMs: Math.max(0, deadline - Date.now()) }));
  });

  app.on(["GET", "POST"], REPLAY_CRON_PATH, async (c) => {
    const deadline = c.env?.[shopCronDeadline] ?? Date.now() + 50_000;
    if (!deps.paymentsShop) return c.json(await replayScheduledShops(db, Math.max(0, deadline - Date.now())));
    return c.json(await replayShop(db, deps.paymentsShop, deps, deadline, undefined, env));
  });

  // Releases the holds of checkouts whose Stripe session ended without a webhook, and ends the sessions of checkouts a payment marked for
  // closure (see src/checkout/sweep.ts). `paid` lists sessions that are paid but have no order yet; `unresolved` counts checkouts whose
  // Stripe state could not be established this run (their holds stay); `closed` counts marked checkouts whose session is now over.
  app.on(["GET", "POST"], "/internal/cron/sweep-checkouts", async (c) => {
    const deadline = c.env?.[shopCronDeadline];
    const hasBudget = () => deadline === undefined || Date.now() < deadline;
    // Agent payments first: a charge whose answer was lost gets its order (or its stock back) before the due pass looks at its checkout.
    const agentPayments = hasBudget()
      ? await reconcileAgentPayments(db, deps)
      : { settled: 0, released: 0, waiting: 0, purged: 0 };
    const budgetMs = deadline === undefined ? undefined : Math.max(0, Math.min(8_000, deadline - Date.now()));
    const { released, closed, paid, unresolved } = await sweepExpiredCheckouts(db, { stripe: deps.stripe, paymentsShop: deps.paymentsShop, budgetMs });
    const failures: unknown[] = [];
    const recordFailure = (error: unknown) => { failures.push(error); };
    if (deps.paymentsShop && hasBudget()) await sweepAuthorizations(db, deps.paymentsShop, { checkout: deps, stripe: deps.stripe, deadline }).catch(recordFailure);
    if (deps.paymentsShop && hasBudget()) await sweepLandedCost(db, deps.paymentsShop, deadline).catch(recordFailure);
    // One-click post-purchase accepts whose request died between the reserve and the settle: closed from what Stripe holds for them.
    if (deps.paymentsShop && hasBudget()) await sweepPostPurchaseOffers(db, deps.paymentsShop, deps).catch(recordFailure);
    // Pre-order balances that are due: charged off session with the card the checkout saved, or left with a payment link (src/orders/deferred-balance.ts).
    if (deps.paymentsShop && deps.stripe && hasBudget()) {
      await runDuePaymentSchedules(db, { stripe: deps.stripe, pay: deps }, deps.paymentsShop, new Date(), 50, deadline).catch(recordFailure);
    }
    if (deps.paymentsShop && deps.registry && hasBudget()) {
      const until = deadline ?? Date.now() + 50_000;
      const gateways = await deps.scheduledRegistry?.(db, deps.paymentsShop) ?? deps.registry(deps.paymentsShop);
      for (const gateway of gateways.values()) {
        if (Date.now() >= until) break;
        if (isBraintreeGateway(gateway)) await pollBraintreeTransactions(db, gateway, deps.paymentsShop, new Date(), until).catch(recordFailure);
      }
      if (Date.now() < until && [...gateways.values()].some(g => g.capabilities.supportsVaultMit)) {
        await runDueMitCycles(db, deps.paymentsShop, gateways, new Date(), deps.tax, until).catch(recordFailure);
      }
      for (const gateway of gateways.values()) {
        if (Date.now() >= until) break;
        if (gateway.route.orgId !== deps.paymentsShop) throw new Error("Finance shop mismatch");
        await syncGatewayBatches(db, gateway).catch(recordFailure);
      }
    }
    if (failures.length) throw new AggregateError(failures, "Checkout sweep failed");
    return c.json({ released, closed, paid, unresolved: unresolved.length, agentPayments });
  });

  // Recover standalone tax sales and credits on their original providers.
  app.on(["GET", "POST"], "/internal/cron/sweep-tax", async (c) => {
    const tax = settlementTax(deps.stripe, deps.tax);
    if (!tax && !deps.taxFor) return c.json({ sales: 0, refunds: 0, edits: 0, failed: 0 });
    const edits = deps.stripe ? await sweepEditTax(db, deps.stripe, deps.paymentsShop) : { recorded: 0, failed: 0 };
    const taxes = await sweepStripeTax(db, tax, deps.paymentsShop, id =>
      id === "stripe_tax" && deps.stripe ? deps.stripe : deps.taxFor?.(id));
    const lines = deps.stripe ? await recoverHistoricalLineTaxes(db, deps.stripe, deps.paymentsShop) : { recovered: 0, review: 0, failed: 0 };
    return c.json({ ...taxes, edits: edits.recorded, ...(lines.recovered || lines.review ? { recoveredLines: lines.recovered, linesForReview: lines.review } : {}), failed: taxes.failed + edits.failed + lines.failed });
  });

  // The daily Stripe reconcile (src/ops/reconcile-job.ts). `differences` is what Stripe and the order tables disagree on, `failed` the shops it could not compare;
  // either above 0 is an alert (the preview scheduler fails on it, the health route reports it, and each difference is logged at error level).
  // Each shop is compared with its own Stripe account (the settings it keeps, as its checkout reads them). The one account this process was started with serves
  // only the shop it is for (`paymentsShop`); a shop with none is skipped and its run row says so. Other errors are the shop's failure, counted and logged by the job.
  const stripeFor = async (orgId: string) => {
    if (orgId === deps.paymentsShop) return deps.stripe;
    try { return paymentsFromSettings(await loadShopSettings(db, orgId)).stripe; } catch (error) {
      if (error instanceof UserError && error.status === 404) return undefined; // a shop that is switched off
      throw error;
    }
  };
  app.on(["GET", "POST"], RECONCILE_CRON_PATH, async (c) => c.json(await runDailyReconcile(
    db, { stripeFor, paymentsShop: deps.paymentsShop, tag: deps.tag }, undefined, { deadline: c.env?.[shopCronDeadline] },
  )));

  // Tells the storefront that an item with a publish time has gone live, so it revalidates its caches (src/ops/publish-job.ts). `failed` above 0 is an alert.
  app.on(["GET", "POST"], "/internal/cron/publish-scheduled", async (c) => c.json(await announceScheduledPublishing(db, new Date(), deps.paymentsShop, c.env?.[shopCronDeadline])));

  // Scheduled store backups (db/0897, src/ops/backups.ts): each shop whose schedule is on and due gets one snapshot, and expired snapshots are pruned.
  // Called hourly; the schedule row is the claim, so a second or overlapping call in the same window makes nothing. `failed` above 0 is an alert;
  // `deferred` counts the shops this call ran out of time for, which the next call starts with. 503 when this deployment has no backup storage wired in.
  app.on(["GET", "POST"], BACKUPS_CRON_PATH, async (c) => {
    if (!backups) return c.json({ error: "store backups are not configured on this deployment" }, 503);
    const deadline = c.env?.[shopCronDeadline] ?? Date.now() + 50_000;
    return c.json(await runDueBackups(db, backups(), { onlyOrgId: deps.paymentsShop, deadline }));
  });

  return app;
}
