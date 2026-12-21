// Local E2E engine for the fulfilment screens. The real Commerce engine on Postgres with FakeStripe, seeded with the orders the
// fulfilment, local delivery and packing slip screens need. Database: commerce_ful_e2e only. Port: ENGINE_PORT (4783).
import { writeFileSync } from "node:fs";
import { serve } from "@hono/node-server";
import { eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../../../src/admin/routes.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent } from "../../../src/checkout/test-support.ts";
import { createDb } from "../../../src/db/client.ts";
import * as cm from "../../../src/db/schema.ts";
import { emailDepsFromEnv } from "../../../src/email/config.ts";
import { createKey } from "../../../src/governance/keys.ts";
import { createApp } from "../../../src/server.ts";
import { outboxDepsFromEnv } from "../../../src/webhooks/outbox.ts";
import { RULE, checkE2eDatabaseUrl } from "./e2e-database-guard.mjs";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://postgres:dev@127.0.0.1:54418/commerce_ful_e2e";
if (!/\/commerce_ful(_[a-z0-9]+)*$/.test(DATABASE_URL) && !checkE2eDatabaseUrl(DATABASE_URL).ok) throw new Error(`this script only runs on a commerce_ful database or ${RULE}`);
const PORT = Number(process.env.ENGINE_PORT ?? 4783);
const FIXTURE_FILE = process.env.E2E_FIXTURE_FILE ?? "/tmp/commerce-ful-e2e-fixture.json";
const ADMIN_TOKEN = "e2e-ful-local-admin-token-only";

const { db, pool } = createDb(DATABASE_URL);
const stripe = new FakeStripe();
const app = await createApp(db, fakeDeps(stripe), {
  admin: adminDepsFromEnv({ ARCHWAY_ADMIN_TOKEN: ADMIN_TOKEN }),
  outbox: outboxDepsFromEnv({}),
  email: emailDepsFromEnv({}),
});

const shop = await seedShop(db, { stockA: 40, flatShippingMinor: 500n });
await db.update(cm.shops).set({
  name: "Archway Goods", currency: "USD", contactEmail: "help@archway.example",
  brandLogoUrl: "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='160' height='40'><rect width='160' height='40' fill='%23202223'/><text x='80' y='26' fill='white' font-family='sans-serif' font-size='16' text-anchor='middle'>Archway Goods</text></svg>",
}).where(eq(cm.shops.orgId, shop.orgId));
await db.update(cm.variants).set({ currency: "USD", sku: "TEE-S-BLK" }).where(eq(cm.variants.id, shop.A.id));
await db.update(cm.variants).set({ currency: "USD", sku: "TEE-L-BLK" }).where(eq(cm.variants.id, shop.B.id));
await db.update(cm.products).set({ title: "Heavyweight Cotton Tee", handle: "heavyweight-cotton-tee", vendor: "Archway Studio" }).where(eq(cm.products.orgId, shop.orgId));

const owner = await createKey(db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Olive Owner" });
const q = (text, params = []) => pool.query(text, params);
const { rows: [main] } = await q("select id from base.cm__locations where org_id = $1 and is_default", [shop.orgId]);
await q(`update base.cm__locations set name = 'Main warehouse', address = '{"address1":"2 Dock Rd","city":"Toronto","provinceCode":"ON","zip":"M5V 2T6","countryCode":"CA"}' where org_id = $1 and id = $2`, [shop.orgId, main.id]);
const downtown = crypto.randomUUID();
await q(`insert into base.cm__locations (org_id, id, name, is_default, fulfillment_priority, address) values ($1, $2, 'Downtown store', false, 100, '{"address1":"9 King St W","city":"Toronto","provinceCode":"ON","zip":"M5H 1A1","countryCode":"CA"}')`, [shop.orgId, downtown]);
for (const v of [shop.A, shop.B]) {
  await q("insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand) values ($1, $2, $3, 30)", [shop.orgId, v.id, downtown]);
  await q("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, reason) values ($1, gen_random_uuid(), $2, $3, 30, 'seed')", [shop.orgId, v.id, downtown]);
}

let n = 0;
async function place(lines, email) {
  const started = await beginCheckout(app, shop, stripe, lines, [], email);
  const event = stripeEvent("checkout.session.completed", sessionObject({
    checkoutId: started.checkout.id, orgId: shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email, paymentIntent: `pi_e2e_ful_${++n}`, currency: "usd",
  }));
  const res = await deliver(app, shop.orgId, event);
  if (res.status !== 200) throw new Error(`webhook ${res.status}`);
  const [order] = await db.select().from(cm.orders).where(eq(cm.orders.stripeCheckoutSessionId, started.sessionId));
  return order;
}
async function admin(method, path, body) {
  const res = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, { method, headers: { authorization: `Bearer ${owner.key}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const fosOf = async (order) => (await admin("GET", `/orders/${order.number}/fulfillment-orders`)).body.fulfillmentOrders;

const o1 = await place([{ variant: shop.B, quantity: 3 }, { variant: shop.A, quantity: 2 }], "maya.buyer@example.com"); // open: partial fulfil, tracking
const o2 = await place([{ variant: shop.B, quantity: 1 }], "leo.holder@example.com"); // hold and release
const o3 = await place([{ variant: shop.B, quantity: 2 }, { variant: shop.A, quantity: 1 }], "nia.split@example.com"); // moved in part: two locations
const o4 = await place([{ variant: shop.B, quantity: 1 }], "omar.shipped@example.com"); // fulfilled, tracked, with events
const o5 = await place([{ variant: shop.A, quantity: 1 }], "pia.local@example.com"); // local delivery

const [fo3] = await fosOf(o3);
const moved = await admin("POST", `/fulfillment-orders/${fo3.id}/move`, { newLocationId: downtown, fulfillmentOrderLineItems: [{ id: fo3.lineItems[0].orderLineId, quantity: 1 }], force: true });
if (moved.status !== 200) throw new Error(`move ${moved.status} ${JSON.stringify(moved.body)}`);
const made = await admin("POST", `/orders/${o4.number}/fulfillments`, { trackingInfo: { number: "1Z999AA10123456784" }, notifyCustomer: false });
if (made.status !== 201) throw new Error(`fulfil ${made.status} ${JSON.stringify(made.body)}`);
for (const status of ["CONFIRMED", "IN_TRANSIT"]) await admin("POST", `/fulfillments/${made.body.fulfillment.id}/events`, { status });

await admin("PUT", `/locations/${main.id}/local-delivery`, { enabled: true, instructions: "Ring the bell twice. Leave with the front desk.", latitude: 43.6426, longitude: -79.3871 });
await admin("POST", `/locations/${main.id}/local-delivery/zones`, { name: "Waterfront", kind: "postcodes", country: "CA", postcodes: ["M5V*", "M5J*", "M5A*"], priceMinor: 500, minOrderMinor: 2000 });
await admin("POST", `/locations/${main.id}/local-delivery/zones`, { name: "Within 5 km", kind: "radius", country: "CA", radiusKm: 5, priceMinor: 800 });
await admin("PUT", `/locations/${downtown}/local-delivery`, { enabled: false });
await q("update base.cm__fulfillment_orders set delivery_method = 'LOCAL' where org_id = $1 and order_id = $2", [shop.orgId, o5.id]);
await q(`update base.cm__orders set shipping_method = '{"title":"Local delivery: Waterfront","amountMinor":"500","kind":"local_delivery"}' where org_id = $1 and id = $2`, [shop.orgId, o5.id]);

writeFileSync(FIXTURE_FILE, JSON.stringify({
  orgId: shop.orgId, ownerKey: owner.key,
  orders: { partial: o1.number, hold: o2.number, split: o3.number, shipped: o4.number, local: o5.number },
}, null, 2), { mode: 0o600 });

const server = serve({ fetch: app.fetch, port: PORT, hostname: "127.0.0.1" }, () => console.log(`E2E_ENGINE_READY port=${PORT}`));
const shutdown = async () => { server.close(); await pool.end(); process.exit(0); };
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
