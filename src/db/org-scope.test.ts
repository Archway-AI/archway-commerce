// withOrg and bindOrg bind app.org_id for every statement sent through a createDb pool, under a NOSUPERUSER NOBYPASSRLS role, transaction-locally
// (a pooled connection never carries an org into the next statement). Setup and assertions run on the admin role.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { test } from "node:test";
import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import pg from "pg";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { createDb, withTx } from "./client.ts";
import { assertTenantRlsPosture, bindOrg, orgInScope, orgScope, withOrg, withTransactionSetup } from "./org-scope.ts";
import { isPolicyViolation, restrictedTestDatabase } from "./rls-test-support.ts";
import { products } from "./schema.ts";

const handles = (rows: { handle: string }[]) => rows.map((r) => r.handle).sort();

test("a bare statement inside withOrg sees its org only; outside any org it sees nothing", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "orgscope_bare", { max: 1 });
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);
  await admin.db.update(products).set({ handle: "tee-b" }).where(eq(products.orgId, b.orgId));

  assert.deepEqual(handles(await withOrg(a.orgId, () => app.db.select({ handle: products.handle }).from(products))), ["tee"]);
  assert.deepEqual(handles(await withOrg(b.orgId, () => app.db.select({ handle: products.handle }).from(products))), ["tee-b"]);
  // The org was bound for that one statement's transaction: the same (only) pooled connection carries nothing into the next one.
  assert.deepEqual(await app.db.select({ handle: products.handle }).from(products), []);
  const { rows } = await app.pool.query("select current_setting('app.org_id', true) as org");
  assert.ok(rows[0].org === null || rows[0].org === "");
  // pool.query binds as drizzle does.
  const raw = await withOrg(a.orgId, () => app.pool.query("select handle from base.cm__products"));
  assert.deepEqual(handles(raw.rows), ["tee"]);
});

test("a write inside withOrg can touch only its org, and a failed statement leaves the connection clean", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "orgscope_write", { max: 1 });
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);
  const insertFor = (orgId: string) => app.db.insert(products).values({ orgId, id: randomUUIDv7(), legacyId: 900n, handle: `new-${orgId.slice(0, 4)}`, title: "New" });

  await withOrg(a.orgId, () => insertFor(a.orgId));
  await assert.rejects(withOrg(a.orgId, () => insertFor(b.orgId)), (e: Error) => isPolicyViolation(e.cause));
  // The rolled-back statement released a usable connection with no transaction left open.
  assert.deepEqual(handles(await withOrg(a.orgId, () => app.db.select({ handle: products.handle }).from(products))).length, 2);
  const updated = await withOrg(a.orgId, () => app.db.update(products).set({ title: "Changed" }).returning({ orgId: products.orgId }));
  assert.deepEqual(new Set(updated.map((r) => r.orgId)), new Set([a.orgId]));
  const [untouched] = await admin.db.select({ title: products.title }).from(products).where(eq(products.orgId, b.orgId));
  assert.equal(untouched.title, "Tee");
});

test("an owner query timeout inside withOrg cannot shorten the next query's timeout", async (t) => {
  const admin = await testDatabase("orgscope_timeout");
  const { pool } = createDb(admin.url, 1);
  t.after(async () => { await pool.end(); await admin.drop(); });

  await withOrg(randomUUIDv7(), async () => {
    const session = async () => (await pool.query("select pg_backend_pid() as pid, current_setting('statement_timeout') as timeout")).rows[0];
    const before = await session();
    await pool.query("set statement_timeout = '250ms'");
    await assert.rejects(pool.query("select pg_sleep(1)"), { code: "57014" });
    const after = await session();
    assert.equal((await pool.query("select pg_sleep(0.5), 42 as answer")).rows[0].answer, 42);
    assert.notEqual(after.pid, before.pid);
    assert.equal(after.timeout, before.timeout);

    await assert.rejects(pool.query("select 1/0"), { code: "22012" });
    assert.notEqual((await session()).pid, after.pid);
  });
});

for (const failure of ["statement", "commit"]) {
  test(`a failed ${failure} on a bound restricted connection reuses the same backend with no org`, async (t) => {
    const { admin, app: { pool } } = await restrictedTestDatabase(t, `orgscope_${failure}`, { max: 1 });
    const { orgId } = await seedShop(admin.db);
    const session = async () => (await pool.query("select pg_backend_pid() as pid, current_setting('app.org_id', true) as org")).rows[0];
    const before = await withOrg(orgId, session);
    assert.equal(before.org, orgId);
    if (failure === "commit") {
      await assert.rejects(withOrg(orgId, () => pool.query(`
        create temp table deferred_check (id integer unique deferrable initially deferred);
        insert into deferred_check values (1), (1)`)), { code: "23505" });
    } else {
      await assert.rejects(withOrg(orgId, () => pool.query("select 1/0")), { code: "22012" });
    }
    const after = await session();
    assert.equal(after.pid, before.pid);
    assert.ok(after.org === null || after.org === "");
  });
}

// pg-pool's own query fails the statement and discards the client when the checked-out client emits 'error'; a bound statement must too.
const faults = {
  "client error event": (client: pg.Client) => client.emit("error", Object.assign(new Error("synthetic client event"), { code: "LANE_EVENT" })),
  "connection error event": (client: pg.Client) =>
    (client as unknown as { connection: pg.Connection }).connection.emit("error", Object.assign(new Error("synthetic socket error"), { code: "LANE_EVENT" })),
  "terminated backend": async (_client: pg.Client, pid: number, admin: pg.Pool) => { await admin.query("select pg_terminate_backend($1)", [pid]); },
};
const faultCodes: Record<keyof typeof faults, string> = { "client error event": "LANE_EVENT", "connection error event": "LANE_EVENT", "terminated backend": "57P01" };

for (const login of ["owner", "restricted"] as const) {
  for (const max of [1, 2]) {
    test(`a fault on a busy ${login} connection inside withOrg (pool of ${max}) fails the statement and leaves no session state`, async (t) => {
      let admin: pg.Pool;
      let pool: pg.Pool;
      let orgId: string;
      if (login === "owner") {
        const db = await testDatabase(`orgscope_fault_o${max}`);
        ({ pool } = createDb(db.url, max));
        t.after(async () => { await pool.end(); await db.drop(); });
        admin = db.pool;
        orgId = randomUUIDv7();
      } else {
        const db = await restrictedTestDatabase(t, `orgscope_fault_r${max}`, { max });
        ({ pool } = db.app);
        admin = db.admin.pool;
        ({ orgId } = await seedShop(db.admin.db));
      }
      // At two connections, hold the spare so a client that went back to the pool would serve the next statement.
      const spare = max === 2 ? await pool.connect() : undefined;
      let busy: pg.Client | undefined;
      pool.on("acquire", (client) => { busy = client; });
      const session = async () =>
        (await pool.query("select pg_backend_pid() as pid, current_setting('statement_timeout') as timeout, current_setting('app.org_id', true) as org")).rows[0];

      try {
        for (const [name, fault] of Object.entries(faults) as [keyof typeof faults, (typeof faults)[keyof typeof faults]][]) {
          await withOrg(orgId, async () => {
            const before = await session();
            await pool.query("set statement_timeout = '700ms'");
            const sleeping = pool.query("select pg_sleep(0.4), 42 as answer");
            // The fault can fail it before assert.rejects below attaches (the server error may beat the admin's reply): handled from the start.
            sleeping.catch(() => {});
            for (let i = 0; ; i++) {
              const { rows } = await admin.query("select wait_event from pg_stat_activity where pid = $1", [before.pid]);
              if (rows[0]?.wait_event === "PgSleep") break;
              assert.ok(i < 200, `${name}: the statement never started sleeping`);
              await new Promise((r) => setTimeout(r, 5));
            }
            await fault(busy!, before.pid, admin);
            await assert.rejects(sleeping, { code: faultCodes[name] }, name);
            const after = await session();
            assert.notEqual(after.pid, before.pid, name);
            assert.equal(after.timeout, before.timeout, name);
            assert.equal(after.org, login === "owner" ? before.org : orgId, name);
            assert.equal((await pool.query("select pg_sleep(1), 42 as answer")).rows[0].answer, 42, name);
          });
          const { org } = await session();
          assert.ok(org === null || org === "", name);
        }
      } finally {
        spare?.release();
      }
    });
  }
}

test("a transaction started inside withOrg binds the org after BEGIN; an explicit orgId wins", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "orgscope_tx", { max: 1 });
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);
  const seen = (orgId?: string) => withTx(app.db, async (tx) =>
    (await tx.execute<{ org: string }>(sql`select org_id::text as org from base.cm__products`)).rows.map((r) => r.org), orgId ? { orgId } : undefined);

  assert.deepEqual(await withOrg(a.orgId, () => seen()), [a.orgId]);
  assert.deepEqual(await withOrg(a.orgId, () => seen(b.orgId)), [b.orgId]);
  assert.deepEqual(await withOrg(a.orgId, () => app.db.transaction(async (tx) =>
    (await tx.execute<{ org: string }>(sql`select org_id::text as org from base.cm__products`)).rows.map((r) => r.org))), [a.orgId]);
  assert.deepEqual(await seen(), []);
});

test("a transaction inside withOrg sends its BEGIN and the bind in one round trip", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "orgscope_tx_rt", { max: 1 });
  const a = await seedShop(admin.db);
  const read = () => withOrg(a.orgId, () => app.db.transaction(async (tx) => tx.select({ handle: products.handle }).from(products)));
  await read(); // the login is asked about once; count after that
  const sent: string[] = [];
  const original = pg.Client.prototype.query;
  (pg.Client.prototype as { query: unknown }).query = function (this: pg.Client, ...args: unknown[]) {
    sent.push(typeof args[0] === "string" ? args[0] : String((args[0] as { text?: string }).text));
    return (original as (...q: unknown[]) => unknown).apply(this, args);
  };
  let rows: { handle: string }[];
  try {
    rows = await read();
    const plain = sent.slice();
    await withOrg(a.orgId, () => withTx(app.db, (tx) => tx.select({ handle: products.handle }).from(products)));
    const timed = sent.splice(plain.length);
    assert.equal(timed.length, 3, timed.join("\n"));
    assert.ok(timed[0].startsWith(plain[0]));
    for (const setting of ["statement_timeout", "lock_timeout", "idle_in_transaction_session_timeout"]) {
      assert.ok(timed[0].includes(`set_config('${setting}',`));
    }
    assert.deepEqual(timed.slice(1), plain.slice(1));
  } finally { (pg.Client.prototype as { query: unknown }).query = original; }
  assert.deepEqual(handles(rows), ["tee"]);
  assert.equal(sent.length, 3, sent.join("\n"));
  assert.equal(sent[0], `begin; select set_config('app.org_id', '${a.orgId}', true)`);
  assert.equal(sent[2], "commit");
});

test("a BEGIN with a comment still binds the org: the bind is sent after it, not appended into the comment", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "orgscope_tx_comment", { max: 1 });
  const a = await seedShop(admin.db);
  for (const begin of ["begin -- a note", "begin /* a note */"]) {
    const client = await app.pool.connect();
    try {
      const orgs = await withOrg(a.orgId, async () => {
        await client.query(begin);
        const r = await client.query<{ org: string }>("select org_id::text as org from base.cm__products");
        await client.query("commit");
        return r.rows.map((row) => row.org);
      });
      assert.deepEqual(orgs, [a.orgId], begin);
    } finally {
      client.release();
    }
  }
});

test("a BEGIN whose bind did not come back fails plainly and leaves no transaction open", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "orgscope_tx_nobind", { max: 1 });
  const a = await seedShop(admin.db);
  const client = await app.pool.connect();
  const original = pg.Client.prototype.query;
  try {
    await withOrg(a.orgId, () => client.query("begin").then(() => client.query("commit"))); // the login is asked about once; patch after that
    // The server answers only the BEGIN, as it would if the bind were lost: one result where two are due.
    (pg.Client.prototype as { query: unknown }).query = function (this: pg.Client, ...args: unknown[]) {
      const text = typeof args[0] === "string" ? args[0] : undefined;
      if (text?.startsWith("begin; ")) args[0] = "begin";
      return (original as (...q: unknown[]) => unknown).apply(this, args);
    };
    await assert.rejects(withOrg(a.orgId, () => client.query("begin")), (error: Error) => {
      assert.ok(!(error instanceof TypeError), String(error));
      assert.match(error.message, /did not bind the org/);
      return true;
    });
    (pg.Client.prototype as { query: unknown }).query = original;
    const r = await client.query<{ fresh: boolean }>("select transaction_timestamp() = statement_timestamp() as fresh");
    assert.equal(r.rows[0].fresh, true, "the half-begun transaction was rolled back");
  } finally {
    (pg.Client.prototype as { query: unknown }).query = original;
    client.release();
  }
});

test("two orgs at once on one connection never see each other's rows", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "orgscope_race", { max: 1 });
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);
  const read = (orgId: string) => withOrg(orgId, async () => {
    const out: string[] = [];
    for (let i = 0; i < 5; i++) out.push(...(await app.db.execute<{ org: string }>(sql`select org_id::text as org from base.cm__products`)).rows.map((r) => r.org));
    return out;
  });
  const [fromA, fromB] = await Promise.all([read(a.orgId), read(b.orgId)]);
  assert.deepEqual(new Set(fromA), new Set([a.orgId]));
  assert.deepEqual(new Set(fromB), new Set([b.orgId]));
});

test("bindOrg binds the rest of a request inside orgScope, once", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "orgscope_bind", { max: 2 });
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);
  const routes = new Hono();
  routes.use("*", orgScope());
  routes.get("/:org", async (c) => {
    const org = c.req.param("org");
    const before = await app.db.select({ handle: products.handle }).from(products);
    bindOrg(org);
    bindOrg(org.toUpperCase());
    const after = await app.db.select({ orgId: products.orgId }).from(products);
    try {
      bindOrg(org === a.orgId ? b.orgId : a.orgId);
      return c.json({ error: "bound a second org" }, 500);
    } catch (error) {
      return c.json({ before: before.length, after: after.map((r) => r.orgId), second: (error as Error).message, inScope: orgInScope() });
    }
  });
  const answer = await (await routes.request(`/${a.orgId}`)).json();
  assert.deepEqual(answer, { before: 0, after: [a.orgId], second: "This request is bound to another org", inScope: a.orgId });
  assert.equal(orgInScope(), undefined);
  assert.throws(() => bindOrg(a.orgId), /outside a request scope/);
  // A cell opened inside an org bound around the request inherits it.
  const nested = await withOrg(b.orgId, async () => (await routes.request(`/${b.orgId}`)).json());
  assert.deepEqual(nested.after, [b.orgId]);
  assert.equal(nested.before, 1);
});

test("on a login that bypasses row-level security, binding sends no statement of its own", async (t) => {
  const { admin } = await restrictedTestDatabase(t, "orgscope_bypass");
  const a = await seedShop(admin.db);
  const original = pg.Client.prototype.query;
  const work = async () => {
    await admin.db.select({ handle: products.handle }).from(products);
    await admin.pool.query("select 1");
    await withTx(admin.db, (tx) => tx.select({ handle: products.handle }).from(products));
  };
  const sentBy = async (run: () => Promise<unknown>) => {
    const sent: string[] = [];
    (pg.Client.prototype as { query: unknown }).query = function (this: pg.Client, ...args: unknown[]) {
      sent.push(typeof args[0] === "string" ? args[0] : String((args[0] as { text?: string }).text));
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    };
    try { await run(); } finally { (pg.Client.prototype as { query: unknown }).query = original; }
    return sent;
  };
  await withOrg(a.orgId, () => admin.pool.query("select 1")); // the login is asked about once; count after that
  const bare = async () => {
    await admin.db.select({ handle: products.handle }).from(products);
    await admin.pool.query("select 1");
  };
  assert.deepEqual(await sentBy(() => withOrg(a.orgId, bare)), await sentBy(bare));
  // withTx's org and timeouts ride on its BEGIN on this login too: one round trip fewer than the unbound transaction's separate set_config.
  const bound = await sentBy(() => withOrg(a.orgId, work));
  const unbound = await sentBy(work);
  assert.equal(bound.length, unbound.length - 1, bound.join("\n"));
  const begin = bound[2];
  assert.ok(begin.startsWith(`begin; select set_config('app.org_id', '${a.orgId}', true)`), begin);
  for (const setting of ["statement_timeout", "lock_timeout", "idle_in_transaction_session_timeout"]) assert.ok(begin.includes(`set_config('${setting}',`), begin);
  assert.equal(bound.filter((text) => /^select set_config/.test(text)).length, 0, bound.join("\n"));
  const seen = await withOrg(a.orgId, () => withTx(admin.db, async (tx) => (await tx.execute<{ org: string; timeout: string; lock: string }>(sql`select
    current_setting('app.org_id', true) as org, current_setting('statement_timeout') as timeout, current_setting('lock_timeout') as lock`)).rows[0]));
  assert.equal(seen.org, a.orgId);
  assert.equal(seen.timeout, "15s");
  assert.equal(seen.lock, "5s");
  // The binding was transaction-local: the pooled connection carries nothing into the next statement.
  const { rows } = await admin.pool.query("select current_setting('app.org_id', true) as org");
  assert.ok(rows[0].org === null || rows[0].org === "");
});

test("on a bypassing login, withTx's BEGIN whose bind did not come back is rolled back and fails plainly", async (t) => {
  const { admin } = await restrictedTestDatabase(t, "orgscope_bypass_guard", { max: 1 });
  const a = await seedShop(admin.db);
  const client = await admin.pool.connect();
  const original = pg.Client.prototype.query;
  const begin = () => withTransactionSetup(a.orgId, { statement_timeout: 15_000 }, () => client.query("begin"));
  try {
    await withOrg(a.orgId, () => client.query("begin").then(() => client.query("commit"))); // the login is asked about once; patch after that
    const sent: string[] = [];
    (pg.Client.prototype as { query: unknown }).query = function (this: pg.Client, ...args: unknown[]) {
      if (typeof args[0] === "string") sent.push(args[0]);
      return (original as (...q: unknown[]) => unknown).apply(this, args);
    };
    await begin();
    assert.match(sent[0], new RegExp(`^begin; select set_config\\('app.org_id', '${a.orgId}', true\\), set_config\\('statement_timeout', '15000', true\\)`));
    assert.equal((await client.query<{ org: string }>("select current_setting('app.org_id', true) as org")).rows[0].org, a.orgId);
    await client.query("commit");
    // The server answers only the BEGIN, as it would if the bind were lost: one result where two are due.
    (pg.Client.prototype as { query: unknown }).query = function (this: pg.Client, ...args: unknown[]) {
      const text = typeof args[0] === "string" ? args[0] : undefined;
      if (text?.startsWith("begin; ")) args[0] = "begin";
      return (original as (...q: unknown[]) => unknown).apply(this, args);
    };
    await assert.rejects(begin(), /did not bind the org/);
    (pg.Client.prototype as { query: unknown }).query = original;
    const r = await client.query<{ fresh: boolean; org: string | null }>("select transaction_timestamp() = statement_timestamp() as fresh, current_setting('app.org_id', true) as org");
    assert.equal(r.rows[0].fresh, true, "the half-begun transaction was rolled back");
    assert.ok(r.rows[0].org === null || r.rows[0].org === "");
  } finally {
    (pg.Client.prototype as { query: unknown }).query = original;
    client.release();
  }
});

test("required tenant RLS rejects a bypassing login and accepts forced policies on a restricted login", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "orgscope_posture");
  const { createShopApp } = await import("../server.ts");
  await assert.rejects(createShopApp(admin.db, { env: { ARCHWAY_REQUIRE_TENANT_RLS: "true" } }), /BYPASSRLS/);
  await assertTenantRlsPosture(admin.pool, {});
  await assertTenantRlsPosture(admin.pool, { VERCEL_ENV: "preview", NODE_ENV: "production" });
  for (const flag of ["1", "true"]) {
    const env = { ARCHWAY_REQUIRE_TENANT_RLS: flag };
    await assert.rejects(assertTenantRlsPosture(admin.pool, env), /SUPERUSER|BYPASSRLS/);
    await assertTenantRlsPosture(app.pool, env);
  }
  for (const liveEnv of [{ VERCEL_ENV: "production" }, { NODE_ENV: "production" }, { STRIPE_SECRET_KEY: "sk_live_test_key", VERCEL_ENV: "preview" }]) {
    await assert.rejects(assertTenantRlsPosture(admin.pool, liveEnv), /SUPERUSER|BYPASSRLS/);
    await assertTenantRlsPosture(app.pool, liveEnv);
  }
  for (const off of ["0", "false", "FALSE"]) {
    await assertTenantRlsPosture(admin.pool, { VERCEL_ENV: "production", ARCHWAY_REQUIRE_TENANT_RLS: off });
  }
});

test("live role discovery logs a bypass once per login", async (t) => {
  const { setLogSink } = await import("../ops/log.ts");
  const admin = await testDatabase("orgscope_warning");
  t.after(() => admin.drop());
  const lines: string[] = [];
  t.after(setLogSink((line, level) => { if (level === "error") lines.push(line); }));
  const previous = process.env.VERCEL_ENV;
  t.after(() => {
    if (previous === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = previous;
  });
  process.env.VERCEL_ENV = "production";
  await withOrg(randomUUIDv7(), async () => {
    await admin.pool.query("select 1");
    await admin.pool.query("select 1");
  });
  assert.equal(lines.filter(line => JSON.parse(line).event === "rls.bypassing_role").length, 1);
});
