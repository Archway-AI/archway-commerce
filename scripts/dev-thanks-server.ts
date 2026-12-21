// A LOCAL server to look at the thank-you page and the step after "Pay now" in a real browser. Not for deployment.
// Run:  DATABASE_URL=postgres://postgres:dev@127.0.0.1:54418/commerce_thanks PORT=4702 node scripts/dev-thanks-server.ts   on a database made by scripts/db-reset.sh
// and seeded by scripts/seed-mockshop.ts. Stripe is the in-repo fake; mail is captured, never sent. Refuses to run on Vercel or in production.
//   POST /__dev/order    {email?, name?, lines?}  a paid order through the real cart, checkout and webhook code (card charge included) -> {sessionId, thanksUrl}
//   POST /__dev/checkout {}                       an open checkout -> {sessionId, checkoutUrl, token, key}
//   POST /__dev/pay      ?session_id=             Stripe side: marks the session complete and paid (what a card confirm does)
//   POST /__dev/webhook  ?session_id=             delivers checkout.session.completed and charge.succeeded (what makes the order)
import { randomUUID } from "node:crypto";
import { serve } from "@hono/node-server";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { Hono } from "hono";
import { gid } from "../src/format.ts";
import { FakeStripe, WEBHOOK_SECRET, beginCheckout, chargeObject, deliver, fakeDeps, sessionObject, stripeEvent } from "../src/checkout/test-support.ts";
import type { Shop } from "../src/checkout/test-support.ts";
import { createDb } from "../src/db/client.ts";
import { checkouts, variants } from "../src/db/schema.ts";
import { createApp, opsDepsFromEnv } from "../src/server.ts";
import type { EmailTransport } from "../src/email/transport.ts";
import { keepInStock } from "./lib/dev-stock.ts";

const env = process.env;
if (!env.DATABASE_URL) throw new Error("Set DATABASE_URL");
if (env.ARCHWAY_ENV === "production" || env.VERCEL) throw new Error("refuses to run in production or on Vercel");
if (!["127.0.0.1", "localhost"].includes(new URL(env.DATABASE_URL).hostname)) throw new Error("needs a database on this machine");
const port = Number(env.PORT ?? 4702);
const publicUrl = `http://127.0.0.1:${port}`;
const ORG_ID = "00000000-0000-4000-8000-000000000001";

const { db } = createDb(env.DATABASE_URL);
const ops = opsDepsFromEnv(env, db);
const capture: EmailTransport = { name: "capture", async send() {} };
ops.email = { ...ops.email, transport: capture, from: "Mock Shop <orders@mockshop.test>", allowedRecipients: null, problem: undefined };
const stripe = new FakeStripe();
const app = await createApp(db, fakeDeps(stripe, { publicUrl, storefrontUrl: "http://127.0.0.1:3000", tag: { env: "local", host: `127.0.0.1:${port}` } }), ops);
const shop = { orgId: ORG_ID, ctx: { orgId: ORG_ID, db, country: "US", language: null } } as unknown as Shop;

const picks = async (count: number) => {
  const rows = await db.select().from(variants).where(and(eq(variants.orgId, ORG_ID), isNotNull(variants.legacyId))).orderBy(asc(variants.legacyId)).limit(count);
  // Through the inventory ledger (scripts/lib/dev-stock.ts): setting on_hand directly broke check-invariants (on_hand_equals_ledger).
  for (const v of rows) await keepInStock(db, ORG_ID, v.id, 1000, "dev-thanks-server keeps its test shop in stock");
  return rows.map((v, i) => ({ variant: { gid: gid("ProductVariant", v.legacyId) }, quantity: i === 0 ? 1 : 2 }));
};
let n = 0;
// stripeEvent counts from 1 in every process, and the database keeps events across restarts: a repeated id is a duplicate and makes no order.
const eventId = () => `evt_dev_${randomUUID()}`;
const paid = (c: Awaited<ReturnType<typeof beginCheckout>>, email: string, name: string, pi: string) => {
  const event = stripeEvent("checkout.session.completed", sessionObject({
    checkoutId: c.checkout.id, orgId: ORG_ID, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), email, paymentIntent: pi, currency: c.checkout.currency.toLowerCase(),
  }), eventId());
  const details = (event.data.object as any).collected_information.shipping_details;
  details.name = name;
  (event.data.object as any).customer_details.name = name;
  return event;
};
const cardCharge = (pi: string, currency: string) => stripeEvent("charge.succeeded", { ...chargeObject({ paymentIntent: pi, amountRefunded: 0, orgId: ORG_ID, currency }), payment_method_details: { type: "card", card: { brand: "visa", last4: "4242" } } }, eventId());

const dev = new Hono();
dev.post("/__dev/order", async (c) => {
  const body = await c.req.json().catch(() => ({})) as { email?: string; name?: string; lines?: number };
  const started = await beginCheckout(app, shop, stripe, await picks(body.lines ?? 2), [], body.email ?? "ada@example.com");
  const pi = `pi_dev_${++n}_${Date.now()}`;
  stripe.complete(started.sessionId);
  await deliver(app, ORG_ID, paid(started, body.email ?? "ada@example.com", body.name ?? "Ada Lovelace", pi), WEBHOOK_SECRET);
  await deliver(app, ORG_ID, cardCharge(pi, started.checkout.currency.toLowerCase()), WEBHOOK_SECRET);
  return c.json({ sessionId: started.sessionId, thanksUrl: `${publicUrl}/orders/thanks?session_id=${started.sessionId}` });
});
dev.post("/__dev/checkout", async (c) => {
  const started = await beginCheckout(app, shop, stripe, await picks(2), [], "ada@example.com");
  const [row] = await db.select({ id: checkouts.id }).from(checkouts).where(eq(checkouts.stripeSessionId, started.sessionId));
  return c.json({ sessionId: started.sessionId, checkoutId: row.id, checkoutUrl: `${publicUrl}/checkout/${started.cart.token}?key=${started.cart.key}` });
});
dev.post("/__dev/pay", (c) => { stripe.complete(c.req.query("session_id")!); return c.json({ ok: true }); });
dev.post("/__dev/webhook", async (c) => {
  const sessionId = c.req.query("session_id")!;
  const [row] = await db.select().from(checkouts).where(eq(checkouts.stripeSessionId, sessionId));
  const pi = `pi_dev_${++n}_${Date.now()}`;
  const total = Number(row.totalMinor ?? 0n);
  const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: row.id, orgId: ORG_ID, sessionId, amountTotal: total, email: "ada@example.com", paymentIntent: pi, currency: row.currency.toLowerCase() }), eventId());
  await deliver(app, ORG_ID, event, WEBHOOK_SECRET);
  await deliver(app, ORG_ID, cardCharge(pi, row.currency.toLowerCase()), WEBHOOK_SECRET);
  return c.json({ ok: true });
});
const outer = new Hono();
outer.route("/", dev);
outer.route("/", app);
serve({ fetch: outer.fetch, port, hostname: "127.0.0.1" }, (info) => console.log(`thanks dev server on ${publicUrl} (local only; Stripe is fake, mail is captured)`));
