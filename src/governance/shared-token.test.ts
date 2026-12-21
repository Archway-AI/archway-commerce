// H3 (SECURITY-REVIEW.md): the shared ARCHWAY_ADMIN_TOKEN is bound to one configured shop, reads only unless writes are configured, never
// approves, and is no way into the orders pages. Real Postgres, real HTTP routes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { govRequests } from "../db/schema.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { createKey } from "./keys.ts";

const TOKEN = "shared-token-for-h3-tests";
type Json = Record<string, any>;

describe("the shared admin token (H3)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("sharedtoken"); });
  after(async () => { await t.drop(); });

  async function world(env: Record<string, string> = {}) {
    const a = await seedShop(t.db);
    const b = await seedShop(t.db);
    const staffA = await createKey(t.db, { orgId: a.orgId, kind: "person", role: "staff", display: "Sam" });
    const ownerA = await createKey(t.db, { orgId: a.orgId, kind: "person", role: "owner", display: "Olive" });
    const admin = adminDepsFromEnv({ ARCHWAY_ADMIN_TOKEN: TOKEN, ...(env.bound === "none" ? {} : { ARCHWAY_ADMIN_TOKEN_ORG: a.orgId }), ...(env.writes ? { ARCHWAY_ADMIN_TOKEN_WRITES: "1" } : {}) });
    const app = await createApp(t.db, fakeDeps(new FakeStripe()), { admin, outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}) });
    const call = async (method: string, orgId: string, path: string, bearer: string, body?: unknown) => {
      const res = await app.request(`/admin/v1/orgs/${orgId}${path}`, { method, headers: { authorization: `Bearer ${bearer}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, json: (await res.json().catch(() => ({}))) as Json };
    };
    return { a, b, staffA, ownerA, call };
  }

  test("it reads the one shop it is bound to and no other", async () => {
    const w = await world();
    assert.equal((await w.call("GET", w.a.orgId, "/orders", TOKEN)).status, 200);
    assert.equal((await w.call("GET", w.b.orgId, "/orders", TOKEN)).status, 401, "another shop's orders are not its to read");
    assert.equal((await w.call("GET", w.b.orgId, "/approvals", TOKEN)).status, 401);
  });

  test("with no shop configured it is refused everywhere: the shop is never guessed", async () => {
    const w = await world({ bound: "none" });
    assert.equal((await w.call("GET", w.a.orgId, "/orders", TOKEN)).status, 401);
    assert.equal((await w.call("GET", w.b.orgId, "/orders", TOKEN)).status, 401);
  });

  test("it does not write unless writes are configured, and a refused write leaves no request behind", async () => {
    const w = await world();
    const r = await w.call("POST", w.a.orgId, "/products", TOKEN, { title: "Cap", handle: `cap-${randomUUID().slice(0, 6)}` });
    assert.deepEqual([r.status, r.json.code], [403, "shared_token_refused"], JSON.stringify(r.json));
    assert.equal((await t.db.select().from(govRequests).where(eq(govRequests.orgId, w.a.orgId))).length, 0);
  });

  test("with writes configured it writes in its own shop as staff, so a level 1 action waits for a person, and still never approves", async () => {
    const w = await world({ writes: "1" });
    const made = await w.call("POST", w.a.orgId, "/products", TOKEN, { title: "Cap", handle: `cap-${randomUUID().slice(0, 6)}` });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const del = await w.call("DELETE", w.a.orgId, `/products/${made.json.id}?expectedVersion=${made.json.version}`, TOKEN);
    assert.equal(del.status, 202, "the shared token is not an owner: it cannot approve its own request");
    for (const verdict of ["approve", "reject", "execute"]) {
      const r = await w.call("POST", w.a.orgId, `/approvals/${del.json.requestId}/${verdict}`, TOKEN, {});
      assert.deepEqual([r.status, r.json.code], [403, "shared_token_refused"], verdict);
    }
    const approved = await w.call("POST", w.a.orgId, `/approvals/${del.json.requestId}/approve`, w.ownerA.key, {});
    assert.equal(approved.status, 200, "a person's key still decides");
    assert.equal((await w.call("POST", w.b.orgId, "/products", TOKEN, { title: "X", handle: "x-other" })).status, 401, "writes stay inside the bound shop");
  });

  test("configuring writes without a shop stops startup", () => {
    assert.throws(() => adminDepsFromEnv({ ARCHWAY_ADMIN_TOKEN: TOKEN, ARCHWAY_ADMIN_TOKEN_WRITES: "1" }), /ARCHWAY_ADMIN_TOKEN_ORG/);
    assert.throws(() => adminDepsFromEnv({ ARCHWAY_ADMIN_TOKEN: TOKEN, ARCHWAY_ADMIN_TOKEN_ORG: "not-a-uuid" }), /ARCHWAY_ADMIN_TOKEN_ORG/);
  });

  test("a person's key keeps working for its own shop only", async () => {
    const w = await world();
    assert.equal((await w.call("GET", w.a.orgId, "/orders", w.staffA.key)).status, 200);
    assert.equal((await w.call("GET", w.b.orgId, "/orders", w.staffA.key)).status, 401);
  });
});
