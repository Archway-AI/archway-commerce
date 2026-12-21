// A real engine for the contract tests: the commerce app on its own Postgres database (commerce_q_*, made from the migrations), served over HTTP,
// with the people and the agent key the governance tests use. The MCP server under test reaches it only through the admin API, as it would in production.
import { randomUUID } from "node:crypto";
import { serve } from "@hono/node-server";
import { and, eq } from "drizzle-orm";
import type { Hono } from "hono";
import { adminDepsFromEnv } from "../../../src/admin/routes.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../../../src/checkout/test-support.ts";
import type { Shop } from "../../../src/checkout/test-support.ts";
import { orders, govPolicy } from "../../../src/db/schema.ts";
import { emailDepsFromEnv } from "../../../src/email/config.ts";
import { createKey } from "../../../src/governance/keys.ts";
import { standaloneGovernance } from "../../../src/governance/standalone.ts";
import { createApp } from "../../../src/server.ts";
import { outboxDepsFromEnv } from "../../../src/webhooks/outbox.ts";
import type { Config } from "./config.ts";

const TOKEN = "mcp-contract-test-admin-token";

export async function engineWorld(port = 0) {
  const t = await testDatabase("mcp");
  const shop = await seedShop(t.db, { stockA: 3 });
  const stripe = new FakeStripe();
  const app = await createApp(t.db, fakeDeps(stripe), { admin: adminDepsFromEnv({ ARCHWAY_ADMIN_TOKEN: TOKEN, ARCHWAY_ADMIN_TOKEN_ORG: shop.orgId }), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}), governance: standaloneGovernance(t.db) });
  const listener = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" });
  await new Promise<void>((r) => listener.once("listening", () => r()));
  const apiUrl = `http://127.0.0.1:${(listener.address() as { port: number }).port}`;
  const owner = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Olive Owner" });
  const staff = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Sam Staff" });
  const agent = await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Shop agent", onBehalfOf: staff.id });
  const config = (key = agent.key): Config => ({ apiUrl, orgId: shop.orgId, agentKey: key, timeoutMs: 10_000 });

  /** A person's call to the admin API, the way a staff member's own client would make it. */
  const asPerson = async (who: "owner" | "staff", method: string, path: string, body?: unknown) => {
    const key = who === "owner" ? owner.key : staff.key;
    const res = await fetch(`${apiUrl}/admin/v1/orgs/${shop.orgId}${path}`, { method, headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as any };
  };
  const asToken = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${apiUrl}/admin/v1/orgs/${shop.orgId}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as any };
  };
  /** A product with one variant priced 10.00, made by the owner (a seed script signs in as an owner: the shared token, bound to this shop,
   * only reads unless ARCHWAY_ADMIN_TOKEN_WRITES is set, and then as staff). */
  async function product() {
    const p = await asPerson("owner", "POST", "/products", { title: "Mug", handle: `mug-${randomUUID().slice(0, 8)}` });
    const v = await asPerson("owner", "POST", `/products/${p.json.id}/variants`, { priceMinor: 1000, sku: "M-1" });
    return { productId: p.json.id as string, productVersion: p.json.version as number, variantId: v.json.id as string, variantVersion: v.json.version as number };
  }
  let seq = 0;
  /** A paid order made the way production makes it. */
  async function paidOrder(placedAt?: Date) {
    const i = ++seq;
    const c = await beginCheckout(app as unknown as Hono, shop as Shop, stripe, [{ variant: shop.B, quantity: 1 }], [], `mcp-buyer${i}@example.com`);
    const pi = `pi_test_mcp_${i}`;
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: pi }));
    if (placedAt) event.created = Math.floor(placedAt.getTime() / 1000);
    await deliver(app as unknown as Hono, shop.orgId, event);
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripePaymentIntentId, pi)));
    return order;
  }
  const setRules = (rules: object) => t.db.insert(govPolicy).values({ orgId: shop.orgId, rules }).onConflictDoUpdate({ target: govPolicy.orgId, set: { rules } });
  return {
    t, shop, app, apiUrl, config, agent, owner, staff, asPerson, asToken, product, paidOrder, setRules, stripe,
    async close() { await new Promise((r) => listener.close(r)); await t.drop(); },
  };
}
export type EngineWorld = Awaited<ReturnType<typeof engineWorld>>;
