// PERF-TRACK5: a read scope (withReadOnlyOrgTx, org-scope.ts readOnlyScope) on the NOSUPERUSER NOBYPASSRLS login production uses batches a chain
// of reads sent one after another (each awaited before the next) into one `BEGIN READ ONLY` that binds the org once, where each read alone pays
// `begin; select set_config(...)` and `commit`. The transaction lasts only to the end of the event-loop turn of its last answer: across an HTTP
// call, a timer, a write or a transaction of the work it is committed and its connection is back in the pool. It never shows one org another's
// rows, rolls back (and reuses) a connection whose transaction failed, ends when the last scope using it ends, and changes nothing on a login that bypasses RLS.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUIDv7 } from "node:crypto";
import { test } from "node:test";
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { inRowReadScope } from "../email/deliver.ts";
import { readScopedPath } from "../server.ts";
import { createDb, withReadOnlyOrgTx, withTx } from "./client.ts";
import { MAX_READ_TX_MS, withOrg } from "./org-scope.ts";
import { restrictedTestDatabase } from "./rls-test-support.ts";
import { products } from "./schema.ts";

const handles = (rows: { handle: string }[]) => rows.map((r) => r.handle).sort();
const READ_BEGIN = /^begin read only isolation level read committed; select set_config\('app\.org_id', '[0-9a-f-]+', true\)/;
const ALONE_BEGIN = /^begin; select set_config\('app\.org_id'/;

/** The statements every pg client sends while `run` runs. */
async function counted<T>(run: () => Promise<T>): Promise<{ value: T; statements: string[] }> {
  const statements: string[] = [];
  const original = pg.Client.prototype.query as (...a: unknown[]) => unknown;
  (pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown }).query = function (this: unknown, ...a: unknown[]) {
    statements.push(typeof a[0] === "string" ? a[0] : (a[0] as { text?: string })?.text ?? "?");
    return original.apply(this, a);
  };
  try {
    return { value: await run(), statements };
  } finally {
    (pg.Client.prototype as unknown as { query: unknown }).query = original;
  }
}
const begins = (statements: string[]) => statements.filter((s) => READ_BEGIN.test(s)).length;
const commits = (statements: string[]) => statements.filter((s) => s === "commit").length;

/**
 * `counted` for a read-only chain in one read scope, run again (at most three times) until one run ends inside MAX_READ_TX_MS: a CI runner
 * stalled mid-chain ages the transaction out and splits the batch, which is the age limit working, not a batching fault.
 */
async function countedWithinAge<T>(db: Parameters<typeof withReadOnlyOrgTx>[0], orgId: string, run: () => Promise<T>) {
  for (let attempt = 1; ; attempt++) {
    const started = performance.now();
    const result = await counted(() => withReadOnlyOrgTx(db, orgId, run));
    if (performance.now() - started < MAX_READ_TX_MS || attempt === 3) return result;
  }
}

async function twoShops(t: Parameters<typeof restrictedTestDatabase>[0], tag: string, max: number) {
  const db = await restrictedTestDatabase(t, tag, { max });
  const a = await seedShop(db.admin.db);
  const b = await seedShop(db.admin.db);
  await db.admin.db.update(products).set({ handle: "tee-b" }).where(eq(products.orgId, b.orgId));
  // Learn the login (one probe per login) so it is not counted below.
  await withOrg(a.orgId, () => db.app.db.select({ handle: products.handle }).from(products));
  return { ...db, a, b };
}

test("a chain of awaited reads shares one read-only transaction; alone each read sends three statements", async (t) => {
  const { app, a } = await twoShops(t, "rlsbatch_chain", 2);
  const read = () => app.db.select({ handle: products.handle }).from(products);
  const chain = async () => {
    const seen: string[][] = [];
    for (let i = 0; i < 5; i++) seen.push(handles(await read()));
    // A burst sent together joins the same transaction, and so does the read after it.
    seen.push(...(await Promise.all([read(), read(), read()])).map(handles));
    seen.push(handles((await app.pool.query("with x as materialized (select handle from base.cm__products) select handle from x")).rows));
    return seen;
  };
  const alone = await counted(() => withOrg(a.orgId, chain));
  const batched = await countedWithinAge(app.db, a.orgId, chain);
  assert.equal(alone.statements.length, 9 * 3, alone.statements.join("\n"));
  assert.equal(batched.statements.length, 9 + 2, batched.statements.join("\n"));
  assert.match(batched.statements[0], READ_BEGIN);
  assert.equal(batched.statements.at(-1), "commit");
  assert.deepEqual(batched.value, alone.value);
  assert.ok(batched.value.every((h) => h.join() === "tee"));
});

test("across a real HTTP call or a timer the read transaction is committed and its connection is idle in the pool", async (t) => {
  const { admin, app, a } = await twoShops(t, "rlsbatch_io", 1);
  const read = () => app.db.select({ handle: products.handle }).from(products);
  let pid = 0;
  const seenDuringCall: { state: string; xact: boolean }[] = [];
  let poolDuringCall = { total: -1, idle: -1 };
  // A slow upstream (a Stripe, SMTP or webhook receiver stand-in): while it answers, the scope must hold nothing.
  const server = createServer((_req, res) => {
    void (async () => {
      await new Promise((r) => setTimeout(r, 30));
      const { rows } = await admin.pool.query("select state, xact_start is not null as xact from pg_stat_activity where pid = $1", [pid]);
      seenDuringCall.push(...rows);
      poolDuringCall = { total: app.pool.totalCount, idle: app.pool.idleCount };
      res.end("ok");
    })();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

  const { value, statements } = await counted(() => withReadOnlyOrgTx(app.db, a.orgId, async () => {
    pid = (await app.pool.query("select pg_backend_pid() as pid")).rows[0].pid;
    const before = handles(await read());
    assert.equal(await (await fetch(url)).text(), "ok");
    const afterHttp = handles(await read());
    await new Promise((r) => setTimeout(r, 20));
    const afterTimer = handles(await read());
    return [before, afterHttp, afterTimer];
  }));
  assert.deepEqual(value, [["tee"], ["tee"], ["tee"]]);
  assert.deepEqual(seenDuringCall, [{ state: "idle", xact: false }], "the connection waits in the pool, outside any transaction, during the HTTP call");
  assert.deepEqual(poolDuringCall, { total: 1, idle: 1 });
  // The two reads before the call share one transaction; the read after the call and the read after the timer each open their own.
  assert.equal(begins(statements), 3, statements.join("\n"));
  assert.equal(commits(statements), 3, statements.join("\n"));
  // 4 reads and 3 begin/commit pairs; the probe of pg_stat_activity is the test's own, on the admin login.
  assert.equal(statements.filter((s) => !s.includes("pg_stat_activity")).length, 4 + 6, statements.join("\n"));
});

test("a write or a transaction of the scope ends the idle read transaction first: the next read sees it, with a fresh now()", async (t) => {
  const { admin, app, a, b } = await twoShops(t, "rlsbatch_write", 2);
  const read = () => app.db.select({ handle: products.handle }).from(products);
  // Microseconds, as Postgres keeps them (a Date keeps milliseconds only).
  const MICROS = "(extract(epoch from now()) * 1000000)::bigint::text";
  const now = async () => BigInt((await app.pool.query(`select ${MICROS} as at`)).rows[0].at);
  const { value, statements } = await counted(() => withReadOnlyOrgTx(app.db, a.orgId, async () => {
    const first = handles(await read());
    const t1 = await now();
    await app.db.insert(products).values({ orgId: a.orgId, id: randomUUIDv7(), legacyId: 902n, handle: "added", title: "Added" });
    const second = handles(await read());
    const t2 = await now();
    const inTx = await withTx(app.db, async (tx) => {
      await tx.update(products).set({ title: "In tx" }).where(eq(products.handle, "added"));
      return BigInt((await tx.execute<{ at: string }>(sql.raw(`select ${MICROS} as at`))).rows[0].at);
    }, { orgId: a.orgId });
    const third = (await app.db.select({ handle: products.handle, title: products.title }).from(products)).map((r) => `${r.handle}:${r.title}`).sort();
    const t3 = await now();
    return { first, second, third, t1, t2, inTx, t3 };
  }));
  assert.deepEqual(value.first, ["tee"]);
  assert.deepEqual(value.second, ["added", "tee"], "a read after the scope's own insert sees it");
  assert.deepEqual(value.third, ["added:In tx", "tee:Tee"], "a read after the scope's own transaction sees it");
  assert.ok(value.t2 > value.t1, "the read after the write runs in a new transaction");
  assert.ok(value.inTx > value.t2 && value.t3 > value.inTx, "the read after the transaction starts after it");
  // Three read-only transactions (before the insert, between it and withTx, after withTx); the insert alone; withTx with its own BEGIN.
  assert.equal(begins(statements), 3, statements.join("\n"));
  const insert = statements.findIndex((s) => /^insert into "base"\."cm__products"/.test(s));
  assert.match(statements[insert - 1], ALONE_BEGIN, "the write is bound alone, never in the read-only transaction");
  assert.ok(statements.some((s) => /^update "base"\."cm__products"/.test(s)));
  // No other org saw any of it.
  const other = await withReadOnlyOrgTx(app.db, b.orgId, () => read());
  assert.deepEqual(handles(other), ["tee-b"]);
  const stored = await admin.db.select({ orgId: products.orgId, handle: products.handle }).from(products).where(eq(products.handle, "added"));
  assert.deepEqual(stored, [{ orgId: a.orgId, handle: "added" }]);
});

test("a long chain of reads does not hold one transaction past MAX_READ_TX_MS", async (t) => {
  const { app, a } = await twoShops(t, "rlsbatch_age", 1);
  const quick = await countedWithinAge(app.db, a.orgId, async () => {
    for (let i = 0; i < 4; i++) await app.pool.query("select 1");
  });
  assert.equal(begins(quick.statements), 1, quick.statements.join("\n"));
  const slow = await counted(() => withReadOnlyOrgTx(app.db, a.orgId, async () => {
    for (let i = 0; i < 4; i++) await app.pool.query("select pg_sleep(0.15)");
  }));
  assert.ok(begins(slow.statements) >= 2, `4 reads of 150 ms each span more than one transaction: ${slow.statements.join(" | ")}`);
  assert.equal(begins(slow.statements), commits(slow.statements));
});

test("a scope started inside another (a job the request starts) keeps batching after the outer one ends; other orgs stay apart", async (t) => {
  const { app, a, b } = await twoShops(t, "rlsbatch_nested", 2);
  const read = () => app.db.select({ handle: products.handle }).from(products);
  let job: Promise<string[][]> | undefined;
  let crossOrg: string[] | undefined;
  // The job reads only once the outer scope has ended and its statements are being counted, however long the outer scope takes.
  const gate = Promise.withResolvers<void>();
  await withReadOnlyOrgTx(app.db, a.orgId, async () => {
    await read();
    job = withReadOnlyOrgTx(app.db, a.orgId, async () => {
      await gate.promise;
      // withOrg for the same org, as loadShopSettings binds, stays in the scope.
      return [handles(await read()), handles(await withOrg(a.orgId, read)), handles(await read())];
    });
    // withOrg for another org leaves the scope: alone, bound to that org, its rows only.
    crossOrg = handles(await withOrg(b.orgId, read));
  });
  assert.deepEqual(crossOrg, ["tee-b"]);
  const late = await counted(() => {
    gate.resolve();
    return job!;
  });
  assert.deepEqual(late.value, [["tee"], ["tee"], ["tee"]]);
  assert.equal(late.statements.length, 3 + 2, late.statements.join("\n"));
  assert.match(late.statements[0], READ_BEGIN);
  // Both scopes ended: a statement left running afterwards goes alone.
  const after = await counted(() => withOrg(a.orgId, read));
  assert.equal(after.statements.length, 3);
});

test("a failed statement rolls its transaction back and reuses the connection (PgBouncer keeps the backend); the next read opens a fresh transaction", async (t) => {
  const { app, a } = await twoShops(t, "rlsbatch_fail", 1);
  const pid = async () => (await app.pool.query("select pg_backend_pid() as pid")).rows[0].pid as number;
  const [before, after, org] = await withReadOnlyOrgTx(app.db, a.orgId, async () => {
    const first = await pid();
    await assert.rejects(app.pool.query("select 1/0"), { code: "22012" });
    const second = await pid();
    return [first, second, (await app.pool.query("select current_setting('app.org_id', true) as org, current_setting('transaction_read_only') as ro")).rows[0]];
  });
  assert.equal(after, before, "the failed burst was rolled back and its connection reused, not discarded");
  assert.deepEqual(org, { org: a.orgId, ro: "on" });
  const clean = (await app.pool.query("select current_setting('app.org_id', true) as org, current_setting('transaction_read_only') as ro")).rows[0];
  assert.ok(clean.org === null || clean.org === "");
  assert.equal(clean.ro, "off");
});

test("a login that bypasses row-level security sends each read as before", async (t) => {
  const owner = await testDatabase("rlsbatch_owner");
  const { db, pool } = createDb(owner.url, 2);
  t.after(async () => { await pool.end(); await owner.drop(); });
  const shop = await seedShop(owner.db);
  const chain = async () => {
    const seen = [];
    for (let i = 0; i < 4; i++) seen.push(handles(await db.select({ handle: products.handle }).from(products).where(eq(products.orgId, shop.orgId))));
    return seen;
  };
  await withReadOnlyOrgTx(db, shop.orgId, chain); // learns the login once
  const bypass = await counted(() => withReadOnlyOrgTx(db, shop.orgId, chain));
  assert.equal(bypass.statements.length, 4, bypass.statements.join("\n"));
  assert.deepEqual(bypass.value, [["tee"], ["tee"], ["tee"], ["tee"]]);
});

test("on a one-connection pool, a read, a same-turn write, a withTx and a read finish without deadlock and in order", { timeout: 10_000 }, async (t) => {
  const { admin, app, a } = await twoShops(t, "rlsbatch_max1", 1);
  const read = () => app.db.select({ handle: products.handle, title: products.title }).from(products);
  const seen = (rows: { handle: string; title: string }[]) => rows.map((r) => `${r.handle}:${r.title}`).sort();
  const { value, statements } = await counted(() => withReadOnlyOrgTx(app.db, a.orgId, async () => {
    // The write is sent in the same turn as the read, while the read's transaction still holds the only connection.
    const first = read();
    const write = app.db.insert(products).values({ orgId: a.orgId, id: randomUUIDv7(), legacyId: 903n, handle: "added", title: "Added" });
    const [before] = await Promise.all([first, write]);
    // A transaction straight after, then a read straight after that.
    await withTx(app.db, (tx) => tx.update(products).set({ title: "In tx" }).where(eq(products.handle, "added")), { orgId: a.orgId });
    const after = await read();
    return { before: seen(before), after: seen(after) };
  }));
  assert.deepEqual(value.before, ["tee:Tee"], "the read sent before the write does not see it");
  assert.deepEqual(value.after, ["added:In tx", "tee:Tee"], "the read after the transaction sees the write and the transaction");
  assert.equal(begins(statements), 2, statements.join("\n"));
  assert.match(statements[statements.findIndex((s) => /^insert into "base"\."cm__products"/.test(s)) - 1], ALONE_BEGIN);
  assert.equal(app.pool.totalCount, 1);
  const stored = await admin.db.select({ orgId: products.orgId, title: products.title }).from(products).where(eq(products.handle, "added"));
  assert.deepEqual(stored, [{ orgId: a.orgId, title: "In tx" }]);
});

for (const max of [1, 2]) {
  test(`a sibling read still running while another branch writes completes, and the branch's next read sees the write (pool of ${max})`, { timeout: 10_000 }, async (t) => {
    const { app, a, b } = await twoShops(t, `rlsbatch_sibling${max}`, max);
    const read = () => app.db.select({ handle: products.handle }).from(products);
    const started = performance.now();
    const [slow, branch] = await withReadOnlyOrgTx(app.db, a.orgId, () => Promise.all([
      app.pool.query<{ handle: string }>("select handle from base.cm__products, pg_sleep(0.2)"),
      (async () => {
        await app.db.insert(products).values({ orgId: a.orgId, id: randomUUIDv7(), legacyId: 904n, handle: "added", title: "Added" });
        return handles(await read());
      })(),
    ]));
    assert.ok(performance.now() - started < 5_000, "bounded: nothing waits on a transaction that never ends");
    assert.deepEqual(handles(slow.rows), ["tee"], "the slow read began before the write");
    assert.deepEqual(branch, ["added", "tee"], "the read after the branch's own write sees it");
    assert.deepEqual(handles(await withReadOnlyOrgTx(app.db, b.orgId, read)), ["tee-b"]);
    const clean = (await app.pool.query("select current_setting('app.org_id', true) as org, current_setting('transaction_read_only') as ro")).rows[0];
    assert.ok(clean.org === null || clean.org === "");
    assert.equal(clean.ro, "off");
  });
}

test("createShopApp serves only shopper and payment paths in a read scope: never Admin, Customer Account MCP or cron paths", () => {
  for (const path of ["/api/2025-07/graphql.json", "/api/ucp/checkout-sessions", "/webhooks/stripe", "/checkouts/abc/orders/status"]) assert.equal(readScopedPath(path), true, path);
  for (const path of ["/admin/v1/orgs/x/settings", "/admin/api/2025-07/graphql.json", "/customer/api/mcp", "/internal/serverevents/dispatch", "/internal/outbox/replay", "/apiary", "/", "/x/api/y"])
    assert.equal(readScopedPath(path), false, path);
});

test("an email row is composed in its shop's read scope, unless the work is bound to another org, where it runs under that binding", async (t) => {
  const { app, a, b } = await twoShops(t, "rlsbatch_email", 2);
  const two = () => (async () => [handles(await app.db.select({ handle: products.handle }).from(products)), handles(await app.db.select({ handle: products.handle }).from(products))])();
  const free = await counted(() => inRowReadScope(app.db, a.orgId, two));
  assert.deepEqual(free.value, [["tee"], ["tee"]]);
  assert.equal(begins(free.statements), 1, free.statements.join("\n"));
  const same = await counted(() => withOrg(a.orgId, () => inRowReadScope(app.db, a.orgId, two)));
  assert.deepEqual(same.value, [["tee"], ["tee"]]);
  assert.equal(begins(same.statements), 1, same.statements.join("\n"));
  // Bound to another org: no throw, no read scope; each statement goes alone under the binding in force.
  const cross = await counted(() => withOrg(b.orgId, () => inRowReadScope(app.db, a.orgId, two)));
  assert.deepEqual(cross.value, [["tee-b"], ["tee-b"]]);
  assert.equal(begins(cross.statements), 0, cross.statements.join("\n"));
  assert.equal(cross.statements.filter((s) => ALONE_BEGIN.test(s)).length, 2);
});
