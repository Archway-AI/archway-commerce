// GET /admin/v1/me: verifies a staff/owner/agent key or shared admin token and returns principal id, name, role and org.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import pg from "pg";
import { adminDepsFromEnv, adminRoutes } from "./routes.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { orgs, shops } from "../db/schema.ts";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { createKey, revokeKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp, createShopApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";

const TOKEN = "me-endpoint-admin-token-for-tests";

describe("GET /admin/v1/me", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let restoreLog: () => void;

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("adminme");
  });

  after(async () => {
    restoreLog();
    await t.drop();
  });

  test("returns principal id, name, role and org for owner, staff and agent keys, and 401 for revoked or unknown keys", async () => {
    const shop = await seedShop(t.db, { stockA: 2 });
    const app = await createApp(t.db, fakeDeps(new FakeStripe()), {
      admin: adminDepsFromEnv({ ARCHWAY_ADMIN_TOKEN: TOKEN, ARCHWAY_ADMIN_TOKEN_ORG: shop.orgId }),
      outbox: outboxDepsFromEnv({}),
      email: emailDepsFromEnv({}),
    });

    const owner = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Olive Owner" });
    const staff = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Sam Staff" });
    const agent = await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Ops Bot", onBehalfOf: staff.id });

    // Owner key
    const ownerRes = await app.request("/admin/v1/me", { headers: { authorization: `Bearer ${owner.key}` } });
    assert.equal(ownerRes.status, 200);
    assert.equal(ownerRes.headers.get("cache-control"), "no-store");
    assert.equal(ownerRes.headers.get("x-content-type-options"), "nosniff");
    const ownerBody = (await ownerRes.json()) as Record<string, unknown>;
    assert.equal(ownerBody.id, owner.id);
    assert.equal(ownerBody.name, "Olive Owner");
    assert.equal(ownerBody.kind, "person");
    assert.equal(ownerBody.role, "owner");
    assert.equal(ownerBody.orgId, shop.orgId);
    assert.equal(ownerBody.sharedToken, false);
    // `name` is the organization's name from the orgs table and `shopName` the store's: they differ in the seed, so a read that mixed them up fails here.
    assert.deepEqual(ownerBody.org, { id: shop.orgId, name: "Test org", shopName: "Test shop", currency: "CAD", timezone: "UTC" });

    // Staff key
    const staffRes = await app.request("/admin/v1/me", { headers: { authorization: `Bearer ${staff.key}` } });
    assert.equal(staffRes.status, 200);
    const staffBody = (await staffRes.json()) as Record<string, unknown>;
    assert.equal(staffBody.id, staff.id);
    assert.equal(staffBody.name, "Sam Staff");
    assert.equal(staffBody.role, "staff");
    assert.equal(staffBody.orgId, shop.orgId);
    assert.deepEqual(staffBody.org, { id: shop.orgId, name: "Test org", shopName: "Test shop", currency: "CAD", timezone: "UTC" });

    // Agent key
    const agentRes = await app.request("/admin/v1/me", { headers: { authorization: `Bearer ${agent.key}` } });
    assert.equal(agentRes.status, 200);
    const agentBody = (await agentRes.json()) as Record<string, unknown>;
    assert.equal(agentBody.id, agent.id);
    assert.equal(agentBody.name, "Ops Bot");
    assert.equal(agentBody.kind, "agent");
    assert.equal(agentBody.role, "agent");
    assert.equal(agentBody.onBehalfOf, staff.id);
    assert.equal(agentBody.orgId, shop.orgId);
    assert.deepEqual(agentBody.org, { id: shop.orgId, name: "Test org", shopName: "Test shop", currency: "CAD", timezone: "UTC" });

    // The shared admin token is bound to one shop: /me reports that shop, as staff; ?orgId= may only repeat it.
    const sharedNoOrg = await app.request("/admin/v1/me", { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(sharedNoOrg.status, 200);
    const sharedNoOrgBody = (await sharedNoOrg.json()) as Record<string, unknown>;
    assert.equal(sharedNoOrgBody.id, "admin-token");
    assert.equal(sharedNoOrgBody.role, "staff");
    assert.equal(sharedNoOrgBody.sharedToken, true);
    assert.deepEqual(sharedNoOrgBody.org, { id: shop.orgId, name: "Test org", shopName: "Test shop", currency: "CAD", timezone: "UTC" });

    const sharedWithOrg = await app.request(`/admin/v1/me?orgId=${shop.orgId}`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(sharedWithOrg.status, 200);
    assert.equal(((await sharedWithOrg.json()) as Record<string, unknown>).orgId, shop.orgId);

    const sharedOtherOrg = await app.request("/admin/v1/me?orgId=00000000-0000-4000-8000-0000000000ff", { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(sharedOtherOrg.status, 401);

    const sharedBadOrg = await app.request("/admin/v1/me?orgId=not-a-uuid", { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(sharedBadOrg.status, 400);

    // A shared token bound to no shop authenticates nothing, /me included.
    const unbound = await createApp(t.db, fakeDeps(new FakeStripe()), { admin: adminDepsFromEnv({ ARCHWAY_ADMIN_TOKEN: TOKEN }), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}) });
    assert.equal((await unbound.request("/admin/v1/me", { headers: { authorization: `Bearer ${TOKEN}` } })).status, 401);

    // Missing / bogus auth -> 401
    assert.equal((await app.request("/admin/v1/me")).status, 401);
    assert.equal((await app.request("/admin/v1/me", { headers: { authorization: `Bearer cmk_${"x".repeat(43)}` } })).status, 401);
    assert.equal((await app.request("/admin/v1/me", { headers: { authorization: "Bearer wrong" } })).status, 401);

    // Revoking staff revokes both staff and agent
    await revokeKey(t.db, shop.orgId, staff.id);
    assert.equal((await app.request("/admin/v1/me", { headers: { authorization: `Bearer ${staff.key}` } })).status, 401);
    assert.equal((await app.request("/admin/v1/me", { headers: { authorization: `Bearer ${agent.key}` } })).status, 401);
  });

  test("org.name is the organization's name and org.shopName the store's, and each follows its own row", async () => {
    const shop = await seedShop(t.db, { stockA: 2 });
    const app = await createApp(t.db, fakeDeps(new FakeStripe()), { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}) });
    const owner = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Olive Owner" });
    const orgOf = async () => ((await (await app.request("/admin/v1/me", { headers: { authorization: `Bearer ${owner.key}` } })).json()) as { org: { name: string; shopName?: string } }).org;

    await t.db.update(orgs).set({ name: "Harbor Group" }).where(eq(orgs.id, shop.orgId));
    await t.db.update(shops).set({ name: "Harbor Goods" }).where(eq(shops.orgId, shop.orgId));
    const renamed = await orgOf();
    assert.equal(renamed.name, "Harbor Group");
    assert.equal(renamed.shopName, "Harbor Goods");

    // Renaming the store leaves the organization's name alone.
    await t.db.update(shops).set({ name: "Harbor Outlet" }).where(eq(shops.orgId, shop.orgId));
    const storeRenamed = await orgOf();
    assert.equal(storeRenamed.name, "Harbor Group");
    assert.equal(storeRenamed.shopName, "Harbor Outlet");
  });

  test("reports when the key expires, so a session made from it can end then; a key without an expiry reports null", async () => {
    const shop = await seedShop(t.db, { stockA: 2 });
    const app = await createApp(t.db, fakeDeps(new FakeStripe()), { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}) });
    const expiresAt = new Date(Date.now() + 3_600_000);
    const short = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Short", expiresAt });
    const lasting = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Lasting" });
    const me = async (key: string) => (await (await app.request("/admin/v1/me", { headers: { authorization: `Bearer ${key}` } })).json()) as Record<string, unknown>;
    assert.equal((await me(short.key)).expiresAt, expiresAt.toISOString());
    assert.equal((await me(lasting.key)).expiresAt, null);
  });

  test("throttles repeated failed bearer auth attempts per socket IP even when TRUST_PROXY is unset", async () => {
    const shop = await seedShop(t.db, { stockA: 1 });
    const owner = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Limit Owner" });

    for (const [label, app] of [
      ["createApp", await createApp(t.db, fakeDeps(new FakeStripe()), { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}) })],
      ["createShopApp", await createShopApp(t.db, { env: {} })],
    ] as const) {
      const attackerIp = label === "createApp" ? "203.0.113.10" : "203.0.113.11";
      const bystanderIp = label === "createApp" ? "203.0.113.20" : "203.0.113.21";
      const probe = (ip: string, key: string) => app.request("/admin/v1/me", {
        headers: { authorization: `Bearer ${key}` },
      }, { incoming: { socket: { remoteAddress: ip } } });

      for (let i = 0; i < 30; i++) {
        const res = await probe(attackerIp, `cmk_${"z".repeat(43)}`);
        assert.equal(res.status, 401, `${label} attempt ${i + 1}`);
      }
      const blocked = await probe(attackerIp, `cmk_${"z".repeat(43)}`);
      assert.equal(blocked.status, 429, `${label} 31st attempt must throttle`);
      assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
      assert.equal(blocked.headers.get("cache-control"), "no-store");

      // Another client IP with a valid owner key is unaffected and receives Cache-Control: no-store.
      const ok = await probe(bystanderIp, owner.key);
      assert.equal(ok.status, 200, `${label} bystander`);
      assert.equal(ok.headers.get("cache-control"), "no-store");
    }
  });

  test("counts and throttles HEAD /admin/v1/me failed auth probes identically to GET", async () => {
    const shop = await seedShop(t.db, { stockA: 1 });
    const owner = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Head Limit Owner" });

    for (const [label, app] of [
      ["createApp", await createApp(t.db, fakeDeps(new FakeStripe()), { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}) })],
      ["createShopApp", await createShopApp(t.db, { env: {} })],
    ] as const) {
      const attackerIp = label === "createApp" ? "203.0.113.30" : "203.0.113.31";
      const bystanderIp = label === "createApp" ? "203.0.113.40" : "203.0.113.41";
      const probe = (method: "HEAD" | "GET", ip: string, key: string) => app.request("/admin/v1/me", {
        method,
        headers: { authorization: `Bearer ${key}` },
      }, { incoming: { socket: { remoteAddress: ip } } });

      for (let i = 0; i < 30; i++) {
        const res = await probe("HEAD", attackerIp, `cmk_${"y".repeat(43)}`);
        assert.equal(res.status, 401, `${label} HEAD attempt ${i + 1}`);
      }
      const blockedHead = await probe("HEAD", attackerIp, `cmk_${"y".repeat(43)}`);
      assert.equal(blockedHead.status, 429, `${label} 31st HEAD attempt must throttle`);
      assert.ok(Number(blockedHead.headers.get("retry-after")) >= 1);
      assert.equal(blockedHead.headers.get("cache-control"), "no-store");

      const blockedGet = await probe("GET", attackerIp, owner.key);
      assert.equal(blockedGet.status, 429, `${label} GET from throttled IP must share the same bucket`);
      assert.ok(Number(blockedGet.headers.get("retry-after")) >= 1);

      const ok = await probe("GET", bystanderIp, owner.key);
      assert.equal(ok.status, 200, `${label} bystander`);
    }
  });

  test("batches shops, orgs, and key expiry in one read-only transaction under forced tenant RLS with zero client overlap", async (ctx) => {
    const { admin, app: restricted } = await restrictedTestDatabase(ctx, "me_ro_tx");
    const rShop = await seedShop(admin.db, { stockA: 1 });
    const expiresAt = new Date(Date.now() + 3_600_000);
    const owner = await createKey(admin.db, { orgId: rShop.orgId, kind: "person", role: "owner", display: "RO Me Owner", expiresAt });
    const rApp = adminRoutes(restricted.db, {});

    const active = new WeakMap<pg.Client, number>();
    let overlaps = 0;
    let readTxs = 0;
    const original = pg.Client.prototype.query;
    pg.Client.prototype.query = new Proxy(original, {
      apply(query, client: pg.Client, args) {
        const text = typeof args[0] === "string" ? args[0] : args[0]?.text ?? "";
        if (/^begin\s+read only/i.test(text)) readTxs++;
        const pending = active.get(client) ?? 0;
        if (pending) overlaps++;
        active.set(client, pending + 1);
        const done = () => active.set(client, active.get(client)! - 1);
        const cb = args.at(-1);
        if (typeof cb === "function") args[args.length - 1] = (...v: unknown[]) => { done(); return cb(...v); };
        const res = Reflect.apply(query, client, args);
        if (res instanceof Promise) res.then(done, done);
        return res;
      },
    });
    try {
      const res = await rApp.request("/admin/v1/me", { headers: { authorization: `Bearer ${owner.key}` } });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { org: { id: string; name: string; shopName: string; timezone: string }; expiresAt: string };
      assert.equal(body.org.id, rShop.orgId);
      assert.equal(body.org.name, "Test org");
      assert.equal(body.org.shopName, "Test shop");
      assert.equal(body.org.timezone, "UTC");
      assert.equal(body.expiresAt, expiresAt.toISOString());
      assert.equal(overlaps, 0);
      assert.equal(readTxs, 1);
    } finally {
      pg.Client.prototype.query = original;
    }
  });
});
