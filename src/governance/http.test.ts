// The governed admin API over HTTP, against a real Postgres: who may call, what waits for a person, the price rule, the approvals API, ending a
// hold, recovery and refunds, in standalone mode and in base mode (a fake Base over real HTTP).
import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import type { Hono } from "hono";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { FakeStripe, beginCheckout, chargeObject, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { customers, govPolicy, govReceipts, govRequests, orders, outbox, products, variants } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { baseGovernance } from "./base.ts";
import { buildExecutors } from "./executors.ts";
import { FakeBase } from "./fake-base.ts";
import { sanitizeOutcomeSummary, viewOf } from "./http.ts";
import { createKey, revokeKey } from "./keys.ts";
import { redactOutcome } from "./pii.ts";
import { GovernanceError } from "./port.ts";
import type { Governance, GovRequest } from "./port.ts";
import { orderBrief } from "../orders/views.ts";
import type { OrderRow } from "../orders/common.ts";
import { governed } from "./run.ts";
import type { GovRuntime } from "./run.ts";
import { governanceFromEnv } from "./runtime.ts";
import { standaloneGovernance } from "./standalone.ts";

const TOKEN = "governance-admin-token-for-tests";
type Json = Record<string, any>;
type Who = { token: string } | { key: string } | null;

describe("governed admin API", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let restoreLog: () => void;
  let logged: string[];
  before(async () => { logged = []; restoreLog = setLogSink((line) => { logged.push(line); }); t = await testDatabase("govhttp"); });
  after(async () => { restoreLog(); await t.drop(); });

  /** A shop, its people (as keys), a server in the given mode, and helpers to call it. */
  async function world(mode: "standalone" | "base") {
    const shop = await seedShop(t.db, { stockA: 3 });
    const stripe = new FakeStripe();
    const fake = mode === "base" ? await new FakeBase().start() : undefined;
    const gov: Governance = fake ? baseGovernance(t.db, { url: fake.url, key: fake.agentKey, timeoutMs: 500 }) : standaloneGovernance(t.db);
    const app = await createApp(t.db, fakeDeps(stripe), { admin: adminDepsFromEnv({ ARCHWAY_ADMIN_TOKEN: TOKEN, ARCHWAY_ADMIN_TOKEN_ORG: shop.orgId, ARCHWAY_ADMIN_TOKEN_WRITES: "1" }), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}), governance: gov });
    const owner = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Olive Owner" });
    const staff = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Sam Staff" });
    const staff2 = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Sue Staff" });
    const agent = await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Pricing bot", onBehalfOf: staff.id });
    const call = async (method: string, path: string, who: Who, body?: unknown, headers: Record<string, string> = {}, org: string = shop.orgId) => {
      const auth: Record<string, string> = who === null ? {} : "token" in who ? { authorization: `Bearer ${who.token}` } : { authorization: `Bearer ${who.key}` };
      // A string body is sent as it is, so a test can send what is not JSON.
      const res = await app.request(`/admin/v1/orgs/${org}${path}`, { method, headers: { ...auth, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
      return { status: res.status, json: (await res.json()) as Json, request: res.headers.get("x-governance-request") };
    };
    const rows = () => t.db.select().from(govRequests).where(eq(govRequests.orgId, shop.orgId)).orderBy(asc(govRequests.createdAt), asc(govRequests.id));
    const setRules = async (rules: Json) => {
      if (fake) for (const [action, rule] of Object.entries(rules)) fake.setRule(shop.orgId, action, rule as { level: 0 | 1 | 2 | 3 });
      else await t.db.insert(govPolicy).values({ orgId: shop.orgId, rules }).onConflictDoUpdate({ target: govPolicy.orgId, set: { rules } });
    };
    return { shop, stripe, fake, app, call, rows, setRules, as: { token: { token: TOKEN }, owner: { key: owner.key }, staff: { key: staff.key }, staff2: { key: staff2.key }, agent: { key: agent.key } }, ids: { owner: owner.id, staff: staff.id, staff2: staff2.id, agent: agent.id }, async close() { await fake?.stop(); } };
  }
  type World = Awaited<ReturnType<typeof world>>;

  /** A product made through the API as the shared token. With `variant`, it has one variant priced 10.00 (a product that has one cannot be deleted). */
  async function product(w: World, o: { variant?: boolean } = {}) {
    const handle = `tee-${randomUUID().slice(0, 8)}`;
    const p = await w.call("POST", "/products", w.as.token, { title: "Tee", handle });
    assert.equal(p.status, 201, JSON.stringify(p.json));
    if (o.variant === false) return { productId: p.json.id as string, productVersion: p.json.version as number, variantId: "", variantVersion: 0 };
    const v = await w.call("POST", `/products/${p.json.id}/variants`, w.as.token, { priceMinor: 1000, sku: "T-1" });
    assert.equal(v.status, 201, JSON.stringify(v.json));
    return { productId: p.json.id as string, productVersion: p.json.version as number, variantId: v.json.id as string, variantVersion: v.json.version as number };
  }

  describe("standalone mode", () => {
    let w: World;
    before(async () => { w = await world("standalone"); });
    after(async () => { await w.close(); });

    test("who is calling: a person's key, an agent's key or the shared token; anything else is 401", async () => {
      const body = { title: "Cap", handle: `cap-${randomUUID().slice(0, 8)}` };
      assert.equal((await w.call("POST", "/products", w.as.staff, { ...body, handle: `${body.handle}-a` })).status, 201);
      assert.equal((await w.call("POST", "/products", w.as.agent, { ...body, handle: `${body.handle}-b` })).status, 201);
      assert.equal((await w.call("POST", "/products", w.as.token, { ...body, handle: `${body.handle}-c` })).status, 201);
      const requesters = (await w.rows()).filter((r) => r.action === "cm.product.create").map((r) => (r.requester as Json).display);
      assert.ok(requesters.includes("Sam Staff") && requesters.includes("Pricing bot") && requesters.includes("shared admin token"));
      for (const who of [null, { key: "cmk_" + "x".repeat(43) }, { key: "cmk_short" }, { token: "wrong" }] as Who[]) {
        assert.equal((await w.call("POST", "/products", who, body)).status, 401, JSON.stringify(who));
      }
    });

    test("a key belongs to one org, can be revoked, can expire, and an agent stops with the person it acts for", async () => {
      const other = await seedShop(t.db);
      assert.equal((await w.call("GET", "/orders", w.as.staff, undefined, {}, other.orgId)).status, 401, "a key of one org on another org's path");
      assert.equal((await w.call("GET", "/orders", w.as.staff)).status, 200);

      const temp = await createKey(t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Temp" });
      assert.equal((await w.call("GET", "/orders", { key: temp.key })).status, 200);
      assert.equal(await revokeKey(t.db, w.shop.orgId, temp.id), 1);
      assert.equal((await w.call("GET", "/orders", { key: temp.key })).status, 401);

      const lapsed = await createKey(t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Lapsed", expiresAt: new Date(Date.now() + 60_000) }, new Date());
      assert.equal((await w.call("GET", "/orders", { key: lapsed.key })).status, 200);
      await t.pool.query("update base.cm__gov_keys set expires_at = now() - interval '1 second' where id = $1", [lapsed.id]);
      assert.equal((await w.call("GET", "/orders", { key: lapsed.key })).status, 401);

      const boss = await createKey(t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Boss" });
      const bot = await createKey(t.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: boss.id });
      assert.equal((await w.call("GET", "/orders", { key: bot.key })).status, 200);
      assert.equal(await revokeKey(t.db, w.shop.orgId, boss.id), 2, "the person's key and the agent's");
      assert.equal((await w.call("GET", "/orders", { key: bot.key })).status, 401);
    });

    test("a key is stored only as a hash, an agent needs a person of its own org, and the shared token still works as the owner", async () => {
      const { rows } = await t.pool.query("select key_sha256 from base.cm__gov_keys where org_id = $1", [w.shop.orgId]);
      for (const r of rows) assert.match(r.key_sha256, /^[0-9a-f]{64}$/);
      assert.equal(JSON.stringify(rows).includes("cmk_"), false);
      await assert.rejects(createKey(t.db, { orgId: w.shop.orgId, kind: "agent", display: "Orphan" }), /acts for a named person/);
      const stranger = await seedShop(t.db);
      await assert.rejects(createKey(t.db, { orgId: stranger.orgId, kind: "agent", display: "X", onBehalfOf: w.ids.staff }), /active person key of this org/);
      assert.equal((await w.call("GET", "/orders", w.as.token)).status, 200);
    });

    test("level 1: staff and agents wait for a person; the owner's own request is self-approved; nothing runs while it waits", async () => {
      const p = await product(w, { variant: false });
      const asked = await w.call("DELETE", `/products/${p.productId}?expectedVersion=${p.productVersion}`, w.as.staff);
      assert.equal(asked.status, 202, JSON.stringify(asked.json));
      assert.deepEqual([asked.json.status, asked.json.level], ["pending_approval", 1]);
      assert.equal((await t.db.select().from(products).where(eq(products.id, p.productId))).length, 1, "the product is still there");

      const own = await product(w, { variant: false });
      const direct = await w.call("DELETE", `/products/${own.productId}?expectedVersion=${own.productVersion}`, w.as.owner);
      assert.equal(direct.status, 200, JSON.stringify(direct.json));
      const [row] = (await w.rows()).filter((r) => r.id === direct.request);
      assert.deepEqual([row.approval, row.approverId], ["self_owner", w.ids.owner]);
      const [receipt] = await t.db.select().from(govReceipts).where(and(eq(govReceipts.orgId, w.shop.orgId), eq(govReceipts.requestId, direct.request!)));
      assert.equal(receipt.note, "self-approved by owner");

      const viaToken = await product(w, { variant: false });
      const held = await w.call("DELETE", `/products/${viaToken.productId}?expectedVersion=${viaToken.productVersion}`, w.as.token);
      assert.equal(held.status, 202, "the shared token writes as staff, never as the owner: a level 1 action waits for a person (H3)");
    });

    test("approvals API: list, read, who may decide, approve runs the action once, a second decision is a 409", async () => {
      const p = await product(w, { variant: false });
      const asked = await w.call("DELETE", `/products/${p.productId}?expectedVersion=${p.productVersion}`, w.as.agent);
      const id = asked.json.requestId as string;
      const list = await w.call("GET", "/approvals", w.as.staff);
      assert.ok((list.json.approvals as Json[]).some((a) => a.id === id && a.action === "cm.product.delete" && a.status === "pending" && a.requester.display === "Pricing bot"));
      const one = await w.call("GET", `/approvals/${id}`, w.as.staff2);
      assert.deepEqual([one.status, one.json.approval.params.id], [200, p.productId]);

      assert.equal((await w.call("POST", `/approvals/${id}/approve`, w.as.agent, {})).json.code, "approver_not_person");
      assert.equal((await w.call("POST", `/approvals/${id}/approve`, { key: "cmk_" + "y".repeat(43) }, {})).status, 401);
      const done = await w.call("POST", `/approvals/${id}/approve`, w.as.staff2, { note: "fine" });
      assert.equal(done.status, 200, JSON.stringify(done.json));
      assert.deepEqual([done.json.approval.status, done.json.approval.approverId, done.json.result.status], ["executed", w.ids.staff2, 200]);
      assert.equal((await t.db.select().from(products).where(eq(products.id, p.productId))).length, 0);
      const again = await w.call("POST", `/approvals/${id}/approve`, w.as.owner, {});
      assert.deepEqual([again.status, again.json.code], [409, "already_decided"]);
      assert.equal((await w.call("POST", `/approvals/${id}/reject`, w.as.owner, {})).status, 409);
    });

    test("approvals API: the requester cannot decide, a reject runs nothing, two approvals at once run it once, bad ids and filters are refused", async () => {
      const mine = await product(w, { variant: false });
      const asked = await w.call("DELETE", `/products/${mine.productId}?expectedVersion=${mine.productVersion}`, w.as.staff);
      assert.equal((await w.call("POST", `/approvals/${asked.json.requestId}/approve`, w.as.staff, {})).json.code, "self_approval");
      const rejected = await w.call("POST", `/approvals/${asked.json.requestId}/reject`, w.as.staff2, { note: "no" });
      assert.deepEqual([rejected.status, rejected.json.approval.status], [200, "rejected"]);
      assert.equal((await t.db.select().from(products).where(eq(products.id, mine.productId))).length, 1);

      const race = await product(w, { variant: false });
      const queued = await w.call("DELETE", `/products/${race.productId}?expectedVersion=${race.productVersion}`, w.as.staff);
      const both = await Promise.all([w.as.staff2, w.as.owner, w.as.token].map((who) => w.call("POST", `/approvals/${queued.json.requestId}/approve`, who, {})));
      assert.deepEqual(both.map((r) => r.status).sort(), [200, 403, 409], "one person runs it; the other person is told it is decided; the shared token never approves");
      assert.equal((await t.db.select({ id: outbox.id }).from(outbox).where(eq(outbox.orgId, w.shop.orgId))).length > 0, true);

      assert.equal((await w.call("GET", "/approvals?status=bogus", w.as.staff)).status, 400);
      assert.equal((await w.call("GET", "/approvals?status=all", w.as.staff)).status, 200);
      assert.equal((await w.call("GET", "/approvals/not-a-uuid", w.as.staff)).status, 404);
      assert.equal((await w.call("GET", `/approvals/${randomUUID()}`, w.as.staff)).status, 404);
      assert.equal((await w.call("POST", `/approvals/${queued.json.requestId}/approve`, w.as.staff2, "{not json}")).status, 400);
    });

    test("a price change over 10 percent waits for a person; up to 10 percent, and any other variant edit, run and are told to a person afterwards", async () => {
      const p = await product(w);
      const patch = (version: number, body: Json, who: Who = w.as.agent, org?: string) => w.call("PATCH", `/variants/${p.variantId}`, who, { expectedVersion: version, ...body });
      const small = await patch(p.variantVersion, { priceMinor: 1100 });
      assert.equal(small.status, 200, JSON.stringify(small.json));
      assert.equal((await w.rows()).find((r) => r.id === small.request)!.action, "cm.price.set");
      const sku = await patch(small.json.version, { sku: "T-2" });
      assert.equal((await w.rows()).find((r) => r.id === sku.request)!.action, "cm.variant.update");
      const same = await patch(sku.json.version, { priceMinor: 1100, sku: "T-3" });
      assert.equal((await w.rows()).find((r) => r.id === same.request)!.action, "cm.variant.update", "an unchanged price is not a price change");

      const big = await patch(same.json.version, { priceMinor: 1300 });
      assert.deepEqual([big.status, big.json.status, big.json.level], [202, "pending_approval", 1]);
      assert.equal(Number((await t.db.select().from(variants).where(eq(variants.id, p.variantId)))[0].priceMinor), 1100);
      const approved = await w.call("POST", `/approvals/${big.json.requestId}/approve`, w.as.staff2, {});
      assert.equal(approved.status, 200, JSON.stringify(approved.json));
      assert.equal(Number((await t.db.select().from(variants).where(eq(variants.id, p.variantId)))[0].priceMinor), 1300);
      const [row] = (await w.rows()).filter((r) => r.id === big.json.requestId);
      assert.deepEqual([row.action, (row.params as Json).fromMinor, (row.params as Json).toMinor], ["cm.price.set", 1100, 1300]);

      // The owner changing a price by a lot is self-approved, and the cut counts as much as the rise.
      const cut = await w.call("PATCH", `/variants/${p.variantId}`, w.as.owner, { expectedVersion: approved.json.result.body.version, priceMinor: 500 });
      assert.equal(cut.status, 200, JSON.stringify(cut.json));
    });

    test("a price change with a stale version is a 409 before anything is decided or stored", async () => {
      const p = await product(w);
      const bumped = await w.call("PATCH", `/variants/${p.variantId}`, w.as.token, { expectedVersion: p.variantVersion, sku: "T-9" });
      assert.equal(bumped.status, 200);
      const before = (await w.rows()).length;
      const stale = await w.call("PATCH", `/variants/${p.variantId}`, w.as.agent, { expectedVersion: p.variantVersion, priceMinor: 9999 });
      assert.equal(stale.status, 409);
      assert.match(stale.json.error, /Version conflict/);
      assert.equal((await w.rows()).length, before);
      assert.equal((await w.call("PATCH", `/variants/${randomUUID()}`, w.as.agent, { expectedVersion: 1, priceMinor: 1 })).status, 404);
      assert.equal((await w.call("PATCH", `/variants/${p.variantId}`, w.as.agent, { expectedVersion: 2, priceMinor: -5 })).status, 400);
    });

    test("an org's policy row changes what waits; a row that cannot be read stops every governed write and says why", async () => {
      const own = await world("standalone");
      try {
        const p = await product(own);
        await own.setRules({ "cm.product.update": { level: 1 } });
        const held = await own.call("PATCH", `/products/${p.productId}`, own.as.staff, { expectedVersion: p.productVersion, title: "Renamed" });
        assert.equal(held.status, 202);
        await own.setRules({ "cm.product.update": { level: 0 } });
        const off = await own.call("PATCH", `/products/${p.productId}`, own.as.owner, { expectedVersion: p.productVersion, title: "Renamed" });
        assert.deepEqual([off.status, off.json.code], [403, "observe_only"]);
        await own.setRules({ "cm.nope": { level: 3 } });
        const broken = await own.call("PATCH", `/products/${p.productId}`, own.as.token, { expectedVersion: p.productVersion, title: "Renamed" });
        assert.deepEqual([broken.status, broken.json.code], [403, "policy_invalid"]);
        assert.equal((await t.db.select().from(products).where(eq(products.id, p.productId)))[0].title, "Tee");
      } finally { await own.close(); }
    });

    test("an idempotency key makes a repeated write one write; a malformed key is a 400", async () => {
      const handle = `idem-${randomUUID().slice(0, 8)}`;
      const k = { "idempotency-key": `create-${handle}` };
      const first = await w.call("POST", "/products", w.as.staff, { title: "Once", handle }, k);
      const second = await w.call("POST", "/products", w.as.staff, { title: "Once", handle }, k);
      assert.deepEqual([first.status, second.status, second.json.id === first.json.id], [201, 201, true]);
      assert.equal((await t.db.select().from(products).where(and(eq(products.orgId, w.shop.orgId), eq(products.handle, handle)))).length, 1);
      assert.equal((await w.call("POST", "/products", w.as.staff, { title: "Other", handle: `${handle}-2` }, k)).status, 409);
      assert.equal((await w.call("POST", "/products", w.as.staff, { title: "x", handle: "x-1" }, { "idempotency-key": "has space" })).status, 400);
    });

    test("X-Archway-Approval: required makes a person approve even what the owner or the policy would run; any other value is refused", async () => {
      const held = { "x-archway-approval": "required" };
      const p = await product(w, { variant: false });
      const del = await w.call("DELETE", `/products/${p.productId}?expectedVersion=${p.productVersion}`, w.as.owner, undefined, held);
      assert.equal(del.status, 202, JSON.stringify(del.json));
      assert.equal(del.json.status, "pending_approval", "the owner's own level-1 request is not self-approved");
      assert.equal((await t.db.select().from(products).where(eq(products.id, p.productId))).length, 1);

      const key = { "idempotency-key": `held-${randomUUID()}` };
      const body = { title: "Held", handle: `held-${randomUUID().slice(0, 8)}` };
      const create = await w.call("POST", "/products", w.as.staff, body, { ...held, ...key });
      assert.equal(create.status, 202, "a level-2 write waits too");
      const replay = await w.call("POST", "/products", w.as.staff, body, key);
      assert.equal(replay.request, create.request, "dropping the header on a retry does not run it");
      assert.equal(replay.status, 202);

      const before = (await w.rows()).length;
      for (const value of ["optional", "no", ""]) {
        const r = await w.call("POST", "/products", w.as.staff, { title: "X", handle: `x-${randomUUID().slice(0, 8)}` }, { "x-archway-approval": value });
        assert.equal(r.status, 400, value);
        assert.equal(r.json.code ?? r.json.error?.code, "bad_approval_header", JSON.stringify(r.json));
      }
      assert.equal((await w.rows()).length, before, "a refused header records nothing");
    });
  });

  describe("orders: ending a hold, recovering a checkout, refunding", () => {
    let w: World;
    let seq = 0;
    /** A paid order made the way production makes it. `extraCents` makes Stripe charge more than the total, which holds the order. */
    async function place(o: { quantity?: number; extraCents?: number } = {}) {
      const i = ++seq;
      const c = await beginCheckout(w.app as unknown as Hono, w.shop as Shop, w.stripe, [{ variant: w.shop.B, quantity: o.quantity ?? 1 }], [], `buyer${i}@example.com`);
      const pi = `pi_test_gov_${i}`;
      const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: w.shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor) + (o.extraCents ?? 0), paymentIntent: pi }));
      assert.equal((await deliver(w.app as unknown as Hono, w.shop.orgId, event)).status, 200);
      const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripePaymentIntentId, pi)));
      return { order, pi };
    }
    const orderRow = async (id: string) => (await t.db.select().from(orders).where(eq(orders.id, id)))[0];

    before(async () => { w = await world("standalone"); });
    after(async () => { await w.close(); });

    test("ending a hold: an agent waits for a person; once approved the order is released and the answer is the one the route always gave", async () => {
      const { order } = await place({ extraCents: 100 });
      assert.match(order.holdReason ?? "", /Stripe charged/);
      const asked = await w.call("POST", `/orders/${order.number}/hold`, w.as.agent, { resolution: "released", by: "Pricing bot", note: "checked in Stripe" });
      assert.equal(asked.status, 202, JSON.stringify(asked.json));
      assert.equal((await orderRow(order.id)).holdResolution, null);
      const done = await w.call("POST", `/approvals/${asked.json.requestId}/approve`, w.as.owner, {});
      assert.equal(done.status, 200, JSON.stringify(done.json));
      assert.equal(done.json.result.body.order.hold.resolution, "released");
      assert.equal((await orderRow(order.id)).holdResolution, "released");
      const again = await w.call("POST", `/orders/${order.number}/hold`, w.as.owner, { resolution: "released", by: "Olive", note: "again" });
      assert.deepEqual([again.status], [409], "an ended hold is refused as before");
      assert.equal((await w.call("POST", `/orders/${order.number}/hold`, w.as.owner, { resolution: "nope", by: "x", note: "y" })).status, 400);
    });

    test("recovery: a malformed reference is a 400 and stores nothing; an unknown checkout is a failed request, as a 404", async () => {
      const before = (await w.rows()).length;
      assert.equal((await w.call("POST", "/checkouts/not-a-checkout/recover", w.as.staff)).status, 400);
      assert.equal((await w.rows()).length, before);
      const missing = await w.call("POST", `/checkouts/${randomUUID()}/recover`, w.as.staff);
      assert.equal(missing.status, 404);
      const [row] = (await w.rows()).filter((r) => r.id === missing.request);
      assert.deepEqual([row.action, row.status], ["cm.checkout.recover", "failed"]);
      assert.equal((await w.call("POST", `/checkouts/${randomUUID()}/recover`, null)).status, 401);
    });

    test("a refund under 50.00 by an agent runs at once through Stripe with the request id as the idempotency key, and the webhook records the money", async () => {
      const { order, pi } = await place();
      const res = await w.call("POST", `/orders/${order.number}/refunds`, w.as.agent, { amountMinor: 500, reason: "Late parcel" });
      assert.equal(res.status, 201, JSON.stringify(res.json));
      assert.equal(w.stripe.refundCalls.filter((c) => c.params.payment_intent === pi).length, 1);
      const call = w.stripe.refundCalls.find((c) => c.params.payment_intent === pi)!;
      const meta = (call.params.metadata ?? {}) as Record<string, string>;
      assert.deepEqual([call.key, call.params.amount, meta.governance_request_id, meta.note], [res.request, 500, res.request, "Late parcel"]);
      const [row] = (await w.rows()).filter((r) => r.id === res.request);
      assert.deepEqual([row.action, row.movesMoney, row.status, row.executor], ["cm.payment.refund", true, "executed", "commerce"]);
      // The executor books Stripe's answer into the pending row it made before calling Stripe, so the money is counted at once.
      assert.deepEqual([(await orderRow(order.id)).refundedMinor, res.json.refund.status], [500n, "succeeded"]);
      // The webhook for the same refund finds it already booked: nothing is counted twice.
      const event = stripeEvent("charge.refunded", chargeObject({ paymentIntent: pi, amountRefunded: 500, orgId: w.shop.orgId, refunds: [{ id: res.json.refund.id, amount: 500, reason: "requested_by_customer", created: 1_800_000_500 }] }));
      assert.equal((await deliver(w.app as unknown as Hono, w.shop.orgId, event)).status, 200);
      const after = await orderRow(order.id);
      assert.deepEqual([after.refundedMinor, after.financialStatus], [500n, "partially_refunded"]);
    });

    test("the same refund sent twice with one Idempotency-Key is one Stripe call; a crash after Stripe answered is safe to retry", async () => {
      const { order, pi } = await place();
      const k = { "idempotency-key": `refund-${randomUUID()}` };
      const a = await w.call("POST", `/orders/${order.number}/refunds`, w.as.staff, { amountMinor: 300, reason: "Double click" }, k);
      const b = await w.call("POST", `/orders/${order.number}/refunds`, w.as.staff, { amountMinor: 300, reason: "Double click" }, k);
      assert.deepEqual([a.status, b.status, a.json.refund.id === b.json.refund.id, b.request === a.request], [201, 201, true, true]);
      assert.equal(w.stripe.refundCalls.filter((c) => c.params.payment_intent === pi).length, 1);
      const [row] = (await w.rows()).filter((r) => r.id === a.request);
      // The same request id reaching Stripe again (a retry after a crash between Stripe's answer and our record) returns Stripe's first refund.
      assert.equal((await w.stripe.createRefund({ payment_intent: pi, amount: 300 }, row.id)).id, a.json.refund.id);
      assert.equal(w.stripe.refundCalls.filter((c) => c.params.payment_intent === pi).length, 1);
      const reuse = await w.call("POST", `/orders/${order.number}/refunds`, w.as.staff, { amountMinor: 400, reason: "Double click" }, k);
      assert.equal(reuse.status, 409, "the same key with another amount is refused");
    });

    test("a refund of 50.00 or more waits for a person; approving it makes exactly one Stripe refund", async () => {
      const { order, pi } = await place({ quantity: 6 });
      const asked = await w.call("POST", `/orders/${order.number}/refunds`, w.as.agent, { amountMinor: 5000, reason: "Wrong size" });
      assert.deepEqual([asked.status, asked.json.level], [202, 1]);
      assert.equal(w.stripe.refundCalls.filter((c) => c.params.payment_intent === pi).length, 0);
      const both = await Promise.all([w.as.staff2, w.as.owner].map((who) => w.call("POST", `/approvals/${asked.json.requestId}/approve`, who, {})));
      assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
      const calls = w.stripe.refundCalls.filter((c) => c.params.payment_intent === pi);
      assert.deepEqual([calls.length, calls[0].key], [1, asked.json.requestId]);
      assert.equal(both.find((r) => r.status === 200)!.json.result.body.refund.amountMinor, 5000);
    });

    test("non-PII agent reading an executed financial approval through personalDataGuard preserves outcome.summary with zero PII leaks", async () => {
      const own = await world("standalone");
      try {
        const buyerEmail = "ada.approval@example.com";
        const co = await beginCheckout(own.app as unknown as Hono, own.shop as Shop, own.stripe, [{ variant: own.shop.B, quantity: 1 }], [], buyerEmail);
        const pi = "pi_test_gov_non_pii_summary";
        const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: co.checkout.id, orgId: own.shop.orgId, sessionId: co.sessionId, amountTotal: Number(co.checkout.totalMinor), paymentIntent: pi }));
        assert.equal((await deliver(own.app as unknown as Hono, own.shop.orgId, event)).status, 200);
        const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, own.shop.orgId), eq(orders.stripePaymentIntentId, pi)));
        assert.ok(order);

        const refundReason = "Buyer Ada Lovelace called from 555-0199";
        const decisionNote = "Owner Olive verified Ada's receipt";
        const asked = await own.call("POST", `/orders/${order.number}/refunds`, own.as.agent, { amountMinor: 500, reason: refundReason }, { "x-archway-approval": "required" });
        assert.equal(asked.status, 202, JSON.stringify(asked.json));
        const approvalId = asked.json.requestId as string;

        const approved = await own.call("POST", `/approvals/${approvalId}/approve`, own.as.owner, { note: decisionNote });
        assert.equal(approved.status, 200, JSON.stringify(approved.json));
        const refundId = approved.json.result.body.refund.id as string;
        assert.ok(refundId);

        // Read GET /approvals/:id as the non-PII agent directly through the Hono app (including personalDataGuard).
        const detailRes = await own.app.request(`/admin/v1/orgs/${own.shop.orgId}/approvals/${approvalId}`, {
          method: "GET",
          headers: { authorization: `Bearer ${own.as.agent.key}` },
        });
        assert.equal(detailRes.status, 200);
        assert.equal(detailRes.headers.get("x-archway-pii"), "redacted");
        const detailJson = (await detailRes.json()) as Json;
        assert.deepEqual(detailJson.approval.outcome, {
          ok: true,
          summary: {
            httpStatus: 201,
            resourceKind: "refund",
            hasResourceId: true,
            status: "succeeded",
            refundLegCount: 1,
            pendingLegCount: 0,
            failedLegCount: 0,
          },
        });
        assert.equal(detailJson.approval.params.reason, null);
        assert.equal(detailJson.approval.decisionNote, null);
        assert.equal(detailJson.approval.requester.display, null);

        const detailSerialized = JSON.stringify(detailJson);
        for (const secret of [refundReason, decisionNote, "Ada Lovelace", "555-0199", "Pricing bot", refundId, buyerEmail]) {
          assert.equal(detailSerialized.includes(secret), false, `approval detail leaked ${secret}`);
        }

        // Also verify GET /approvals list preserves the allowlisted summary without PII leaks.
        const listRes = await own.app.request(`/admin/v1/orgs/${own.shop.orgId}/approvals?status=executed`, {
          method: "GET",
          headers: { authorization: `Bearer ${own.as.agent.key}` },
        });
        assert.equal(listRes.status, 200);
        assert.equal(listRes.headers.get("x-archway-pii"), "redacted");
        const listJson = (await listRes.json()) as Json;
        const listed = (listJson.approvals as Json[]).find((a) => a.id === approvalId);
        assert.ok(listed, "executed approval appears in non-PII agent list");
        assert.deepEqual(listed.outcome, detailJson.approval.outcome);
        const listSerialized = JSON.stringify(listed);
        for (const secret of [refundReason, decisionNote, refundId, buyerEmail]) {
          assert.equal(listSerialized.includes(secret), false, `approval list leaked ${secret}`);
        }
      } finally {
        await own.close();
      }
    });

    test("refund thresholds follow the order's currency decimals over HTTP for 0-decimal (JPY) and 2-decimal (GBP) orders", async () => {
      const customerId = randomUUIDv7();
      await t.db.insert(customers).values({ orgId: w.shop.orgId, id: customerId, legacyId: 9_000_000_001n, email: "intl@example.com" });
      const seedOrder = async (currency: string, totalMinor: bigint, number: number, legacyId: bigint) => {
        const id = randomUUIDv7();
        const pi = `pi_test_${currency.toLowerCase()}_${number}`;
        await t.db.insert(orders).values({
          orgId: w.shop.orgId, id, legacyId, number, checkoutId: null, customerId, email: "intl@example.com", currency,
          subtotalMinor: totalMinor, totalMinor, stripeAmountTotalMinor: totalMinor, capturedMinor: totalMinor,
          financialStatus: "paid", stripeCheckoutSessionId: `cs_test_${currency.toLowerCase()}_${number}`, stripePaymentIntentId: pi, placedAt: new Date(),
        });
        return { id, number, pi };
      };

      const jpy = await seedOrder("JPY", 500n, 9001, 9_000_000_011n);
      const jpyKey = { "idempotency-key": `jpy-refund-${randomUUID()}` };
      const jpySmall = await w.call("POST", `/orders/${jpy.number}/refunds`, w.as.agent, { amountMinor: 49, reason: "Small JPY refund" }, jpyKey);
      assert.equal(jpySmall.status, 201, JSON.stringify(jpySmall.json));
      assert.equal(w.stripe.refundCalls.filter((c) => c.params.payment_intent === jpy.pi).length, 1);
      const jpyReplay = await w.call("POST", `/orders/${jpy.number}/refunds`, w.as.agent, { amountMinor: 49, reason: "Small JPY refund" }, jpyKey);
      assert.deepEqual([jpyReplay.status, jpyReplay.request], [201, jpySmall.request], "idempotent replay matches stored params including currency");
      assert.equal(w.stripe.refundCalls.filter((c) => c.params.payment_intent === jpy.pi).length, 1);

      const jpyBig = await w.call("POST", `/orders/${jpy.number}/refunds`, w.as.agent, { amountMinor: 50, reason: "Threshold JPY refund" });
      assert.deepEqual([jpyBig.status, jpyBig.json.status, jpyBig.json.level], [202, "pending_approval", 1]);
      assert.equal(w.stripe.refundCalls.filter((c) => c.params.payment_intent === jpy.pi).length, 1);

      const gbp = await seedOrder("GBP", 20_000n, 9002, 9_000_000_012n);
      const gbpSmall = await w.call("POST", `/orders/${gbp.number}/refunds`, w.as.agent, { amountMinor: 4999, reason: "Small GBP refund" });
      assert.equal(gbpSmall.status, 201, JSON.stringify(gbpSmall.json));
      assert.equal(w.stripe.refundCalls.filter((c) => c.params.payment_intent === gbp.pi).length, 1);

      const gbpBig = await w.call("POST", `/orders/${gbp.number}/refunds`, w.as.agent, { amountMinor: 5000, reason: "Threshold GBP refund" });
      assert.deepEqual([gbpBig.status, gbpBig.json.status, gbpBig.json.level], [202, "pending_approval", 1]);
      assert.equal(w.stripe.refundCalls.filter((c) => c.params.payment_intent === gbp.pi).length, 1);
    });

    test("a refund that cannot be made is refused before anything is asked or stored; a Stripe failure is a failed request and a 502", async () => {
      const { order } = await place();
      const count = (await w.rows()).length;
      for (const [body, status] of [
        [{ amountMinor: 0, reason: "x" }, 400], [{ amountMinor: 1.5, reason: "x" }, 400], [{ amountMinor: 100 }, 400], [{ amountMinor: 100, reason: "  " }, 400],
        [{ amountMinor: 1501, reason: "more than paid" }, 409], [{ amountMinor: 100, reason: "x".repeat(501) }, 400],
      ] as [Json, number][]) assert.equal((await w.call("POST", `/orders/${order.number}/refunds`, w.as.owner, body)).status, status, JSON.stringify(body));
      assert.equal((await w.call("POST", `/orders/999999/refunds`, w.as.owner, { amountMinor: 1, reason: "x" })).status, 404);
      assert.equal((await w.call("POST", `/orders/${order.number}/refunds`, w.as.owner, "nope")).status, 400);
      assert.equal((await w.rows()).length, count);

      // Stripe cannot be reached: the outcome is unknown, so the request is not failed. It stays open, and the same key asks again.
      const key = { "idempotency-key": `refund-${randomUUID()}` };
      w.stripe.failCreateRefund = true;
      const unknown = await w.call("POST", `/orders/${order.number}/refunds`, w.as.owner, { amountMinor: 100, reason: "Stripe down" }, key);
      w.stripe.failCreateRefund = false;
      assert.equal(unknown.status, 502);
      const [open] = (await w.rows()).filter((r) => r.id === unknown.request);
      assert.deepEqual([open.status, open.claimedAt], ["outcome_unknown", null]);
      const again = await w.call("POST", `/orders/${order.number}/refunds`, w.as.owner, { amountMinor: 100, reason: "Stripe down" }, key);
      assert.deepEqual([again.status, again.request], [201, unknown.request]);
      assert.equal((await w.rows()).find((r) => r.id === unknown.request)!.status, "executed");

      // Stripe refuses outright (a 400): nothing was made, so the request fails and the pending row is gone.
      w.stripe.refundFault = "rejected";
      const refused = await w.call("POST", `/orders/${order.number}/refunds`, w.as.owner, { amountMinor: 100, reason: "Too much" });
      assert.equal(refused.status, 409);
      assert.equal((await w.rows()).find((r) => r.id === refused.request)!.status, "failed");
    });

    test("without Stripe there is no refund action: asking is refused with a 503 before anything is stored", async () => {
      const rt: GovRuntime = { db: t.db, gov: standaloneGovernance(t.db), executors: buildExecutors({}) };
      const before = (await w.rows()).length;
      const actor = { kind: "person" as const, id: "admin-token", display: "shared admin token", role: "owner" as const, orgId: w.shop.orgId };
      await assert.rejects(governed(rt, { action: "cm.payment.refund", params: { idOrNumber: "1001", amountMinor: 1, reason: "x" }, actor, idempotencyKey: randomUUID() }),
        (e: unknown) => e instanceof GovernanceError && e.status === 503 && e.code === "no_executor");
      assert.equal((await w.rows()).length, before);
    });
  });

  test("a catalog write replays its committed result after a transient receipt failure", async () => {
    const shop = await seedShop(t.db);
    const gov = standaloneGovernance(t.db);
    let unavailable = true;
    const rt: GovRuntime = {
      db: t.db, executors: buildExecutors({}),
      gov: { ...gov, report: async (...args) => {
        if (unavailable) throw new Error("receipt service unavailable");
        return gov.report(...args);
      } },
    };
    const write = {
      action: "cm.product.create" as const, params: { body: { title: "One cap", handle: "one-cap" } },
      actor: { kind: "person" as const, id: "test-owner", display: "Owner", role: "owner" as const, orgId: shop.orgId },
      idempotencyKey: randomUUID(),
    };
    const first = await governed(rt, write);
    assert.equal(first.kind, "executed");
    unavailable = false;
    const replay = await governed(rt, write);
    assert.equal(replay.kind, "executed");
    if (first.kind !== "executed" || replay.kind !== "executed") assert.fail("expected a replayed result");
    assert.deepEqual(replay.result, first.result);
    assert.equal(replay.request.status, "executed");
    assert.equal((await t.db.select().from(products).where(and(eq(products.orgId, shop.orgId), eq(products.handle, "one-cap")))).length, 1);
    assert.equal((await t.db.select().from(govReceipts).where(and(eq(govReceipts.orgId, shop.orgId), eq(govReceipts.requestId, first.request.id), eq(govReceipts.event, "executed")))).length, 1);
  });

  describe("base mode", () => {
    let w: World;
    before(async () => { w = await world("base"); });
    after(async () => { await w.close(); });
    const rulesFor = async (rules: Json) => w.setRules(rules);

    test("the shared admin token reads, but is refused for every governed write, approval and execution", async () => {
      await rulesFor({ "cm.product.create": { level: 3 }, "cm.product.delete": { level: 1 }, "cm.payment.refund": { level: 2 }, "cm.checkout.recover": { level: 2 }, "cm.order.release_hold": { level: 1 } });
      assert.equal((await w.call("GET", "/orders", w.as.token)).status, 200);
      assert.equal((await w.call("GET", "/approvals", w.as.token)).status, 200);
      const id = randomUUID();
      const refused = [
        await w.call("POST", "/products", w.as.token, { title: "Cap", handle: "cap-base" }),
        await w.call("POST", `/approvals/${id}/approve`, w.as.token, {}),
        await w.call("POST", `/approvals/${id}/reject`, w.as.token, {}),
        await w.call("POST", `/approvals/${id}/execute`, w.as.token),
        await w.call("POST", `/orders/1001/hold`, w.as.token, { resolution: "released", by: "x", note: "y" }),
        await w.call("POST", `/checkouts/${randomUUID()}/recover`, w.as.token),
      ];
      for (const r of refused) assert.deepEqual([r.status, r.json.code], [403, "shared_token_refused"], JSON.stringify(r.json));
      assert.equal((await w.rows()).length, 0);
      assert.equal(w.fake!.calls.filter((c) => c.includes("/requests")).length, 0, "Base was not even asked");
    });

    test("X-Archway-Approval: required is refused, not dropped, when Base would run the action without a person", async () => {
      await rulesFor({ "cm.product.create": { level: 3 }, "cm.product.delete": { level: 1 } });
      const held = { "x-archway-approval": "required" };
      const before = (await w.rows()).length;
      const r = await w.call("POST", "/products", w.as.staff, { title: "Held", handle: `held-${randomUUID().slice(0, 8)}` }, held);
      assert.deepEqual([r.status, r.json.code], [409, "approval_hold_unavailable"], JSON.stringify(r.json));
      assert.equal((await w.rows()).length, before, "nothing ran and nothing was recorded");
      const p = await w.call("POST", "/products", w.as.staff, { title: "Free", handle: `free-${randomUUID().slice(0, 8)}` });
      assert.equal(p.status, 201, "without the header Base's policy decides as before");
      const del = await w.call("DELETE", `/products/${p.json.id}?expectedVersion=${p.json.version}`, w.as.staff, undefined, held);
      assert.equal(del.status, 202, "where Base already waits for a person, the header changes nothing");
    });

    test("a person's key works: Base allows level 3, a level 1 write waits and another person approves it through Commerce", async () => {
      const made = await w.call("POST", "/products", w.as.staff, { title: "Base tee", handle: "base-tee" });
      assert.equal(made.status, 201, JSON.stringify(made.json));
      const asked = await w.call("DELETE", `/products/${made.json.id}?expectedVersion=${made.json.version}`, w.as.staff);
      assert.equal(asked.status, 202);
      assert.equal((await w.call("POST", `/approvals/${asked.json.requestId}/approve`, w.as.staff, {})).json.code, "self_approval");
      const done = await w.call("POST", `/approvals/${asked.json.requestId}/approve`, w.as.staff2, {});
      assert.deepEqual([done.status, done.json.approval.status, done.json.approval.approverId], [200, "executed", w.ids.staff2]);
      assert.equal((await t.db.select().from(products).where(eq(products.id, made.json.id))).length, 0);
      const [mirror] = (await w.rows()).filter((r) => r.id === asked.json.requestId);
      assert.equal(w.fake!.requests.get(mirror.baseRequestId!)!.status, "executed", "Base was told how it ended");
    });

    test("two keys of one person are one reviewer in Base too, and an agent's delegator cannot be the second person (REV-08)", async () => {
      const laptop = await createKey(t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sam laptop", principalOf: w.ids.staff });
      await rulesFor({ "cm.product.create": { level: 3 }, "cm.product.delete": { level: 1, twoPeople: true } });
      const made = await w.call("POST", "/products", w.as.staff, { title: "Two keys", handle: `two-keys-${randomUUID().slice(0, 8)}` });
      const asked = await w.call("DELETE", `/products/${made.json.id}?expectedVersion=${made.json.version}`, w.as.staff);
      assert.equal(asked.status, 202);
      const sameKeyHolder = await w.call("POST", `/approvals/${asked.json.requestId}/approve`, { key: laptop.key }, {});
      assert.deepEqual([sameKeyHolder.status, sameKeyHolder.json.code], [403, "self_approval"], "the requester's other key is the requester");
      const viaAgent = await w.call("DELETE", `/products/${made.json.id}?expectedVersion=${made.json.version}`, w.as.agent);
      assert.equal(viaAgent.status, 202);
      const delegatorsOtherKey = await w.call("POST", `/approvals/${viaAgent.json.requestId}/approve`, { key: laptop.key }, {});
      assert.deepEqual([delegatorsOtherKey.status, delegatorsOtherKey.json.code], [403, "delegator_cannot_approve"], "the person the agent acts for is not a second person, on any of their keys");
      assert.equal((await t.db.select().from(products).where(eq(products.id, made.json.id))).length, 1, "nothing was deleted");
      assert.equal((await w.call("POST", `/approvals/${asked.json.requestId}/approve`, w.as.staff2, {})).status, 200, "a different person still can");
    });

    test("a held request is never run without a person, whatever Base's policy does between the preview and the request, or when the preview fails (REV-09)", async () => {
      const held = { "x-archway-approval": "required" };
      const handle = () => `held-${randomUUID().slice(0, 8)}`;
      const created = async () => (await t.db.select().from(products)).length;
      await rulesFor({ "cm.product.create": { level: 1 } });
      const before = await created();
      const rowsBefore = (await w.rows()).length;

      // The policy relaxes after Base has previewed "needs a person".
      w.fake!.afterPreview = () => w.fake!.setRule(w.shop.orgId, "cm.product.create", { level: 3 });
      const raced = await w.call("POST", "/products", w.as.staff, { title: "Raced", handle: handle() }, held);
      w.fake!.afterPreview = null;
      assert.notEqual(raced.status, 201, JSON.stringify(raced.json));
      assert.equal(await created(), before, "the product was not made");
      assert.ok((await w.rows()).slice(rowsBefore).every((r) => r.status !== "executed" && r.status !== "approved"), "no request of Commerce's is approved or run");

      // A Base that does not know the hold answers "approved" to a request it previewed as needing a person: Commerce refuses it.
      await rulesFor({ "cm.product.create": { level: 1 } });
      w.fake!.ignoresHold = true;
      w.fake!.afterPreview = () => w.fake!.setRule(w.shop.orgId, "cm.product.create", { level: 3 });
      const ignored = await w.call("POST", "/products", w.as.staff, { title: "Ignored", handle: handle() }, held);
      w.fake!.ignoresHold = false;
      w.fake!.afterPreview = null;
      assert.deepEqual([ignored.status, ignored.json.code], [409, "approval_hold_unavailable"], JSON.stringify(ignored.json));
      assert.equal(await created(), before);

      // The preview cannot be answered: that is not an "allow" to proceed on.
      await rulesFor({ "cm.product.create": { level: 3 } });
      w.fake!.failPreview = true;
      const callsBefore = w.fake!.calls.length;
      const blind = await w.call("POST", "/products", w.as.staff, { title: "Blind", handle: handle() }, held);
      w.fake!.failPreview = false;
      assert.notEqual(blind.status, 201, JSON.stringify(blind.json));
      assert.equal(await created(), before);
      assert.equal(w.fake!.calls.slice(callsBefore).filter((c) => c === "POST /requests").length, 0, "Base was not asked to run it");
    });

    test("a refund is handed to Base: 409 executed_by_base, and Stripe is never called", async () => {
      await w.close();
      w = await world("base");
      await rulesFor({ "cm.payment.refund": { level: 2 } });
      const c = await beginCheckout(w.app as unknown as Hono, w.shop as Shop, w.stripe, [{ variant: w.shop.B, quantity: 1 }], [], "z@example.com");
      const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: w.shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: "pi_test_base_1" }));
      assert.equal((await deliver(w.app as unknown as Hono, w.shop.orgId, event)).status, 200);
      const res = await w.call("POST", "/orders/1001/refunds", w.as.agent, { amountMinor: 500, reason: "Late" });
      assert.deepEqual([res.status, res.json.error], [409, "executed_by_base"]);
      assert.equal(w.stripe.refundCalls.length, 0);
      const [row] = await w.rows();
      assert.deepEqual([row.executor, row.movesMoney, row.status], ["base", true, "executed"], "Base ran the refund: a remote executed state is never stored as approved");
      assert.equal(w.fake!.ranByBase.length, 1);
    });

    test("an overdue Base refund keeps its reservation through a late approval in Base", async () => {
      await w.close();
      w = await world("base");
      await rulesFor({ "cm.payment.refund": { level: 1 } });
      const co = await beginCheckout(w.app as unknown as Hono, w.shop, w.stripe, [{ variant: w.shop.B, quantity: 1 }]);
      const event = stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: co.checkout.id, orgId: w.shop.orgId, sessionId: co.sessionId,
        amountTotal: Number(co.checkout.totalMinor), paymentIntent: "pi_test_base_overdue",
      }));
      assert.equal((await deliver(w.app as unknown as Hono, w.shop.orgId, event)).status, 200);
      const refundPath = "/orders/1001/refunds";
      const asked = await w.call("POST", refundPath, w.as.agent, { amountMinor: 1000, reason: "Late delivery" });
      assert.equal(asked.status, 202);
      const id = asked.json.requestId;
      const [request] = await w.rows();
      assert.ok(request.baseRequestId);
      await t.db.update(govRequests).set({ expiresAt: new Date(0) })
        .where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.id, id)));

      const approvals = await w.call("GET", "/approvals", w.as.owner);
      assert.deepEqual(approvals.json.approvals.map((approval: Json) => approval.id), [id]);
      const blocked = await w.call("POST", refundPath, w.as.owner, { amountMinor: 501, reason: "Second refund" });
      assert.equal(blocked.status, 409);
      assert.match(blocked.json.error, /500 \(minor units\) left to refund/);

      w.fake!.approveInBase(request.baseRequestId, w.ids.staff2);
      const refreshed = await w.call("GET", `/approvals/${id}`, w.as.owner);
      assert.equal(refreshed.json.approval.status, "executed");
      assert.deepEqual(w.fake!.ranByBase, [request.baseRequestId]);
      assert.equal(w.stripe.refundCalls.length, 0);
      const stillBlocked = await w.call("POST", refundPath, w.as.owner, { amountMinor: 501, reason: "Second refund" });
      assert.equal(stillBlocked.status, 409);
      assert.match(stillBlocked.json.error, /500 \(minor units\) left to refund/);
    });

    test("when Base cannot answer, a governed write is refused with a 503 and nothing changes", async () => {
      await w.close();
      w = await world("base");
      await rulesFor({ "cm.product.create": { level: 3 } });
      assert.equal((await w.call("POST", "/products", w.as.staff, { title: "Fine", handle: "fine" })).status, 201);
      for (const mode of ["server-error", "garbled", "reset"] as const) {
        w.fake!.mode = mode;
        const res = await w.call("POST", "/products", w.as.staff, { title: "Nope", handle: `nope-${mode}` });
        assert.deepEqual([res.status, res.json.code], [503, "decider_unavailable"], mode);
      }
      w.fake!.mode = "ok";
      assert.equal((await t.db.select().from(products).where(eq(products.orgId, w.shop.orgId))).filter((p) => p.handle.startsWith("nope")).length, 0);
      assert.equal((await w.rows()).length, 1);
    });
  });

  describe("choosing the mode", () => {
    test("standalone is the default; base needs its address and key; an unknown mode stops the server; the mode is logged once and the key never", () => {
      logged.length = 0;
      assert.equal(governanceFromEnv({}, t.db).mode, "standalone");
      assert.equal(governanceFromEnv({ ARCHWAY_GOVERNANCE: "standalone" }, t.db).mode, "standalone");
      assert.throws(() => governanceFromEnv({ ARCHWAY_GOVERNANCE: "Base" }, t.db), /standalone, base, or action_ledger/);
      assert.throws(() => governanceFromEnv({ ARCHWAY_GOVERNANCE: "base" }, t.db), /BASE_API_URL and BASE_AGENT_KEY/);
      assert.throws(() => governanceFromEnv({ ARCHWAY_GOVERNANCE: "base", BASE_API_URL: "not a url", BASE_AGENT_KEY: "k" }, t.db), /Invalid URL/);
      const secret = "bak_super_secret_value";
      assert.equal(governanceFromEnv({ ARCHWAY_GOVERNANCE: "base", BASE_API_URL: "https://base.example.com", BASE_AGENT_KEY: secret }, t.db).mode, "base");
      const lines = logged.filter((l) => l.includes("governance.mode"));
      assert.equal(lines.length, 3);
      assert.deepEqual(lines.map((l) => JSON.parse(l).mode), ["standalone", "standalone", "base"]);
      assert.equal(logged.join("\n").includes(secret), false);
    });
  });

  describe("viewOf outcome summaries for financial executors", () => {
    const makeRequest = (
      action: GovRequest["action"],
      detail: unknown,
      params: GovRequest["params"] = {},
    ): GovRequest => ({
      id: randomUUID(),
      orgId: randomUUID(),
      action,
      params,
      paramsSha256: "0".repeat(64),
      movesMoney: true,
      level: 1,
      reason: "test",
      requester: { id: "k-1", kind: "person", role: "owner", display: "Olive Owner", orgId: randomUUID() },
      idempotencyKey: `idem-${randomUUID()}`,
      status: "executed",
      executor: "commerce",
      approval: "person",
      approverId: "k-2",
      decisionNote: null,
      decidedAt: new Date("2026-04-01T10:00:00.000Z"),
      outcome: { ok: true, detail },
      createdAt: new Date("2026-04-01T09:59:00.000Z"),
      expiresAt: new Date("2026-04-02T09:59:00.000Z"),
      claimedAt: null,
      firstRunAt: new Date("2026-04-01T10:00:00.000Z"),
      baseRequestId: null,
    });

    const sampleOrder = (overrides: Partial<OrderRow>): OrderRow => ({
      id: randomUUID(),
      number: 1042,
      status: "open",
      financialStatus: "paid",
      fulfillmentStatus: "unfulfilled",
      tags: ["vip", "secret-customer-tag"],
      note: "Buyer Ada Lovelace at 123 Main St",
      cancelledAt: null,
      cancelReason: null,
      version: 2,
      ...overrides,
    } as OrderRow);

    test("projects real orderBrief capture and void executor payloads with financialStatus and resource identity, stripping PII", () => {
      const capturedOrder = sampleOrder({ financialStatus: "paid", status: "open" });
      const captureView = viewOf(makeRequest("cm.orders.capture", { status: 200, body: { order: orderBrief(capturedOrder) } }));
      assert.deepEqual(captureView.outcome, {
        ok: true,
        summary: {
          httpStatus: 200,
          resourceKind: "order",
          hasResourceId: true,
          financialStatus: "paid",
        },
      });
      const captureJson = JSON.stringify(captureView.outcome);
      for (const secret of [capturedOrder.id, "Ada Lovelace", "123 Main St", "secret-customer-tag"]) {
        assert.equal(captureJson.includes(secret), false, `capture summary leaked ${secret}`);
      }

      const voidedOrder = sampleOrder({ financialStatus: "voided", status: "cancelled", cancelledAt: new Date("2026-04-01T10:00:00.000Z") });
      const voidView = viewOf(makeRequest("cm.orders.void", { status: 200, body: { order: orderBrief(voidedOrder) } }));
      assert.deepEqual(voidView.outcome, {
        ok: true,
        summary: {
          httpStatus: 200,
          resourceKind: "order",
          hasResourceId: true,
          financialStatus: "voided",
        },
      });

      const uncapturedOrder = sampleOrder({ financialStatus: "authorized", status: "open" });
      const authView = viewOf(makeRequest("cm.orders.capture", { status: 200, body: { order: orderBrief(uncapturedOrder) } }));
      assert.deepEqual(authView.outcome, {
        ok: true,
        summary: {
          httpStatus: 200,
          resourceKind: "order",
          hasResourceId: true,
          financialStatus: "authorized",
        },
      });

      const missingOrderId = viewOf(makeRequest("cm.orders.capture", { status: 200, body: { order: { financialStatus: "paid" } } }));
      assert.deepEqual(missingOrderId.outcome, {
        ok: true,
        summary: {
          httpStatus: 200,
          resourceKind: "order",
          hasResourceId: false,
          financialStatus: "paid",
        },
      });
    });

    test("projects real single-leg and multi-leg refund executor payloads and never leaks PII or once secrets", () => {
      const multiLegSucceeded = viewOf(makeRequest("cm.payment.refund", {
        status: 201,
        body: {
          refund: {
            id: "re_1001",
            status: "succeeded",
            note: "Customer buyer@example.com called about box",
            legs: [
              { refundId: "rf_leg_1", provider: "gift_card", status: "succeeded", amountMinor: "500" },
              { refundId: "rf_leg_2", provider: "stripe", status: "succeeded", amountMinor: "1000" },
            ],
          },
          legs: [
            { refundId: "rf_leg_1", provider: "gift_card", status: "succeeded", amountMinor: "500" },
            { refundId: "rf_leg_2", provider: "stripe", status: "succeeded", amountMinor: "1000" },
          ],
          order: { id: randomUUID(), number: 1042 },
        },
        once: { replacementGiftCard: { code: "GC-TOP-SECRET-9999" } },
      }));
      assert.deepEqual(multiLegSucceeded.outcome, {
        ok: true,
        summary: {
          httpStatus: 201,
          resourceKind: "refund",
          hasResourceId: true,
          status: "succeeded",
          refundLegCount: 2,
          pendingLegCount: 0,
          failedLegCount: 0,
        },
      });
      const refundJson = JSON.stringify(multiLegSucceeded.outcome);
      for (const secret of ["GC-TOP-SECRET-9999", "buyer@example.com", "re_1001", "rf_leg_1"]) {
        assert.equal(refundJson.includes(secret), false, `refund summary leaked ${secret}`);
      }

      const multiLegPending = viewOf(makeRequest("cm.payment.refund", {
        status: 201,
        body: {
          refund: { id: "re_1002", status: "pending" },
          legs: [
            { refundId: "rf_leg_1", provider: "gift_card", status: "succeeded", amountMinor: "500" },
            { refundId: "rf_leg_2", provider: "paypal", status: "pending", amountMinor: "1000" },
          ],
          order: { id: randomUUID(), number: 1042 },
        },
      }));
      assert.deepEqual(multiLegPending.outcome, {
        ok: true,
        summary: {
          httpStatus: 201,
          resourceKind: "refund",
          hasResourceId: true,
          status: "pending",
          refundLegCount: 2,
          pendingLegCount: 1,
          failedLegCount: 0,
        },
      });

      const contradictoryLeg = viewOf(makeRequest("cm.payment.refund", {
        status: 201,
        body: {
          refund: { id: "re_1003", status: "succeeded" },
          legs: [
            { refundId: "rf_leg_1", provider: "stripe", status: "succeeded", amountMinor: "500" },
            { refundId: "rf_leg_2", provider: "stripe", status: "paid", amountMinor: "500" },
          ],
        },
      }));
      assert.deepEqual(contradictoryLeg.outcome, {
        ok: true,
        summary: {
          httpStatus: 201,
          resourceKind: "refund",
          hasResourceId: true,
          status: "unknown",
          refundLegCount: 2,
          pendingLegCount: 0,
          failedLegCount: 0,
        },
      });

      const nullRefundWithOrder = viewOf(makeRequest("cm.payment.refund", {
        status: 200,
        body: { refund: null, order: { id: randomUUID(), financialStatus: "paid" } },
      }));
      assert.deepEqual(nullRefundWithOrder.outcome, {
        ok: true,
        summary: {
          httpStatus: 200,
          resourceKind: "refund",
          hasResourceId: false,
          financialStatus: "paid",
        },
      });
    });

    test("P1-8: validates complete, deduplicated refundIds against legs and never classifies partial or duplicate legs as succeeded", () => {
      // 2 declared refundIds, 1 succeeded leg (r2 missing) -> NOT succeeded; pending with refundLegCount: 2.
      const missingDeclaredLeg = viewOf(makeRequest("cm.payment.refund", {
        status: 201,
        body: {
          refund: {
            id: "r1",
            status: "succeeded",
            refundIds: ["r1", "r2"],
            legs: [{ refundId: "r1", provider: "gift_card", status: "succeeded", amountMinor: "500" }],
          },
        },
      }));
      assert.deepEqual(missingDeclaredLeg.outcome, {
        ok: true,
        summary: {
          httpStatus: 201,
          resourceKind: "refund",
          hasResourceId: true,
          status: "pending",
          refundLegCount: 2,
          pendingLegCount: 1,
          failedLegCount: 0,
        },
      });

      // 2 declared refundIds, duplicated r1 legs while r2 is absent -> NOT succeeded; refundLegCount: 2.
      const duplicatedLeg = viewOf(makeRequest("cm.payment.refund", {
        status: 201,
        body: {
          refund: {
            id: "r1",
            status: "succeeded",
            refundIds: ["r1", "r2"],
            legs: [
              { refundId: "r1", provider: "gift_card", status: "succeeded", amountMinor: "500" },
              { refundId: "r1", provider: "gift_card", status: "succeeded", amountMinor: "500" },
            ],
          },
        },
      }));
      assert.notEqual((duplicatedLeg.outcome as { summary: { status?: string } }).summary.status, "succeeded");
      assert.equal((duplicatedLeg.outcome as { summary: { refundLegCount?: number } }).summary.refundLegCount, 2);

      // Contradictory statuses for the same refundId -> failed.
      const contradictorySameLeg = viewOf(makeRequest("cm.payment.refund", {
        status: 201,
        body: {
          refund: {
            id: "r1",
            status: "succeeded",
            refundIds: ["r1"],
            legs: [
              { refundId: "r1", provider: "stripe", status: "succeeded", amountMinor: "500" },
              { refundId: "r1", provider: "stripe", status: "failed", amountMinor: "500" },
            ],
          },
        },
      }));
      assert.equal((contradictorySameLeg.outcome as { summary: { status?: string } }).summary.status, "failed");

      // Missing refundId on a leg -> hasResourceId: false and NOT succeeded.
      const emptyLegId = viewOf(makeRequest("cm.payment.refund", {
        status: 201,
        body: {
          refund: {
            id: "r1",
            status: "succeeded",
            refundIds: ["r1"],
            legs: [{ refundId: "", provider: "stripe", status: "succeeded", amountMinor: "500" }],
          },
        },
      }));
      assert.equal((emptyLegId.outcome as { summary: { hasResourceId?: boolean } }).summary.hasResourceId, false);
      assert.notEqual((emptyLegId.outcome as { summary: { status?: string } }).summary.status, "succeeded");

      // High #7: duplicate refundIds, extra undeclared legs, and contradicting body.status vs refund.status never emit succeeded.
      const dupDeclaredIds = viewOf(makeRequest("cm.payment.refund", {
        status: 201,
        body: {
          refund: {
            id: "r1",
            status: "succeeded",
            refundIds: ["r1", "r1"],
            legs: [{ refundId: "r1", provider: "stripe", status: "succeeded", amountMinor: "500" }],
          },
        },
      }));
      assert.equal((dupDeclaredIds.outcome as { summary: { status?: string } }).summary.status, "unknown");

      const extraUndeclaredLeg = viewOf(makeRequest("cm.payment.refund", {
        status: 201,
        body: {
          refund: {
            id: "r1",
            status: "succeeded",
            refundIds: ["r1"],
            legs: [
              { refundId: "r1", provider: "stripe", status: "succeeded", amountMinor: "500" },
              { refundId: "r2", provider: "stripe", status: "succeeded", amountMinor: "500" },
            ],
          },
        },
      }));
      assert.equal((extraUndeclaredLeg.outcome as { summary: { status?: string } }).summary.status, "unknown");

      const conflictPendingBody = viewOf(makeRequest("cm.payment.refund", {
        status: 201,
        body: { refund: { id: "r1", status: "succeeded" }, status: "pending" },
      }));
      assert.equal((conflictPendingBody.outcome as { summary: { status?: string } }).summary.status, "unknown");

      const conflictFailedBody = viewOf(makeRequest("cm.payment.refund", {
        status: 201,
        body: { refund: { id: "r1", status: "succeeded" }, status: "failed" },
      }));
      assert.equal((conflictFailedBody.outcome as { summary: { status?: string } }).summary.status, "failed");

      const conflictFailedRefund = viewOf(makeRequest("cm.payment.refund", {
        status: 201,
        body: { refund: { id: "r1", status: "failed" }, status: "succeeded" },
      }));
      assert.equal((conflictFailedRefund.outcome as { summary: { status?: string } }).summary.status, "failed");

      // Complete matching r1 + r2 succeeded legs -> succeeded with refundLegCount: 2.
      const completeMatching = viewOf(makeRequest("cm.payment.refund", {
        status: 201,
        body: {
          refund: {
            id: "r1",
            status: "succeeded",
            refundIds: ["r1", "r2"],
            legs: [
              { refundId: "r1", provider: "gift_card", status: "succeeded", amountMinor: "500" },
              { refundId: "r2", provider: "stripe", status: "succeeded", amountMinor: "1000" },
            ],
          },
          refundIds: ["r1", "r2"],
          legs: [
            { refundId: "r1", provider: "gift_card", status: "succeeded", amountMinor: "500" },
            { refundId: "r2", provider: "stripe", status: "succeeded", amountMinor: "1000" },
          ],
        },
      }));
      assert.deepEqual(completeMatching.outcome, {
        ok: true,
        summary: {
          httpStatus: 201,
          resourceKind: "refund",
          hasResourceId: true,
          status: "succeeded",
          refundLegCount: 2,
          pendingLegCount: 0,
          failedLegCount: 0,
        },
      });
    });

    test("projects reconciliation payloads including state, providerStatus, checkoutReleased, and sanitizes arbitrary strings", () => {
      const resolvedView = viewOf(makeRequest("cm.payment.reconciliation_resolve", {
        status: 200,
        body: {
          ok: true,
          operationId: "op_1",
          provider: "paypal",
          resolution: "refund_or_void",
          state: "refused",
          resolutionStatus: "resolved",
          resolved: true,
          providerStatus: "COMPLETED",
          nextDueAt: null,
          providerReferenceId: "REF-1",
          resolvedBy: "Olive Owner <olive@example.com>",
          resolvedAt: "2026-04-01T10:05:00.000Z",
          checkoutReleased: true,
        },
      }));
      assert.deepEqual(resolvedView.outcome, {
        ok: true,
        summary: {
          httpStatus: 200,
          resourceKind: "reconciliation",
          hasResourceId: true,
          status: "refused",
          provider: "paypal",
          resolution: "refund_or_void",
          state: "refused",
          resolutionStatus: "resolved",
          resolved: true,
          providerStatus: "completed",
          nextDueAt: null,
          checkoutReleased: true,
          contractValid: true,
        },
      });
      assert.equal(JSON.stringify(resolvedView.outcome).includes("olive@example.com"), false);
      assert.equal(JSON.stringify(resolvedView.outcome).includes("op_1"), false);

      // P1-10 / P1-16: exact lowercase allowlisted PaymentProviderId values survive viewOf + sanitizeOutcomeSummary + redactOutcome,
      // while mixed-case, whitespace-padded, or arbitrary provider strings fail contractValid and never leak.
      for (const rawProvider of [
        "stripe",
        "paypal",
        "braintree",
        "adyen",
        "nmi",
        "authorizenet",
      ] as const) {
        const bindView = viewOf(makeRequest("cm.payment.reconciliation_resolve", {
          status: 200,
          body: {
            ok: true,
            operationId: "op_bind",
            operation: "refund",
            provider: rawProvider,
            resolution: "bind_candidate",
            state: "confirmed",
            resolutionStatus: "resolved",
            resolved: true,
            providerStatus: "COMPLETED",
            nextDueAt: null,
          },
        }));
        const redacted = redactOutcome(bindView.outcome) as { ok: true; summary: Record<string, unknown> };
        assert.equal(redacted.summary.provider, rawProvider, rawProvider);
        assert.equal(redacted.summary.resolution, "bind_candidate", rawProvider);
      }

      for (const badProvider of ["PayPal", "STRIPE", " stripe "] as const) {
        const badProvView = viewOf(makeRequest("cm.payment.reconciliation_resolve", {
          status: 200,
          body: {
            ok: true,
            operationId: "op_bad_prov_case",
            operation: "capture",
            provider: badProvider,
            resolution: "confirm",
            state: "confirmed",
            resolutionStatus: "resolved",
            resolved: true,
            providerStatus: "paid",
            nextDueAt: null,
          },
        }));
        const badSummary = (badProvView.outcome as { ok: true; summary: Record<string, unknown> }).summary;
        assert.equal(badSummary.provider, "unknown", badProvider);
        assert.equal(badSummary.contractValid, false, badProvider);
      }

      const arbitraryProvider = viewOf(makeRequest("cm.payment.reconciliation_resolve", {
        status: 200,
        body: {
          ok: true,
          operationId: "op_2",
          operation: "CNRY77x_arbitrary_operation_pii~",
          provider: "CNRY88x_arbitrary_provider_pii~",
          resolution: "confirm",
          state: "confirmed",
          resolutionStatus: "resolved",
          resolved: true,
          providerStatus: "CNRY99x_raw_provider_pii_leak~",
          nextDueAt: null,
        },
      }));
      const arbSummary = (arbitraryProvider.outcome as { summary: Record<string, unknown> }).summary;
      assert.equal(arbSummary.operation, "unknown");
      assert.equal(arbSummary.provider, "unknown");
      assert.equal(arbSummary.providerStatus, "unknown");
      assert.equal(arbSummary.contractValid, false);
      const redactedArb = redactOutcome(arbitraryProvider.outcome) as { ok: true; summary: Record<string, unknown> };
      assert.equal(redactedArb.summary.operation, "unknown");
      assert.equal(redactedArb.summary.provider, "unknown");
      assert.equal(redactedArb.summary.providerStatus, "unknown");
      assert.equal(redactedArb.summary.contractValid, false);
      assert.equal(JSON.stringify(arbitraryProvider.outcome).includes("CNRY77x"), false);
      assert.equal(JSON.stringify(arbitraryProvider.outcome).includes("CNRY88x"), false);
      assert.equal(JSON.stringify(arbitraryProvider.outcome).includes("CNRY99x"), false);
    });

    test("P1-16: validates every shared reconciliation fixture before projection and preserves exact-case invalidity through redactOutcome", async () => {
      const { default: contractFixtures } = await import("../payments/reconciliation-contract.fixtures.json", { with: { type: "json" } });
      assert.ok(contractFixtures.resolveResponseCases.length >= 75);

      for (const tc of contractFixtures.resolveResponseCases as Array<{
        id: string;
        description: string;
        expectValid: boolean;
        envelopeError?: boolean;
        request?: { operationId?: string; resolution?: string };
        payload: Record<string, unknown>;
      }>) {
        const params: GovRequest["params"] = tc.request
          ? { operationId: tc.request.operationId, resolution: tc.request.resolution, reason: "audit" }
          : tc.expectValid
            ? { operationId: tc.payload.operationId, resolution: tc.payload.resolution, reason: "audit" }
            : {};
        const view = viewOf(makeRequest("cm.payment.reconciliation_resolve", { status: 200, body: tc.payload }, params));
        const rawSummary = (view.outcome as { ok: true; summary: Record<string, unknown> }).summary;
        const redacted = redactOutcome(view.outcome) as { ok: true; summary: Record<string, unknown> };

        assert.equal(rawSummary.contractValid, tc.expectValid, `${tc.id}: raw contractValid`);
        assert.equal(redacted.summary.contractValid, tc.expectValid, `${tc.id}: redacted contractValid`);
        if (tc.envelopeError) {
          assert.equal(rawSummary.status, "failed", `${tc.id}: raw status=failed`);
          assert.equal(redacted.summary.status, "failed", `${tc.id}: redacted status=failed`);
        }
        if (tc.id === "invalid-mixed-case-resolution") {
          assert.equal(rawSummary.resolution, undefined, "mixed-case resolution must not be lowercased");
          assert.equal(rawSummary.state, undefined, "mixed-case state must not be lowercased");
          assert.equal(rawSummary.resolutionStatus, undefined, "mixed-case resolutionStatus must not be lowercased");
          assert.equal(rawSummary.status, undefined, "mixed-case state must not leak into status");
          assert.equal(redacted.summary.contractValid, false);
        }
      }
    });

    test("forces summary.status=failed on HTTP 2xx payloads with error, errors, or userErrors", () => {
      for (const [label, errorFields] of [
        ["non-empty error string", { error: "provider declined" }],
        ["non-null error object", { error: { code: "CARD_DECLINED", message: "declined" } }],
        ["non-empty errors array", { errors: [{ message: "gateway rejected" }] }],
        ["non-empty userErrors array", { userErrors: [{ field: ["amountMinor"], message: "exceeds balance" }] }],
      ] as const) {
        const refundView = viewOf(makeRequest("cm.payment.refund", {
          status: 200,
          body: {
            refund: { id: "re_err_1", status: "succeeded" },
            legs: [{ refundId: "rf_1", status: "succeeded" }],
            ...errorFields,
          },
        }));
        assert.equal((refundView.outcome as { summary: { status: string } }).summary.status, "failed", label);
        assert.equal(JSON.stringify(refundView.outcome).includes("provider declined"), false, label);
        assert.equal(JSON.stringify(refundView.outcome).includes("exceeds balance"), false, label);
      }

      // Empty/falsy error containers must not force failed.
      const cleanView = viewOf(makeRequest("cm.payment.refund", {
        status: 201,
        body: {
          refund: { id: "re_ok_1", status: "succeeded" },
          error: "",
          errors: [],
          userErrors: [],
        },
      }));
      assert.equal((cleanView.outcome as { summary: { status: string } }).summary.status, "succeeded");
    });

    test("projects cm.order.collect_balance schedule proof and outcome without leaking paymentUrl or schedule id", () => {
      for (const [outcome, scheduleStatus, financialStatus] of [
        ["paid", "paid", "paid"],
        ["paid", "paid", "partially_paid"],
        ["processing", "pending", "partially_paid"],
        ["requires_action", "pending", "partially_paid"],
        ["declined", "overdue", "partially_paid"],
      ] as const) {
        const scheduleId = randomUUID();
        const view = viewOf(makeRequest("cm.order.collect_balance", {
          status: 200,
          body: {
            outcome,
            schedule: { id: scheduleId, status: scheduleStatus, lastError: "Ada Lovelace card declined" },
            order: orderBrief(sampleOrder({ financialStatus })),
            paymentUrl: "https://checkout.stripe.com/c/pay/cs_test_secret_link_12345",
          },
        }));
        assert.deepEqual(view.outcome, {
          ok: true,
          summary: {
            httpStatus: 200,
            resourceKind: "payment_schedule",
            hasResourceId: true,
            hasScheduleId: true,
            scheduleStatus,
            requestedScheduleMatched: outcome === "paid" && scheduleStatus === "paid",
            requestedOrderMatched: outcome === "paid" && scheduleStatus === "paid",
            financialStatus,
            status: outcome,
          },
        }, `${outcome}/${financialStatus}`);
        const json = JSON.stringify(view.outcome);
        assert.equal(json.includes("cs_test_secret_link"), false, outcome);
        assert.equal(json.includes(scheduleId), false, outcome);
        assert.equal(json.includes("Ada Lovelace"), false, outcome);
      }

      // Missing schedule proof preserves order financialStatus=unpaid and marks requestedScheduleMatched=false.
      const unpaidNoSchedule = viewOf(makeRequest("cm.order.collect_balance", {
        status: 200,
        body: {
          outcome: "paid",
          order: { id: randomUUID(), status: "open", financialStatus: "unpaid" },
        },
      }));
      assert.deepEqual(unpaidNoSchedule.outcome, {
        ok: true,
        summary: {
          httpStatus: 200,
          resourceKind: "order",
          hasResourceId: true,
          requestedScheduleMatched: false,
          requestedOrderMatched: false,
          financialStatus: "unpaid",
          status: "paid",
        },
      });

      // P1-15: requested scheduleId and order idOrNumber binding before redaction.
      const reqSchedId = randomUUID();
      const otherSchedId = randomUUID();
      const matchedOrder = sampleOrder({ financialStatus: "paid" });

      const matchedScheduleView = viewOf(makeRequest(
        "cm.order.collect_balance",
        {
          status: 200,
          body: {
            outcome: "paid",
            schedule: { id: reqSchedId, status: "paid" },
            order: orderBrief(matchedOrder),
          },
        },
        { idOrNumber: matchedOrder.id, scheduleId: reqSchedId },
      ));
      assert.equal(
        (matchedScheduleView.outcome as { summary: { requestedScheduleMatched?: boolean } }).summary.requestedScheduleMatched,
        true,
      );
      assert.equal(
        (matchedScheduleView.outcome as { summary: { requestedOrderMatched?: boolean } }).summary.requestedOrderMatched,
        true,
      );
      assert.equal(
        (redactOutcome(matchedScheduleView.outcome) as { summary: { requestedScheduleMatched?: boolean } }).summary.requestedScheduleMatched,
        true,
      );
      assert.equal(JSON.stringify(matchedScheduleView.outcome).includes(reqSchedId), false);

      const wrongOrderView = viewOf(makeRequest(
        "cm.order.collect_balance",
        {
          status: 200,
          body: {
            outcome: "paid",
            schedule: { id: reqSchedId, status: "paid" },
            order: orderBrief(sampleOrder({ financialStatus: "paid" })),
          },
        },
        { idOrNumber: matchedOrder.id, scheduleId: reqSchedId },
      ));
      assert.equal(
        (wrongOrderView.outcome as { summary: { requestedOrderMatched?: boolean } }).summary.requestedOrderMatched,
        false,
      );
      assert.equal(
        (wrongOrderView.outcome as { summary: { requestedScheduleMatched?: boolean } }).summary.requestedScheduleMatched,
        false,
      );
      assert.equal(
        (redactOutcome(wrongOrderView.outcome) as { summary: { requestedOrderMatched?: boolean } }).summary.requestedOrderMatched,
        false,
      );

      const wrongScheduleView = viewOf(makeRequest(
        "cm.order.collect_balance",
        {
          status: 200,
          body: {
            outcome: "paid",
            schedule: { id: otherSchedId, status: "paid" },
            order: orderBrief(matchedOrder),
          },
        },
        { idOrNumber: matchedOrder.id, scheduleId: reqSchedId },
      ));
      assert.equal(
        (wrongScheduleView.outcome as { summary: { requestedScheduleMatched?: boolean } }).summary.requestedScheduleMatched,
        false,
      );
      assert.equal(
        (redactOutcome(wrongScheduleView.outcome) as { summary: { requestedScheduleMatched?: boolean } }).summary.requestedScheduleMatched,
        false,
      );

      for (const [label, body, params] of [
        ["contradictory schedule vs paymentSchedule IDs", {
          outcome: "paid",
          schedule: { id: reqSchedId, status: "paid" },
          paymentSchedule: { id: otherSchedId, status: "paid" },
          order: orderBrief(sampleOrder({ financialStatus: "paid" })),
        }, { scheduleId: reqSchedId }],
        ["contradictory schedule vs paymentSchedule statuses", {
          outcome: "paid",
          schedule: { id: reqSchedId, status: "paid" },
          paymentSchedule: { id: reqSchedId, status: "pending" },
          order: orderBrief(sampleOrder({ financialStatus: "paid" })),
        }, { scheduleId: reqSchedId }],
        ["contradictory schedule.id vs schedule.scheduleId", {
          outcome: "paid",
          schedule: { id: reqSchedId, scheduleId: otherSchedId, status: "paid" },
          order: orderBrief(sampleOrder({ financialStatus: "paid" })),
        }, { scheduleId: reqSchedId }],
        ["contradictory top-level scheduleId vs schedule.id", {
          outcome: "paid",
          scheduleId: otherSchedId,
          schedule: { id: reqSchedId, status: "paid" },
          order: orderBrief(sampleOrder({ financialStatus: "paid" })),
        }, { scheduleId: reqSchedId }],
        ["multi-schedule where requested schedule is pending while another is paid", {
          outcome: "paid",
          schedules: [
            { id: reqSchedId, status: "pending" },
            { id: otherSchedId, status: "paid" },
          ],
          order: orderBrief(sampleOrder({ financialStatus: "partially_paid" })),
        }, { scheduleId: reqSchedId }],
        ["multi-schedule where requested schedule is missing", {
          outcome: "paid",
          schedules: [{ id: otherSchedId, status: "paid" }],
          order: orderBrief(sampleOrder({ financialStatus: "paid" })),
        }, { scheduleId: reqSchedId }],
        ["schedule vs schedules status contradiction", {
          outcome: "paid",
          schedule: { id: reqSchedId, status: "paid" },
          schedules: [{ id: reqSchedId, status: "pending" }],
          order: orderBrief(sampleOrder({ financialStatus: "paid" })),
        }, { scheduleId: reqSchedId }],
        ["array-only contradiction where second schedule list omits requested schedule", {
          outcome: "paid",
          schedules: [{ id: reqSchedId, status: "paid" }],
          paymentSchedules: [{ id: otherSchedId, status: "pending" }],
          order: orderBrief(sampleOrder({ financialStatus: "partially_paid" })),
        }, { scheduleId: reqSchedId }],
        ["ambiguous multi-schedule without requested scheduleId", {
          outcome: "paid",
          schedules: [
            { id: reqSchedId, status: "paid" },
            { id: otherSchedId, status: "pending" },
          ],
          order: orderBrief(sampleOrder({ financialStatus: "partially_paid" })),
        }, {}],
      ] as const) {
        const v = viewOf(makeRequest("cm.order.collect_balance", { status: 200, body }, params));
        assert.equal(
          (v.outcome as { summary: { requestedScheduleMatched?: boolean } }).summary.requestedScheduleMatched,
          false,
          label,
        );
        assert.equal(
          (redactOutcome(v.outcome) as { summary: { requestedScheduleMatched?: boolean } }).summary.requestedScheduleMatched,
          false,
          `${label} (redacted)`,
        );
      }

      // Multi-schedule response where the requested schedule IS unambiguously paid -> requestedScheduleMatched: true.
      const multiScheduleMatched = viewOf(makeRequest(
        "cm.order.collect_balance",
        {
          status: 200,
          body: {
            outcome: "paid",
            schedules: [
              { id: reqSchedId, status: "paid" },
              { id: otherSchedId, status: "pending" },
            ],
            order: orderBrief(sampleOrder({ financialStatus: "partially_paid" })),
          },
        },
        { scheduleId: reqSchedId },
      ));
      assert.equal(
        (multiScheduleMatched.outcome as { summary: { requestedScheduleMatched?: boolean } }).summary.requestedScheduleMatched,
        true,
      );

      // High #8: unknown order.financialStatus records "unknown" (surviving redactOutcome) instead of omitting it.
      const unknownFinancial = viewOf(makeRequest("cm.order.collect_balance", {
        status: 200,
        body: {
          outcome: "paid",
          schedule: { id: randomUUID(), status: "paid" },
          order: { id: randomUUID(), status: "open", financialStatus: "CNRY66x_unknown_fin~" },
        },
      }));
      assert.equal((unknownFinancial.outcome as { summary: { financialStatus?: string } }).summary.financialStatus, "unknown");
      assert.equal((redactOutcome(unknownFinancial.outcome) as { summary: { financialStatus?: string } }).summary.financialStatus, "unknown");
      assert.equal(JSON.stringify(unknownFinancial.outcome).includes("CNRY66x"), false);
    });

    test("P1-15: validates every shared balance-collection-contract.fixtures.json case through viewOf and redactOutcome without leaking secrets", async () => {
      const { default: balanceFixtures } = await import("./balance-collection-contract.fixtures.json", { with: { type: "json" } });
      assert.ok(balanceFixtures.cases.length >= 35, "expected full balance-collection fixture corpus");
      const seenIds = new Set<string>();
      const refusedStatuses = new Set(["failed", "declined", "refused", "cancelled", "canceled", "expired"]);
      const pendingStatuses = new Set(["pending", "processing", "requires_action", "reconciling", "needs_manual_resolution", "submitted_for_settlement", "settling"]);

      for (const tc of balanceFixtures.cases as Array<{
        id: string;
        description: string;
        request?: { idOrNumber?: string; scheduleId?: string };
        expectedOutcome: "applied" | "pending" | "refused" | "uncertain" | "needs_approval";
        payload: Record<string, unknown>;
      }>) {
        assert.equal(seenIds.has(tc.id), false, `duplicate balance-collection fixture id: ${tc.id}`);
        seenIds.add(tc.id);
        const orderRef = tc.request?.idOrNumber ?? "00000000-0000-4000-8000-000000000901";
        const params: GovRequest["params"] = tc.request?.scheduleId
          ? { idOrNumber: orderRef, scheduleId: tc.request.scheduleId }
          : { idOrNumber: orderRef };
        const view = viewOf(makeRequest("cm.order.collect_balance", { status: 200, body: tc.payload }, params));
        const rawSummary = (view.outcome as { ok: true; summary: Record<string, unknown> }).summary;
        const redacted = redactOutcome(view.outcome) as { ok: true; summary: Record<string, unknown> };

        assert.deepEqual(redacted.summary, rawSummary, `${tc.id}: redactOutcome must preserve allowlisted summary`);
        assert.equal(JSON.stringify(redacted).includes("cs_test_secret"), false, `${tc.id}: must not leak paymentUrl`);
        assert.equal(JSON.stringify(redacted).includes("00000000-0000-4000-8000-000000000501"), false, `${tc.id}: must not leak scheduleId`);
        assert.equal(JSON.stringify(redacted).includes("appr_"), false, `${tc.id}: must not leak approvalId`);

        if (tc.expectedOutcome === "applied") {
          assert.equal(redacted.summary.requestedScheduleMatched, true, `${tc.id}: ${tc.description}`);
          assert.equal(redacted.summary.requestedOrderMatched, true, `${tc.id}: ${tc.description}`);
          assert.equal(redacted.summary.status, "paid", `${tc.id}: ${tc.description}`);
          assert.equal(redacted.summary.scheduleStatus, "paid", `${tc.id}: ${tc.description}`);
        } else if (tc.expectedOutcome === "needs_approval") {
          assert.equal(redacted.summary.approvalRequired, true, `${tc.id}: ${tc.description}`);
          assert.equal(redacted.summary.requestedScheduleMatched, false, `${tc.id}: ${tc.description}`);
          assert.notEqual(redacted.summary.status, "paid", `${tc.id}: must never emit paid when approval is required`);
          assert.notEqual(redacted.summary.status, "succeeded", `${tc.id}: must never emit succeeded when approval is required`);
        } else if (tc.expectedOutcome === "refused") {
          assert.equal(redacted.summary.requestedScheduleMatched, false, `${tc.id}: ${tc.description}`);
          assert.equal(refusedStatuses.has(String(redacted.summary.status)), true, `${tc.id}: expected refused status, got ${String(redacted.summary.status)}`);
        } else if (tc.expectedOutcome === "pending") {
          assert.equal(redacted.summary.requestedScheduleMatched, false, `${tc.id}: ${tc.description}`);
          assert.equal(pendingStatuses.has(String(redacted.summary.status)), true, `${tc.id}: expected pending status, got ${String(redacted.summary.status)}`);
        } else {
          assert.equal(redacted.summary.requestedScheduleMatched, false, `${tc.id}: ${tc.description}`);
          assert.equal(refusedStatuses.has(String(redacted.summary.status ?? "")), false, `${tc.id}: uncertain must not look refused`);
          assert.equal(pendingStatuses.has(String(redacted.summary.status ?? "")), false, `${tc.id}: uncertain must not look pending`);
        }
      }
    });

    test("sanitizeOutcomeSummary and redactOutcome keep only strictly allowlisted fields and strip all PII and secrets", () => {
      const sanitized = sanitizeOutcomeSummary({
        httpStatus: 200,
        resourceKind: "payment_schedule",
        hasResourceId: true,
        hasScheduleId: true,
        scheduleStatus: "PAID",
        requestedScheduleMatched: true,
        requestedOrderMatched: true,
        hasApprovalId: false,
        approvalRequired: false,
        status: "requires_action",
        financialStatus: "unpaid",
        refundLegCount: 2,
        pendingLegCount: 1,
        failedLegCount: 0,
        operation: "chargeMit",
        provider: "braintree",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "PAYMENT_FAILED",
        nextDueAt: "2026-04-01T10:15:00.000Z",
        checkoutReleased: true,
        contractValid: true,
        email: "buyer@example.com",
        note: "private note",
        once: { secret: "GC-TOP-SECRET" },
        extraField: "CNRY42x_leak~",
      });
      assert.deepEqual(sanitized, {
        httpStatus: 200,
        resourceKind: "payment_schedule",
        hasResourceId: true,
        hasScheduleId: true,
        scheduleStatus: "paid",
        requestedScheduleMatched: true,
        requestedOrderMatched: true,
        hasApprovalId: false,
        approvalRequired: false,
        status: "requires_action",
        financialStatus: "unpaid",
        refundLegCount: 2,
        pendingLegCount: 1,
        failedLegCount: 0,
        operation: "chargeMit",
        provider: "braintree",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "payment_failed",
        nextDueAt: "2026-04-01T10:15:00.000Z",
        checkoutReleased: true,
        contractValid: true,
      });

      // Mixed-case or whitespace-padded reconciliation tokens must NOT be lowercased or trimmed by sanitizeOutcomeSummary.
      assert.equal(sanitizeOutcomeSummary({
        operation: "CHARGEMIT",
        provider: "Braintree",
        resolution: "CONFIRM",
        state: "CONFIRMED",
        resolutionStatus: "RESOLVED",
        providerStatus: " paid ",
        nextDueAt: " 2026-04-01T10:15:00.000Z ",
      }), undefined);

      // Invalid values in allowlisted keys are dropped cleanly.
      assert.equal(sanitizeOutcomeSummary({
        httpStatus: 999,
        resourceKind: "buyer@example.com",
        hasResourceId: "yes",
        hasScheduleId: "true",
        requestedScheduleMatched: "true",
        scheduleStatus: "CNRY3x_raw~",
        operation: "CNRY4x_raw~",
        provider: "CNRY5x_provider_raw~",
        status: "CNRY1x_raw~",
        financialStatus: "arbitrary",
        refundLegCount: -1,
        pendingLegCount: 1.5,
        failedLegCount: "0",
        providerStatus: "CNRY2x_raw~",
        nextDueAt: "not-a-timestamp",
        checkoutReleased: "true",
        contractValid: "true",
      }), undefined);

      // redactOutcome preserves sanitized summary including payment_schedule proof only when ok === true.
      assert.deepEqual(redactOutcome({
        ok: true,
        summary: {
          httpStatus: 200,
          resourceKind: "payment_schedule",
          hasResourceId: true,
          hasScheduleId: true,
          scheduleStatus: "paid",
          requestedScheduleMatched: true,
          financialStatus: "partially_paid",
          status: "paid",
          contractValid: true,
          email: "buyer@example.com",
          note: "Ada Lovelace",
          once: { code: "GC-SECRET" },
        },
        detail: { raw: "must be wiped" },
      }), {
        ok: true,
        summary: {
          httpStatus: 200,
          resourceKind: "payment_schedule",
          hasResourceId: true,
          hasScheduleId: true,
          scheduleStatus: "paid",
          requestedScheduleMatched: true,
          financialStatus: "partially_paid",
          status: "paid",
          contractValid: true,
        },
        detail: null,
      });

      assert.deepEqual(redactOutcome({
        ok: false,
        code: "provider_declined",
        summary: { httpStatus: 200, status: "succeeded" },
      }), {
        ok: false,
        code: "provider_declined",
        summary: null,
      });
    });
  });
});
