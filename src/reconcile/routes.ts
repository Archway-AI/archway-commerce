// Admin routes of the Payments check, under /admin/v1/orgs/:orgId:
//   GET  /payments-check       the open findings in plain words, oldest first, and when the last check finished
//   POST /payments-check/findings/:id/dismiss   close a finding by hand, with a reason: the governed action cm.reconcile.dismiss (owner only)
//   POST /payments-check/run   run the check now: the governed action cm.reconcile.run (an owner's button; the daily cron does the same through /internal/cron/reconcile-stripe)
// A finding holds a kind, an order, a Stripe object id and two figures. It holds no name, address or note, so an agent key without customer_pii reads it, except a checkout session id (it opens the buyer's receipt).
import type { Hono } from "hono";
import { and, desc, eq, inArray } from "drizzle-orm";
import { credentialOf } from "../governance/auth.ts";
import { isCheckoutSessionId, mayReadPersonalData } from "../governance/pii.ts";
import { GovernanceError, principalIdOf } from "../governance/port.ts";
import type { AdminKit } from "../admin/kit.ts";
import { pageArgs, pageOf } from "../admin/paging.ts";
import { reconcileRuns } from "../db/schema.ts";
import { amountText, describeFinding } from "./findings.ts";
import { dismissInput } from "./dismiss.ts";
import { countOpen, listOpen } from "./store.ts";

export function registerReconcileRoutes(app: Hono, kit: AdminKit): void {
  const { db, org, write, read } = kit;

  app.post(`${org}/payments-check/run`, write("cm.reconcile.run", async () => ({})));

  // Only an owner closes a finding by hand. The engine refuses anyone else (policy.ts); this refuses first, before the body is read.
  app.post(`${org}/payments-check/findings/:id/dismiss`, write("cm.reconcile.dismiss", async (_orgId, body, c) => {
    const { actor } = credentialOf(c);
    if (actor.kind !== "person" || actor.role !== "owner") throw new GovernanceError(403, "owner_only", "only an owner can dismiss a Payments check finding");
    const { reason } = dismissInput(body);
    return { findingId: kit.id(c, "id"), reason, by: { id: principalIdOf(actor), display: actor.display } };
  }));

  app.get(`${org}/payments-check`, read(async (_db, orgId, c) => {
    const { limit, after } = pageArgs(c);
    const { items, pageInfo } = pageOf(await listOpen(db, orgId, { limit, after }), limit);
    const [last] = await db.select({ status: reconcileRuns.status, ranAt: reconcileRuns.ranAt, finishedAt: reconcileRuns.finishedAt, differenceCount: reconcileRuns.differenceCount }).from(reconcileRuns)
      .where(and(eq(reconcileRuns.orgId, orgId), inArray(reconcileRuns.status, ["complete", "failed", "running"]))).orderBy(desc(reconcileRuns.ranAt)).limit(1);
    const [lastFinished] = await db.select({ finishedAt: reconcileRuns.finishedAt, ranAt: reconcileRuns.ranAt }).from(reconcileRuns)
      .where(and(eq(reconcileRuns.orgId, orgId), eq(reconcileRuns.status, "complete"))).orderBy(desc(reconcileRuns.ranAt)).limit(1);
    const amount = (minor: bigint | null, currency: string | null) => (minor === null ? null : amountText(minor, currency));
    // A checkout session id opens the buyer's receipt (pii.ts blanks it as `stripeId`), and the sentence would carry it in the open: an agent without customer_pii is told the sentence without it.
    const mayRead = mayReadPersonalData(credentialOf(c));
    const refOf = (ref: string) => (!mayRead && isCheckoutSessionId(ref) ? "" : ref);
    return {
      findings: items.map((f) => ({
        id: f.id, kind: f.kind, orderId: f.orderId, orderNumber: f.orderNumber, stripeId: f.subjectRef || null, currency: f.currency,
        commerceAmount: amount(f.commerceMinor, f.currency), stripeAmount: amount(f.stripeMinor, f.currency), commerceStatus: f.commerceStatus, stripeStatus: f.stripeStatus,
        message: describeFinding({ kind: f.kind, subjectRef: refOf(f.subjectRef), orderNumber: f.orderNumber, currency: f.currency, commerceMinor: f.commerceMinor, stripeMinor: f.stripeMinor, commerceStatus: f.commerceStatus, stripeStatus: f.stripeStatus }),
        firstSeenAt: f.firstSeenAt.toISOString(), lastSeenAt: f.lastSeenAt.toISOString(),
      })),
      pageInfo,
      openCount: await countOpen(db, orgId),
      lastCheck: {
        // The latest check that finished, and the state of the latest one of any kind (it may be running, or have failed).
        finishedAt: lastFinished ? (lastFinished.finishedAt ?? lastFinished.ranAt).toISOString() : null,
        latestStatus: last?.status ?? null,
        latestStartedAt: last ? last.ranAt.toISOString() : null,
      },
    };
  }));
}
