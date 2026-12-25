// Shared by the three erasure-checkout*.test.ts files, split so each part runs in its own test process.
import { eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { beginCheckout, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { sha256 } from "./crypto.ts";
import { shops } from "../db/schema.ts";
import { API_VERSION } from "../http/api-version.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";

export const TOKEN = "storefront-token-b15";
export const buyer = (email: string) => ({ email, phone: "+14165550777", deliveryAddressPreferences: [{ deliveryAddress: { firstName: "Zqr", lastName: "Zqrlast", address1: "1 Zqr Street", city: "Toronto", province: "ON", zip: "M5V 2T6", country: "CA" } }] });
export const withEnv = async (vars: Record<string, string>, run: () => Promise<void>) => {
  const was = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { await run(); } finally { for (const [k, v] of Object.entries(was)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
};
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The storefront's own route, on the world's database. */
export async function storefront(w: OrderWorld, token = TOKEN) {
  await w.t.db.update(shops).set({ storefrontTokenSha256: sha256(token) }).where(eq(shops.orgId, w.shop.orgId));
  const app = await createApp(w.t.db, w.checkout, { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: w.email, customer: w.c.deps });
  const post = async (query: string, variables: Record<string, unknown>) => {
    const res = await app.request(`/api/${API_VERSION}/graphql.json`, { method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": token }, body: JSON.stringify({ query, variables }) });
    return { status: res.status, json: await res.json() as { data?: any; errors?: unknown[] } };
  };
  const cartCreate = async (email: string) => {
    const res = await post(`mutation($input: CartInput!) { cartCreate(input: $input) { cart { id } userErrors { code field message } } }`,
      { input: { lines: [{ merchandiseId: w.shop.B.gid, quantity: 1 }], buyerIdentity: buyer(email) } });
    return { status: res.status !== 200 || res.json.errors ? 500 : 200, userErrors: (res.json.data?.cartCreate?.userErrors ?? []) as { code: string; message: string }[], json: res.json };
  };
  return { app, post, cartCreate };
}

export const custId = async (w: OrderWorld, email: string) => (await w.t.pool.query("select id from base.cm__customers where org_id = $1 and email = $2", [w.shop.orgId, email])).rows[0]?.id as string;
export const deadlocksNow = async (w: OrderWorld) =>
  Number((await w.t.pool.query("select deadlocks from pg_stat_database where datname = current_database()")).rows[0].deadlocks);
/** Deadlocks the database has counted. Postgres flushes a backend's counters when it next goes idle, at most once a second, so every pooled connection is run once after a pause. */
export async function deadlocks(w: OrderWorld) {
  await sleep(1200);
  await Promise.all(Array.from({ length: Math.max(w.t.pool.totalCount, 1) }, () => w.t.pool.query("select pg_stat_force_next_flush(), pg_sleep(0.05)")));
  await sleep(100);
  return deadlocksNow(w);
}
/** Runs f and never throws: a thrown assertion of a helper (`w.ok`, `w.place`) is an answer that was not the expected one. */
export async function timed(f: () => Promise<{ status?: number } & Record<string, any>>) {
  try { const r = await f(); return { status: r.status ?? 200, json: r.json ?? r.userErrors }; } catch (e) { return { status: 599, json: String((e as Error)?.message ?? e).slice(0, 200) }; }
}
export const paidEvent = (w: OrderWorld, started: Awaited<ReturnType<typeof beginCheckout>>, email: string, intent: string) =>
  stripeEvent("checkout.session.completed", sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), paymentStatus: "paid", email, paymentIntent: intent }));
export const line = (w: OrderWorld) => [{ variant: w.shop.B, quantity: 1 }];
export const ordersOfSession = async (w: OrderWorld, sessionId: string) => (await w.t.pool.query("select count(*)::int n from base.cm__orders where org_id = $1 and stripe_checkout_session_id = $2", [w.shop.orgId, sessionId])).rows[0].n as number;


export const rounds = Number(process.env.ROUNDS ?? 15);
export const codeOf = (json: any) => json?.userErrors?.[0]?.code ?? json?.code;
