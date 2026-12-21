// The daily Stripe reconcile (/internal/cron/reconcile-stripe): for each shop this process serves, with that shop's own Stripe account, runs the Payments check (src/reconcile/run.ts), which
// compares Stripe with the orders of the last two days, order by order, and keeps each difference as a finding (cm__reconcile_findings).
//
// Alerting is three layers, none of which needs a person to read a log first: every difference a run sees is logged at error level (error tracking pages on
// it), the route's body carries the count (scripts and the preview scheduler fail on a non-zero one), and /internal/ops/health reports the open findings
// of the latest finished run as `reconcileDifferences`, which a health poller alerts on. A shop whose run could not finish is `failed`, never counted as clean.
//
// A run that used up its time budget is not finished: it stays `running` with its cursor, and the next call (this route again, or an owner's "Run check now")
// carries on from there. `unfinished` counts those shops.
import type { EnvironmentTag } from "../checkout/environment.ts";
import type { StripePort } from "../checkout/stripe.ts";
import type { Db } from "../db/client.ts";
import { boundTo, withOrg } from "../db/org-scope.ts";
import { reconcileRuns, shops } from "../db/schema.ts";
import { logger } from "./log.ts";
import { RECONCILE_BUDGET_MS, runReconcile, WINDOW_HOURS } from "../reconcile/run.ts";
import { countOpen } from "../reconcile/store.ts";
import { randomUUIDv7 } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { servesShop } from "./payments-shop.ts";

/** Two days back, so a day of cron that did not run, or an order placed just before midnight, is still compared. */
export const RECONCILE_WINDOW_HOURS = WINDOW_HOURS;

/** A shop whose latest finished run is younger than this is not compared again, so the route may be called as often as a scheduler likes (the preview one runs every 30 minutes). */
export const RECONCILE_MIN_INTERVAL_HOURS = 20;

/**
 * `shops` compared (or carried on) this call, `skipped` already compared in the last RECONCILE_MIN_INTERVAL_HOURS, `unfinished` stopped at the time budget (or not
 * started because the budget was gone) and to be carried on by the next call, `noStripe` shops with no Stripe account of their own (not compared; their run row says
 * so), `differences` the open findings of those shops and of the skipped shops (an owner's dismissal counts at once).
 */
export type ReconcileJobResult = { shops: number; skipped: number; differences: number; failed: number; unfinished: number; noStripe: number };

export type ReconcileJobDeps = {
  /**
   * The Stripe port of one shop: its own account, or undefined when the shop has none. Every shop is compared with its own, never with another's. When it is not
   * given, `stripe` serves the shop `paymentsShop` (or every shop, for a process that holds one account and one shop).
   */
  stripeFor?: (orgId: string) => Promise<StripePort | undefined>;
  stripe?: StripePort;
  paymentsShop?: string;
  tag: EnvironmentTag;
};

/** What the run row of a shop with no Stripe says. */
const NO_STRIPE = "This shop has no Stripe account set up, so its payments were not compared with Stripe.";

/** The shop's latest run row, when it is the note that the shop has no Stripe: moved to now, so a shop with none adds one row, not one a call. Otherwise a new row. */
async function noteNoStripe(db: Db, orgId: string, tag: EnvironmentTag, now: Date): Promise<void> {
  const [last] = await db.select({ id: reconcileRuns.id, status: reconcileRuns.status, differences: reconcileRuns.differences }).from(reconcileRuns).where(eq(reconcileRuns.orgId, orgId)).orderBy(desc(reconcileRuns.ranAt)).limit(1);
  if (last?.status === "failed" && last.differences[0]?.kind === "skipped") {
    await db.update(reconcileRuns).set({ ranAt: now, sinceAt: now, untilAt: now, finishedAt: now }).where(and(eq(reconcileRuns.orgId, orgId), eq(reconcileRuns.id, last.id)));
    return;
  }
  await db.insert(reconcileRuns).values({ orgId, id: randomUUIDv7(), ranAt: now, sinceAt: now, untilAt: now, environment: tag.env, sessions: 0, charges: 0, orders: 0, differenceCount: 0,
    differences: [{ kind: "skipped", ref: "", detail: NO_STRIPE }], status: "failed", finishedAt: now, startedBy: "cron" });
}

/**
 * Compares each shop with its own Stripe account. One call has one deadline (`options.maxMs`) shared by all shops, and starts with the shop checked least recently
 * (a shop never checked first), so one shop with a great many orders cannot use every call's budget and leave the others unchecked.
 */
export async function runDailyReconcile(db: Db, deps: ReconcileJobDeps, now = new Date(), options: { maxMs?: number; deadline?: number; paceMs?: number; sleep?: (ms: number) => Promise<void>; clock?: () => number } = {}): Promise<ReconcileJobResult> {
  const result: ReconcileJobResult = { shops: 0, skipped: 0, differences: 0, failed: 0, unfinished: 0, noStripe: 0 };
  const stripeFor = deps.stripeFor ?? (async (orgId: string) => (servesShop(deps.paymentsShop, orgId) ? deps.stripe : undefined));
  if (!deps.stripeFor && !deps.stripe) return result;
  const clock = options.clock ?? Date.now;
  const expired = () => options.deadline !== undefined && clock() >= options.deadline;
  if (deps.paymentsShop && expired()) return { ...result, unfinished: 1 };
  const only = deps.paymentsShop;
  const rows = await boundTo(only, () => db.select({ orgId: shops.orgId }).from(shops).where(only ? eq(shops.orgId, only) : undefined));
  const lastRun = new Map((await boundTo(only, () => db.select({ orgId: reconcileRuns.orgId, at: sql<Date>`max(${reconcileRuns.ranAt})` }).from(reconcileRuns)
    .where(only ? eq(reconcileRuns.orgId, only) : undefined).groupBy(reconcileRuns.orgId))).map((r) => [r.orgId, new Date(r.at).getTime()]));
  const order = [...rows].sort((x, y) => (lastRun.get(x.orgId) ?? -Infinity) - (lastRun.get(y.orgId) ?? -Infinity) || (x.orgId < y.orgId ? -1 : 1));
  const recent = new Date(now.getTime() - RECONCILE_MIN_INTERVAL_HOURS * 3600_000);
  const deadline = options.deadline ?? clock() + (options.maxMs ?? RECONCILE_BUDGET_MS);
  for (const [index, { orgId }] of order.entries()) {
    if (expired()) {
      result.unfinished += order.length - index;
      break;
    }
    try {
      const step = await withOrg(orgId, async (): Promise<"next" | "stop"> => {
      const [running] = await db.select({ id: reconcileRuns.id }).from(reconcileRuns).where(and(eq(reconcileRuns.orgId, orgId), eq(reconcileRuns.status, "running"))).limit(1);
      const [last] = await db.select({ ranAt: reconcileRuns.ranAt }).from(reconcileRuns)
        .where(and(eq(reconcileRuns.orgId, orgId), eq(reconcileRuns.status, "complete"))).orderBy(desc(reconcileRuns.ranAt)).limit(1);
      if (!running && last && last.ranAt > recent) { result.skipped++; result.differences += await countOpen(db, orgId); return "next"; }
      const stripe = await stripeFor(orgId);
      if (expired()) {
        result.unfinished += order.length - index;
        return "stop";
      }
      if (!stripe) { result.noStripe++; await noteNoStripe(db, orgId, deps.tag, now); return "next"; }
      const remaining = deadline - clock();
      // The call's budget is gone: this shop is due and was not started. The next call starts with it, as it has been checked least recently.
      if (remaining <= 0) { result.unfinished++; result.differences += await countOpen(db, orgId); return "next"; }
      const run = await runReconcile(db, { orgId, stripe, tag: deps.tag, now, startedBy: "cron", ...options, maxMs: remaining, clock });
      if (run.status === "busy") { result.unfinished++; result.differences += run.open; return "next"; }
      result.shops++;
      result.differences += run.open;
      if (run.status === "failed") result.failed++;
      if (run.status === "running") result.unfinished++;
      return "next";
      });
      if (step === "stop") break;
    } catch (error) {
      result.failed++;
      logger.error("ops.reconcile.failed", error, { orgId });
    }
  }
  return result;
}
