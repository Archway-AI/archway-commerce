// Customer tests use two shops with separate owner keys in the same
// database, so a test can show that nothing of one shop's customers reaches the other. Not imported by production code.
import { Hono } from "hono";
import { adminRoutes } from "../admin/routes.ts";
import { TOKEN, world } from "../bundles/test-support.ts";
import { seedShop } from "../checkout/test-support.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { Mailbox } from "./test-support.ts";
import type { EmailDeps } from "../email/config.ts";

export const TOKEN_B = testKey("lane-cus-shop-b-owner");

export async function depthWorld(tag: string, opts: { withEmail?: boolean } = {}) {
  const restoreLog = setLogSink(() => {});
  const w = await world(tag);
  const shopB = await seedShop(w.t.db);
  await seedKey(w.t.db, shopB.orgId, TOKEN_B);
  const admin = new Hono();
  admin.onError((err, c) => { console.error(err); return c.json({ error: "Internal error" }, 500); });
  /** With `withEmail`, the admin app has a sender: a Mailbox that only remembers what it was given. Nothing leaves the process. */
  const mailbox = new Mailbox();
  const emailDeps: EmailDeps | undefined = opts.withEmail ? { from: "Shop <shop@archway.test>", transport: mailbox, allowedRecipients: null, publicUrl: "http://archway.test", storefrontUrl: "https://shop.test" } : undefined;
  admin.route("/", adminRoutes(w.t.db, {}, emailDeps));
  const call = async (orgId: string, token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await admin.request(`/admin/v1/orgs/${orgId}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json: any = {};
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: json, text, headers: res.headers };
  };
  /** Shop A (the world's shop) as its owner. */
  const api = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => call(w.shop.orgId, TOKEN, method, path, body, headers);
  /** Shop B as its owner. */
  const apiB = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => call(shopB.orgId, TOKEN_B, method, path, body, headers);
  let n = 0;
  const email = (p = "c") => `${p}-${++n}-${Math.random().toString(36).slice(2, 7)}@example.com`;
  /** A customer made through the real route. */
  const customer = async (input: Record<string, unknown> = {}, as: typeof api = api) => {
    const r = await as("POST", "/customers", { email: email(), ...input });
    if (r.status !== 201) throw new Error(`customer: ${r.status} ${r.text}`);
    return r.body as { id: string; legacyId: number; version: number };
  };
  const rows = async <T = any>(sql: string, params: unknown[] = []) => (await w.t.pool.query(sql, params)).rows as T[];
  const outboxTopics = async (orgId: string, topic: string) => rows<{ payload: any }>("select payload from base.cm__outbox where org_id = $1 and topic = $2 order by created_at, id", [orgId, topic]);
  let orderSeq = 0;
  /** A paid order of shop A written straight into the table (the checkout path needs Stripe), placed by `customerId` (null for a guest). */
  const order = async (customerId: string | null, email = "buyer@example.com") => {
    const k = ++orderSeq;
    const [r] = await rows<{ id: string }>(`insert into base.cm__orders (org_id, id, legacy_id, number, customer_id, email, currency, subtotal_minor, total_minor, stripe_amount_total_minor, financial_status, stripe_checkout_session_id, placed_at)
      values ($1, gen_random_uuid(), $2, $3, $4, $5, 'USD', 1000, 1000, 1000, 'paid', $6, now()) returning id`,
      [w.shop.orgId, 9_000_000 + Math.floor(Math.random() * 1_000_000) * 10 + k, 90_000 + Math.floor(Math.random() * 9_000) * 10 + k, customerId, email, `cs_cus_${Date.now()}_${k}_${Math.random().toString(36).slice(2, 8)}`]);
    return r.id;
  };
  const drop = async () => { await w.t.drop(); restoreLog(); };
  return { w, shopB, mailbox, emailDeps, api, apiB, call, customer, order, email, rows, outboxTopics, drop, orgA: w.shop.orgId, orgB: shopB.orgId };
}
export type DepthWorld = Awaited<ReturnType<typeof depthWorld>>;
