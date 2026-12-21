import { and, eq, sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import type { StripeEvent } from "../checkout/stripe.ts";
import { withTx, type Db } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { stripeConnectAccount } from "../db/preorg.ts";
import { paymentAccounts as accounts, providerEvents } from "../db/schema.ts";
import { readBoundedBytes } from "../http/body.ts";
import { MAX_WEBHOOK_BODY_BYTES } from "../http/query-budget.ts";
import { setOrgId } from "../ops/log.ts";
import { queueEvent } from "../orders/common.ts";
import { invalidatePaymentRoutes, stripeConnection } from "../payments/events.ts";
import type { Route } from "../payments/port.ts";
import { connectEnabled } from "../payments/stripe-connect-config.ts";
import { stripeVerifier } from "./payments.ts";

type Account = NonNullable<Awaited<ReturnType<typeof stripeConnectAccount>>>;
type Ingest = (c: Context, event: StripeEvent, route: Route, retired: boolean) => Promise<Response>;

const ignored = { received: true, receipt: "ignored" };

async function lifecycle(db: Db, account: Account, event: StripeEvent) {
  const { orgId, accountId, merchantAccountId } = account;
  const condition = and(eq(accounts.orgId, orgId), eq(accounts.id, accountId), eq(accounts.authMode, "connect_standard"),
    eq(accounts.live, event.livemode), eq(accounts.merchantRef, event.account!));
  const receipt = await withTx(db, async tx => {
    const [row] = await tx.select().from(accounts).where(condition).for("update");
    if (!row || row.retiredAt) return "ignored";
    const disconnect = event.type === "account.application.deauthorized";
    const object = event.data.object as { id?: string; charges_enabled?: boolean; payouts_enabled?: boolean; details_submitted?: boolean };
    if (!disconnect && (object.id !== event.account || typeof object.charges_enabled !== "boolean" ||
        typeof object.payouts_enabled !== "boolean" || typeof object.details_submitted !== "boolean")) return "ignored";
    const occurred = new Date(event.created * 1000);
    if (row.capabilitiesSyncedAt && event.created < Math.floor(row.capabilitiesSyncedAt.getTime() / 1000) && (!disconnect || row.lastDisconnectedAt)) return "ignored";
    const inserted = await tx.insert(providerEvents).values({
      orgId, provider: "stripe", eventId: event.id, type: event.type,
      providerAccountId: accountId, merchantAccountId, envelopeVersion: 1, processedAt: sql`now()`,
      payload: { id: event.id, type: event.type, created: event.created, account: event.account, livemode: event.livemode },
    }).onConflictDoNothing().returning({ id: providerEvents.eventId });
    if (!inserted.length) return "duplicate";
    const alert = { accountId, merchantRef: event.account, live: event.livemode };
    if (disconnect) {
      await tx.update(accounts).set({ accepting: false, retiredAt: sql`now()`, lastDisconnectedAt: sql`now()`, updatedAt: sql`now()` }).where(condition);
      await queueEvent(tx, orgId, "payments/account_disconnected", alert);
    } else {
      await tx.update(accounts).set({
        chargesEnabled: object.charges_enabled, payoutsEnabled: object.payouts_enabled, detailsSubmitted: object.details_submitted,
        capabilitiesSyncedAt: occurred, accepting: row.accepting && object.charges_enabled, updatedAt: sql`now()`,
      }).where(condition);
      if (row.accepting && !object.charges_enabled) await queueEvent(tx, orgId, "payments/account_suspended", alert);
    }
    return "processed";
  });
  if (receipt === "processed") invalidatePaymentRoutes(orgId);
  return receipt;
}

export function registerConnectWebhooks(app: Hono, db: Db, env: NodeJS.ProcessEnv, ingest: Ingest) {
  const receive = (live?: boolean) => async (c: Context) => {
    const secret = live === undefined ? env.STRIPE_CONNECT_WEBHOOK_SECRET :
      live ? env.STRIPE_CONNECT_LIVE_WEBHOOK_SECRET : env.STRIPE_CONNECT_TEST_WEBHOOK_SECRET;
    if (!secret?.trim() || (live !== undefined && env.STRIPE_CONNECT_TEST_WEBHOOK_SECRET === env.STRIPE_CONNECT_LIVE_WEBHOOK_SECRET))
      return c.json({ error: "Connect endpoint unavailable" }, 503);
    if (!c.req.header("stripe-signature")) return c.json({ error: "invalid signature" }, 400);
    const body = await readBoundedBytes(c.req.raw, MAX_WEBHOOK_BODY_BYTES);
    if (body === null) return c.json({ error: "the request body is too large" }, 413);
    const verified = await stripeVerifier(secret).verify(body, c.req.raw.headers);
    if (!verified.ok) return c.json({ error: "invalid Stripe event" }, 400);
    const [signed] = verified.events;
    const { account, livemode } = signed;
    if ((live !== undefined && livemode !== live) || !connectEnabled(livemode, env) ||
        typeof account !== "string" || !/^acct_[A-Za-z0-9]+$/.test(account)) return c.json(ignored);
    const objectMode = (signed.data.object as { livemode?: unknown }).livemode;
    if (objectMode !== undefined && objectMode !== livemode) return c.json({ error: "object mode mismatch" }, 400);
    try {
      const binding = await stripeConnectAccount(db, account, livemode);
      if (binding?.authMode !== "connect_standard") return c.json(ignored);
      const { orgId, accountId, merchantAccountId } = binding;
      setOrgId(orgId);
      return await withOrg(orgId, async () => {
        const route = await stripeConnection(db, orgId, livemode, { providerAccountId: accountId, merchantAccountId });
        if (route?.principal !== account || route.authMode !== "connect_standard") return c.json(ignored);
        const event = { ...signed, id: `connect:${livemode ? "live" : "test"}:${account}:${signed.id}` };
        if (event.type === "account.updated" || event.type === "account.application.deauthorized") {
          return c.json({ received: true, receipt: await lifecycle(db, binding, event) });
        }
        const response = await ingest(c, event, route, binding.retiredAt !== null);
        return response.status === 409 ? c.json({ error: "Connect event busy" }, 503) : response;
      });
    } catch {
      return c.json({ error: "Connect event unavailable" }, 503);
    }
  };
  app.post("/webhooks/stripe/connect", receive());
  app.post("/webhooks/stripe/connect/test", receive(false));
  app.post("/webhooks/stripe/connect/live", receive(true));
}
