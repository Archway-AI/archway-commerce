// Shared setup for the order and fulfilment tests: the real app (checkout, Stripe webhook, admin API with governance that holds a fake Stripe and
// a stub fulfilment provider, customer accounts), a mailbox, and a helper that puts a paid order in the database the way production does.
// Not imported by production code.
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { adminRoutes } from "../admin/routes.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { checkoutRoutes } from "../checkout/routes.ts";
import { customerRoutes } from "../customer/routes.ts";
import { ADMIN_TOKEN, Mailbox, SECRET } from "../customer/test-support.ts";
import type { CustomerTestApp } from "../customer/test-support.ts";
import { readFileSync } from "node:fs";
import pg from "pg";
import { runMigrationFile } from "../db/migration-sql.ts";
import { orders } from "../db/schema.ts";
import type { Db } from "../db/client.ts";
import type { EmailDeps } from "../email/config.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import "../events/shopify/orders.ts";
import { renderPayload } from "../events/shopify/render.ts";
import { settleWebhookDeliveries } from "../events/webhooks.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import { StubCarrierTracking } from "../fulfillment/carrier-stub.ts";
import { StubFulfillmentProvider } from "../fulfillment/stub.ts";
import type { ManagedShippingOptions } from "../fulfillment/managed-shipping.ts";
import type { RateOptions } from "../fulfillment/shop-ports.ts";
import { adminGraphqlRoutes } from "../admin-graphql/routes.ts";
import { runtimeFor } from "../governance/runtime.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import type { Governance } from "../governance/port.ts";
import { onServerError, requestLogging } from "../ops/http.ts";
import { setLogSink } from "../ops/log.ts";
import { settleBackgroundDeliveries } from "../webhooks/outbox.ts";
import { webhookRoutes } from "../webhooks/stripe.ts";
import { seedKey, testKey } from "../governance/test-support.ts";

export { ADMIN_TOKEN };
export type Json = Record<string, any>;

export async function orderWorld(tag: string, opts: { shared?: Awaited<ReturnType<typeof testDatabase>>; stockA?: number; /** The one shop this deployment serves payments for (docs/multi-shop.md); another shop is refused. Omitted: no restriction. */ paymentsShop?: (shop: { orgId: string }) => string; /** Lets the shop make webhook subscriptions (src/events/webhooks.ts). */ events?: EventsConfig; /** The deployment's list of countries Stripe may ship to when no zone lists any (CHECKOUT_SHIPPING_COUNTRIES). */ shippingCountries?: string[]; /** The shop's label provider's local base URLs (src/fulfillment/shop-ports.ts). */ rateOptions?: RateOptions; managedShipping?: ManagedShippingOptions; /** The DNS lookups and environment of self-serve domains (src/shop/domains-admin.ts). */ domains?: import("../shop/domains-admin.ts").DomainsOptions } = {}) {
  const restoreLog = setLogSink(() => {});
  const t = opts.shared ?? await testDatabase(tag);
  const shop = await seedShop(t.db, { stockA: opts.stockA ?? 5, stockB: 1000 });
  const defaultToken = opts.shared ? testKey(`order-world-${shop.orgId}`) : ADMIN_TOKEN;
  await seedKey(t.db, shop.orgId, defaultToken);
  const stripe = new FakeStripe();
  const stub = new StubFulfillmentProvider();
  /** The carrier adapter for UPS numbers: scripted by the tests (src/fulfillment/events.test.ts). */
  const ups = new StubCarrierTracking("ups");
  const mailbox = new Mailbox();
  const email: EmailDeps = { from: "Test Shop <shop@archway.test>", transport: mailbox, allowedRecipients: null, publicUrl: "http://archway.test", statusLinkSecret: SECRET };
  const checkout = fakeDeps(stripe, { shippingCountries: opts.shippingCountries });
  const clock = { now: Date.UTC(2026, 11, 6, 12) };
  const deps = { secret: SECRET, problem: undefined, email, publicUrl: "http://archway.test", storefrontUrl: "http://store.test", now: () => new Date(clock.now) };
  const runtime = runtimeFor(t.db, standaloneGovernance(t.db), { email, stripe, checkout, fulfillment: { stub }, carriers: { ups }, paymentsShop: opts.paymentsShop?.(shop), events: opts.events, rateOptions: opts.rateOptions });
  const app = new Hono();
  app.use("*", requestLogging());
  app.onError(onServerError);
  app.route("/", checkoutRoutes(t.db, checkout));
  app.route("/", webhookRoutes(t.db, checkout, email));
  app.route("/", adminRoutes(t.db, { runtime, checkout, events: opts.events, rateOptions: opts.rateOptions, managedShipping: opts.managedShipping, domains: opts.domains }, email));
  app.route("/", adminGraphqlRoutes(t.db, { runtime })); // Admin GraphQL, so a test can reach an action the way an app does
  app.route("/", customerRoutes(t.db, deps));
  const c = { app, clock, mailbox, deps } as unknown as CustomerTestApp;

  let seq = 0;
  /** Puts one order in the database the way production does: a cart, a checkout, Stripe's `completed` event. */
  async function place(lines: { variant: { id: string; gid: string; title: string }; quantity: number }[], o: { email?: string; paid?: boolean; codes?: string[]; /** Stripe Tax's tax of the session (the shop must be on stripe_tax): the order is charged it, as production does. */ tax?: number; shippingTax?: number } = {}) {
    const i = ++seq;
    const email = o.email ?? `buyer${i}@example.com`;
    const started = await beginCheckout(app, shop, stripe, lines, o.codes ?? [], email);
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor) + (started.checkout.taxesIncluded ? 0 : o.tax ?? 0),
      ...(o.tax ? { tax: { amount: o.tax }, shipping: { amount: Number(started.checkout.shippingMinor ?? 0n), tax: o.shippingTax } } : {}),
      paymentStatus: o.paid === false ? "unpaid" : "paid", email, paymentIntent: `pi_test_ord_${tag}_${i}`,
    }));
    assert.equal((await deliver(app, shop.orgId, event)).status, 200);
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));
    return order;
  }

  /** An admin API call as the owner (the shared token). */
  async function admin(method: string, path: string, body?: unknown, token: string | null = defaultToken): Promise<{ status: number; json: Json }> {
    const res = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
      method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as Json };
  }
  /** A write that must succeed. */
  async function ok(method: string, path: string, body: unknown, status = 200): Promise<Json> {
    const res = await admin(method, path, body);
    assert.equal(res.status, status, JSON.stringify(res.json));
    return res.json;
  }
  const level = async (variantId: string) => (await t.pool.query("select on_hand, committed, reserved from base.cm__inventory_levels where org_id = $1 and variant_id = $2", [shop.orgId, variantId])).rows[0] as { on_hand: number; committed: number; reserved: number };
  const events = async (topic: string) => (await t.pool.query("select payload from base.cm__outbox where org_id = $1 and topic = $2 order by created_at, id", [shop.orgId, topic])).rows.map((r) => r.payload as Json);
  /** Each outbox row of a topic with the body a webhook subscriber would get for it now (src/events/shopify/render.ts). */
  const rendered = async (topic: string) => Promise.all((await t.pool.query("select payload, created_at from base.cm__outbox where org_id = $1 and topic = $2 order by created_at, id", [shop.orgId, topic])).rows
    .map(async (r) => ({ row: r.payload as Json, body: await renderPayload({ db: t.db as Db, orgId: shop.orgId, topic, shopDomain: "test.myshopify.com", metafieldNamespaces: [], at: r.created_at }, r.payload) as Json })));
  /** The money and stock invariants (scripts/check-invariants.sql) must hold after any of these tests. */
  const violations = async () => (await t.pool.query((await import("node:fs")).readFileSync(new URL("../../scripts/check-invariants.sql", import.meta.url), "utf8"))).rows;
  const done = async () => {
    try {
      await settleBackgroundDeliveries();
      await settleBackgroundEmails();
      await settleWebhookDeliveries();
      if (!opts.shared) await t.drop();
    } finally {
      restoreLog();
    }
  };
  /** The admin routes over this database under another governance port (Base, for one), beside the standalone app. */
  const adminWith = (gov: Governance) => {
    const other = new Hono();
    other.onError(onServerError);
    other.route("/", adminRoutes(t.db, { runtime: runtimeFor(t.db, gov, { email, stripe, checkout, fulfillment: { stub } }) }, email));
    return other;
  };
  return { t, shop, stripe, stub, ups, mailbox, email, c, app, place, admin, ok, level, events, rendered, violations, done, checkout, runtime, adminWith, db: t.db as Db };
}
/**
 * Every `id` and `*_id` key of a delivered body is a number (or null): Shopify's ids are integers, never Archway's UUIDs. Shopify's own string keys
 * with that suffix are left out: admin_graphql_api_id (a gid) and a transaction's payment_id (the provider's id).
 */
export function assertNumericIds(value: unknown, path = "refund"): void {
  if (Array.isArray(value)) return value.forEach((v, i) => assertNumericIds(v, `${path}[${i}]`));
  if (value === null || typeof value !== "object") return;
  for (const [key, v] of Object.entries(value)) {
    if ((key === "id" || key.endsWith("_id")) && key !== "admin_graphql_api_id" && key !== "payment_id" && v !== null) assert.equal(typeof v, "number", `${path}.${key} is ${JSON.stringify(v)}`);
    assertNumericIds(v, `${path}.${key}`);
  }
}

export type OrderWorld = Awaited<ReturnType<typeof orderWorld>>;
export type { Shop };

/**
 * Runs db/0732 again on the test database, as an upgrade runs it on rows written before it: it numbers, once, every money-timeline row that has no
 * write_seq (docs/migrations.md "0732"). A test that writes such rows by hand (an edit or refund from before db/0517, an old Base request, an
 * unnumbered payment) calls it, so the rows are read as an upgraded database reads them.
 */
export async function upgradeMoneyTimeline(url: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await runMigrationFile(client, readFileSync(new URL("../../db/0732_money_timeline_seq.sql", import.meta.url), "utf8"));
  } finally {
    await client.end();
  }
}

/** Numbers the money-timeline rows an old writer stored after db/0732 ran, as an operator does (scripts/number-money-timeline.ts). */
export async function numberMoneyTimeline(url: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("CALL base.cm__money_timeline_number()");
  } finally {
    await client.end();
  }
}
