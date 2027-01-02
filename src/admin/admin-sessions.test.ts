// An Admin session (a person's key plus a session id, sent as x-archway-admin-session) ends at sign-out: the engine refuses that session id from
// then on, and nothing else (the person's other sessions, the key used directly, another key).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq, sql } from "drizzle-orm";
import { shops } from "../db/schema.ts";
import { adminDepsFromEnv } from "./routes.ts";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";

const HEADER = "x-archway-admin-session";
const sid = () => randomBytes(16).toString("base64url");
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

describe("Admin session sign-out", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let restoreLog: () => void;

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("adminsessions");
  });

  after(async () => {
    restoreLog();
    await t.drop();
  });

  const setup = async () => {
    const shop = await seedShop(t.db, { stockA: 1 });
    const app = await createApp(t.db, fakeDeps(new FakeStripe()), { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}) });
    const person = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Olive Owner" });
    const other = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Sam Staff" });
    const call = (key: string, path: string, session?: string, init: { method?: string; body?: unknown } = {}) =>
      app.request(path, {
        method: init.method ?? "GET",
        headers: { authorization: `Bearer ${key}`, ...(session !== undefined ? { [HEADER]: session } : {}), ...(init.body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
    const org = `/admin/v1/orgs/${shop.orgId}`;
    const signOut = (key: string, session: string | undefined, expiresAt: unknown) => call(key, `${org}/session/sign-out`, session, { method: "POST", body: { expiresAt } });
    const rows = async () => (await t.db.execute(sql`select session_id, principal_id, expires_at from base.cm__admin_session_revocations where org_id = ${shop.orgId} order by session_id`)).rows as { session_id: string; principal_id: string; expires_at: Date }[];
    return { shop, person, other, call, org, signOut, rows };
  };

  test("a session id used again after sign-out is refused; the person's other session, the key alone and another key are not", async () => {
    const { person, other, call, org, signOut, rows } = await setup();
    const ended = sid();
    const live = sid();

    assert.equal((await call(person.key, `${org}/session`, ended)).status, 204);
    assert.equal((await call(person.key, `${org}/orders`, ended)).status, 200);
    assert.equal((await signOut(person.key, ended, Date.now() + 12 * HOUR)).status, 204);

    for (const path of [`${org}/session`, `${org}/orders`]) {
      const refused = await call(person.key, path, ended);
      assert.equal(refused.status, 401, path);
      assert.equal(refused.headers.get("www-authenticate"), "Bearer");
      const body = (await refused.json()) as { error: string; userErrors: unknown };
      assert.equal(body.error, "session_signed_out");
      assert.deepEqual(body.userErrors, [{ field: null, message: "This Admin session was signed out. Sign in again.", code: "SESSION_SIGNED_OUT" }]);
    }

    assert.equal((await call(person.key, `${org}/session`, live)).status, 204);
    assert.equal((await call(person.key, `${org}/orders`, live)).status, 200);
    assert.equal((await call(person.key, `${org}/orders`)).status, 200);
    assert.equal((await call(other.key, `${org}/orders`)).status, 200);
    assert.equal((await call(other.key, `${org}/orders`, sid())).status, 200);

    const stored = await rows();
    assert.equal(stored.length, 1);
    assert.equal(stored[0]!.session_id, ended);
    assert.equal(stored[0]!.principal_id, person.id);
  });

  test("the actor is the same person with and without a session id", async () => {
    const { person, call } = await setup();
    const plain = (await (await call(person.key, "/admin/v1/me")).json()) as { id: string; role: string };
    const withSession = (await (await call(person.key, "/admin/v1/me", sid())).json()) as { id: string; role: string };
    assert.equal(plain.id, person.id);
    assert.equal(withSession.id, person.id);
    assert.equal(withSession.role, plain.role);
  });

  test("signing out twice is harmless: the second is refused as already ended and one row stays", async () => {
    const { person, call, org, signOut, rows } = await setup();
    const s = sid();
    assert.equal((await signOut(person.key, s, Date.now() + HOUR)).status, 204);
    assert.equal((await signOut(person.key, s, Date.now() + HOUR)).status, 401);
    assert.equal((await call(person.key, `${org}/session`, s)).status, 401);
    assert.equal((await rows()).length, 1);
  });

  test("a sign-out deletes the shop's expired rows; an expiry in the past stores nothing", async () => {
    const { shop, person, signOut, rows } = await setup();
    const stale = sid();
    await t.db.execute(sql`insert into base.cm__admin_session_revocations (org_id, session_id, principal_id, actor_id, expires_at) values (${shop.orgId}, ${stale}, ${person.id}, ${person.id}, now() - interval '1 minute')`);

    assert.equal((await signOut(person.key, sid(), Date.now() - 1000)).status, 204);
    assert.deepEqual((await rows()).map((r) => r.session_id), [stale]);

    const fresh = sid();
    assert.equal((await signOut(person.key, fresh, Date.now() + HOUR)).status, 204);
    assert.deepEqual((await rows()).map((r) => r.session_id), [fresh]);
  });

  test("bad requests: expiry too far ahead or not an integer, no session id, a malformed session id", async () => {
    const { person, call, org, signOut, rows } = await setup();
    assert.equal((await signOut(person.key, sid(), Date.now() + 12 * HOUR + 6 * MINUTE)).status, 400);
    assert.equal((await signOut(person.key, sid(), "soon")).status, 400);
    assert.equal((await signOut(person.key, sid(), 1.5)).status, 400);
    assert.equal((await signOut(person.key, undefined, Date.now() + HOUR)).status, 400);
    assert.equal((await call(person.key, `${org}/session`)).status, 400);
    assert.equal((await call(person.key, `${org}/session`, "short")).status, 401);
    assert.equal((await call(person.key, `${org}/orders`, "not a session id!!")).status, 401);
    assert.equal((await rows()).length, 0);
  });
  test("an expiry the length of a whole Admin session is accepted and stored", async () => {
    const { person, signOut, rows } = await setup();
    const s = sid();
    assert.equal((await signOut(person.key, s, Date.now() + 12 * HOUR)).status, 204);
    assert.deepEqual((await rows()).map((r) => r.session_id), [s]);
  });

  test("a key with 200 live sign-outs is refused with 429 and stores nothing; another key of the same person still signs out", async () => {
    const { shop, person, signOut, rows } = await setup();
    await t.db.execute(sql`insert into base.cm__admin_session_revocations (org_id, session_id, principal_id, actor_id, expires_at)
      select ${shop.orgId}, 'cap' || lpad(i::text, 20, '0'), ${person.id}, ${person.id}, now() + interval '1 hour' from generate_series(1, 200) i`);
    const refusedSession = sid();
    const refused = await signOut(person.key, refusedSession, Date.now() + HOUR);
    assert.equal(refused.status, 429);
    const body = (await refused.json()) as { userErrors: { message: string }[] };
    assert.match(body.userErrors[0]!.message, /200 signed-out Admin sessions/);
    assert.equal((await rows()).some((r) => r.session_id === refusedSession), false);

    const second = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Olive on her laptop", principalOf: person.id });
    const s = sid();
    assert.equal((await signOut(second.key, s, Date.now() + HOUR)).status, 204);
    assert.equal((await rows()).some((r) => r.session_id === s), true);
  });

  test("a backlog of 5,000 expired rows, one of them locked elsewhere, does not slow or fail a sign-out; at most 100 go per sign-out", async () => {
    const { shop, person, signOut, rows } = await setup();
    await t.db.execute(sql`insert into base.cm__admin_session_revocations (org_id, session_id, principal_id, actor_id, expires_at)
      select ${shop.orgId}, 'old' || lpad(i::text, 20, '0'), ${person.id}, ${person.id}, now() - interval '1 day' + i * interval '1 second' from generate_series(1, 5000) i`);
    const oldest = "old" + "1".padStart(20, "0");
    const holder = await t.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from base.cm__admin_session_revocations where org_id = $1 and session_id = $2 for update", [shop.orgId, oldest]);
      const s = sid();
      const started = Date.now();
      assert.equal((await signOut(person.key, s, Date.now() + HOUR)).status, 204);
      assert.ok(Date.now() - started < 5000, `sign-out took ${Date.now() - started} ms`);
      const left = await rows();
      assert.equal(left.some((r) => r.session_id === s), true);
      const expired = left.filter((r) => r.session_id.startsWith("old"));
      assert.ok(expired.length >= 4900 && expired.length < 5000, `${expired.length} expired rows left`);
      assert.equal(expired.some((r) => r.session_id === oldest), true);
    } finally {
      await holder.query("rollback");
      holder.release();
    }
  });

  test("GET /session returns 204 with X-Archway-Shop-Timezone defaulting to UTC and following shops.ianaTimezone", async () => {
    const { shop, person, call, org } = await setup();
    const s = sid();

    const defaultRes = await call(person.key, `${org}/session`, s);
    assert.equal(defaultRes.status, 204);
    assert.equal(defaultRes.headers.get("x-archway-shop-timezone"), "UTC");

    await t.db.update(shops).set({ ianaTimezone: "America/Toronto" }).where(eq(shops.orgId, shop.orgId));
    const updatedRes = await call(person.key, `${org}/session`, s);
    assert.equal(updatedRes.status, 204);
    assert.equal(updatedRes.headers.get("x-archway-shop-timezone"), "America/Toronto");
  });
});
