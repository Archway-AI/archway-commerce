// A LOCAL development server for trying customer accounts end to end with a real storefront and browser. Not for deployment.
//
// What it adds to src/server.ts:
//   - HTTPS. Hydrogen refuses to sign in over plain http, so the server needs a certificate (E2E_TLS_KEY, E2E_TLS_CERT; a self-signed
//     one for 127.0.0.1 is fine, and the storefront process trusts it with NODE_EXTRA_CA_CERTS).
//   - A mail capture: sign-in codes are kept in memory and read back from GET /__e2e/mail?to=<address>, so a browser test can sign in.
//   - POST /__e2e/orders {email, fulfil?, refundMinor?}: places a paid order through the real cart, checkout and webhook code (with a
//     fake Stripe), so a test has an order history to look at.
// It refuses to run when ARCHWAY_ENV is production, on Vercel, or against a database that is not on this machine. The /__e2e routes
// exist only in this script. Usage: see e2e/README in the storefront worktree, or:
//   DATABASE_URL=... PORT=4691 ARCHWAY_PUBLIC_URL=https://127.0.0.1:4691 ARCHWAY_CUSTOMER_SECRET=<32+ chars> E2E_TLS_KEY=... E2E_TLS_CERT=... node scripts/dev-customer-server.ts
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { serve } from "@hono/node-server";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { Hono } from "hono";
import { gid } from "../src/format.ts";
import { environmentName } from "../src/checkout/environment.ts";
import { FakeStripe, WEBHOOK_SECRET, beginCheckout, chargeObject, deliver, fakeDeps, sessionObject, stripeEvent } from "../src/checkout/test-support.ts";
import type { Shop } from "../src/checkout/test-support.ts";
import { createDb } from "../src/db/client.ts";
import { fulfillmentLines, fulfillments, locations, orderLines, orders, variants } from "../src/db/schema.ts";
import { opsDepsFromEnv, createApp } from "../src/server.ts";
import { keepInStock } from "./lib/dev-stock.ts";
import type { EmailMessage, EmailTransport } from "../src/email/transport.ts";
import { randomUUIDv7 } from "node:crypto";

const env = process.env;
const dbUrl = env.DATABASE_URL;
if (!dbUrl) throw new Error("Set DATABASE_URL");
if (environmentName(env) === "production" || env.VERCEL) throw new Error("dev-customer-server refuses to run in production or on Vercel");
if (!["127.0.0.1", "localhost"].includes(new URL(dbUrl).hostname)) throw new Error("dev-customer-server needs a database on this machine");
const publicUrl = (env.ARCHWAY_PUBLIC_URL ?? "").replace(/\/+$/, "");
if (!publicUrl.startsWith("https://")) throw new Error("Set ARCHWAY_PUBLIC_URL to the https address of this server, e.g. https://127.0.0.1:4691");
if (!env.E2E_TLS_KEY || !env.E2E_TLS_CERT) throw new Error("Set E2E_TLS_KEY and E2E_TLS_CERT");
const ORG_ID = "00000000-0000-4000-8000-000000000001";

const mail: EmailMessage[] = [];
const capture: EmailTransport = { name: "capture", async send(message) { mail.push(message); } };

const { db } = createDb(dbUrl);
const ops = opsDepsFromEnv(env, db);
ops.email = { ...ops.email, transport: capture, from: "Archway dev <dev@archway.test>", allowedRecipients: null, problem: undefined };
ops.customer = ops.customer && { ...ops.customer, email: ops.email };
const stripe = new FakeStripe();
// Order-status links (a UCP get_order with a status_link) are signed with ARCHWAY_CUSTOMER_SECRET, as src/checkout/config.ts does for the real server.
const statusLinkSecret = (env.ARCHWAY_CUSTOMER_SECRET ?? "").length >= 32 ? env.ARCHWAY_CUSTOMER_SECRET : undefined;
const checkout = fakeDeps(stripe, { publicUrl, storefrontUrl: (env.ARCHWAY_STOREFRONT_URL ?? "https://127.0.0.1:3443").replace(/\/+$/, ""), tag: { env: "local", host: new URL(publicUrl).host }, statusLinkSecret });
const app = await createApp(db, checkout, ops);

const outer = new Hono();
outer.get("/__e2e/mail", (c) => {
  const to = (c.req.query("to") ?? "").toLowerCase();
  const message = [...mail].reverse().find((m) => m.to.toLowerCase() === to);
  const code = message && /\b(\d{6})\b/.exec(message.text)?.[1];
  return code ? c.json({ code, subject: message!.subject }) : c.json({ error: "no mail yet" }, 404);
});
outer.post("/__e2e/orders", async (c) => {
  const body = await c.req.json().catch(() => ({})) as { email?: string; fulfil?: boolean; refundMinor?: number };
  if (!body.email || !/^[^@\s]+@[^@\s]+$/.test(body.email)) return c.json({ error: "email is required" }, 400);
  const [variant] = await db.select().from(variants).where(and(eq(variants.orgId, ORG_ID), isNotNull(variants.legacyId))).orderBy(asc(variants.legacyId)).limit(1);
  // A local test shop must not run out of stock after a few runs (through the inventory ledger, scripts/lib/dev-stock.ts).
  await keepInStock(db, ORG_ID, variant.id, 1000, "dev-customer-server keeps its test shop in stock");
  const shop = { orgId: ORG_ID, ctx: { orgId: ORG_ID, db, country: "US", language: null } } as unknown as Shop;
  const started = await beginCheckout(app, shop, stripe, [{ variant: { gid: gid("ProductVariant", variant.legacyId) }, quantity: 1 }], [], body.email);
  const pi = `pi_dev_${randomUUIDv7().slice(-12)}`;
  const paid = stripeEvent("checkout.session.completed", sessionObject({
    checkoutId: started.checkout.id, orgId: ORG_ID, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email: body.email, paymentIntent: pi,
    currency: started.checkout.currency.toLowerCase(),
  }), `evt_dev_${randomUUIDv7()}`);
  const res = await deliver(app, ORG_ID, paid, WEBHOOK_SECRET);
  if (res.status !== 200) return c.json({ error: `webhook answered ${res.status}` }, 500);
  const [order] = await db.select().from(orders).where(and(eq(orders.orgId, ORG_ID), eq(orders.stripeCheckoutSessionId, started.sessionId)));
  if (!order) return c.json({ error: "the webhook did not create an order" }, 500);
  if (body.fulfil) {
    const [line] = await db.select().from(orderLines).where(and(eq(orderLines.orgId, ORG_ID), eq(orderLines.orderId, order.id))).limit(1);
    const [location] = await db.select().from(locations).where(eq(locations.orgId, ORG_ID)).limit(1);
    const id = randomUUIDv7();
    await db.insert(fulfillments).values({ orgId: ORG_ID, id, orderId: order.id, locationId: location.id, stockVariantIds: [], status: "success", trackingCompany: "Canada Post", trackingNumber: "CP-E2E-123", trackingUrl: "https://tracking.example.com/CP-E2E-123" });
    await db.insert(fulfillmentLines).values({ orgId: ORG_ID, fulfillmentId: id, orderId: order.id, orderLineId: line.id, quantity: line.quantity });
    await db.update(orders).set({ fulfillmentStatus: "fulfilled" }).where(and(eq(orders.orgId, ORG_ID), eq(orders.id, order.id)));
  }
  if (body.refundMinor) {
    const refund = stripeEvent("charge.refunded", chargeObject({ paymentIntent: pi, amountRefunded: body.refundMinor, orgId: ORG_ID, currency: started.checkout.currency.toLowerCase(), refunds: [{ id: `re_dev_${randomUUIDv7().slice(-8)}`, amount: body.refundMinor, created: 1_800_000_200 }] }), `evt_dev_${randomUUIDv7()}`);
    await deliver(app, ORG_ID, refund, WEBHOOK_SECRET);
  }
  return c.json({ number: order.number, legacyId: order.legacyId.toString() });
});
outer.route("/", app);

const port = Number(env.PORT ?? 4691);
serve({ fetch: outer.fetch, port, hostname: "127.0.0.1", createServer, serverOptions: { key: readFileSync(env.E2E_TLS_KEY), cert: readFileSync(env.E2E_TLS_CERT) } }, (info) =>
  console.log(`dev customer server on https://127.0.0.1:${info.port} (local only; mail is captured, Stripe is fake)`));
