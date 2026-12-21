// withReadOnlyOrgTx batches a read-only stretch of work into read-only transactions that bind the org once, on the NOSUPERUSER NOBYPASSRLS role
// production uses. It must never show one org another's rows (also on a connection reused for the next org), never batch a write (a SELECT that writes is refused by it and sent alone), never
// leave app.org_id or a transaction on a pooled connection, and never hold a transaction while the work waits on something else. A row-locking
// SELECT goes alone without ever being refused; a SELECT that writes without saying so (nextval) is refused once, its connection rolled back and reused.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import pg from "pg";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { recordFunctionRuns } from "../functions/apply.ts";
import { createDb, withReadOnlyOrgTx } from "./client.ts";
import { setLogSink } from "../ops/log.ts";
import { sqlFingerprint, withOrg } from "./org-scope.ts";
import { restrictedTestDatabase } from "./rls-test-support.ts";
import { functionRuns, products } from "./schema.ts";

const handles = (rows: { handle: string }[]) => rows.map((r) => r.handle).sort();

/** Counts the statements every pg client sends while `run` runs. */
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

async function twoShops(t: Parameters<typeof restrictedTestDatabase>[0], tag: string, max: number) {
  const db = await restrictedTestDatabase(t, tag, { max });
  const a = await seedShop(db.admin.db);
  const b = await seedShop(db.admin.db);
  await db.admin.db.update(products).set({ handle: "tee-b" }).where(eq(products.orgId, b.orgId));
  return { ...db, a, b };
}

const session = async (pool: pg.Pool) =>
  (await pool.query("select pg_backend_pid() as pid, current_setting('app.org_id', true) as org, current_setting('transaction_read_only') as ro")).rows[0];
const unbound = (org: string | null) => org === null || org === "";

test("each org's read scope sees its own rows only, on one reused connection, and leaves it clean", async (t) => {
  const { app, a, b } = await twoShops(t, "readscope_tenant", 1);
  const read = <T>(orgId: string, run: () => Promise<T>) => withReadOnlyOrgTx(app.db, orgId, run);
  const all = () => app.db.select({ handle: products.handle }).from(products);
  const before = await session(app.pool);

  assert.deepEqual(handles(await read(a.orgId, all)), ["tee"]);
  assert.deepEqual(handles(await read(b.orgId, all)), ["tee-b"]);
  // Asking for the other org's rows by name finds nothing: the policy, not the filter, decides.
  assert.deepEqual(await read(a.orgId, () => app.db.select({ handle: products.handle }).from(products).where(eq(products.orgId, b.orgId))), []);
  assert.deepEqual(await read(b.orgId, () => app.db.select({ handle: products.handle }).from(products).where(eq(products.orgId, a.orgId))), []);
  // Several statements at once in one scope, then the other org on the same connection.
  const [x, y, z] = await read(a.orgId, () => Promise.all([all(), all(), all()]));
  assert.deepEqual([handles(x), handles(y), handles(z)], [["tee"], ["tee"], ["tee"]]);
  assert.deepEqual(handles(await read(b.orgId, all)), ["tee-b"]);

  // The one pooled connection served all of it and carries no org and no transaction into the next statement.
  const after = await session(app.pool);
  assert.equal(after.pid, before.pid);
  assert.ok(unbound(after.org));
  assert.equal(after.ro, "off");
  assert.deepEqual(await all(), []);
});

test("read scopes of two orgs running at once never see each other's rows", async (t) => {
  const { app, a, b } = await twoShops(t, "readscope_interleave", 2);
  const burst = (orgId: string) => withReadOnlyOrgTx(app.db, orgId, async () => {
    const seen: string[][] = [];
    for (let i = 0; i < 5; i++) {
      seen.push(...(await Promise.all([1, 2, 3].map(() => app.db.select({ handle: products.handle }).from(products)))).map(handles));
      await new Promise((r) => setImmediate(r));
    }
    return seen;
  });
  const [seenA, seenB] = await Promise.all([burst(a.orgId), burst(b.orgId)]);
  assert.ok(seenA.every((h) => h.join() === "tee"), JSON.stringify(seenA));
  assert.ok(seenB.every((h) => h.join() === "tee-b"), JSON.stringify(seenB));
});

test("a write sent in a read scope goes alone, as before, and so does a row-locking SELECT, which the read-only transaction never sees", async (t) => {
  const { admin, app, a, b } = await twoShops(t, "readscope_write", 1);
  const read = () => app.db.select({ handle: products.handle }).from(products);
  const { value: rows, statements } = await counted(() => withReadOnlyOrgTx(app.db, a.orgId, async () => {
    // An insert, an update, a delete and a WITH that updates each go alone (begin and bind, the statement, commit), for the scope's org only, as outside a scope.
    await app.db.insert(products).values({ orgId: a.orgId, id: randomUUIDv7(), legacyId: 901n, handle: "added", title: "Added" });
    await app.pool.query("update base.cm__products set title = 'Changed' where handle = 'tee'");
    await app.pool.query("delete from base.cm__products where handle = 'nothing'");
    const { rows: renamed } = await app.pool.query("with w as (update base.cm__products set title = 'Added again' where handle = 'added' returning handle) select handle from w");
    assert.deepEqual(renamed, [{ handle: "added" }]);
    // A SELECT that locks rows goes alone, bound to the scope's org, as outside a scope: straight to its own transaction, never to the read-only
    // one (which would refuse it). The reads queued with it still answer.
    const queued = await Promise.allSettled([read(), app.pool.query("select handle from base.cm__products for update"), read()]);
    assert.deepEqual(queued.map((o) => o.status), ["fulfilled", "fulfilled", "fulfilled"]);
    assert.deepEqual(handles((queued[1] as PromiseFulfilledResult<pg.QueryResult<{ handle: string }>>).value.rows), ["added", "tee"]);
    assert.deepEqual(handles((await app.pool.query("select handle from base.cm__products for update")).rows), ["added", "tee"]);
    return read();
  }));
  assert.deepEqual(handles(rows), ["added", "tee"]);
  const writes = statements.filter((s) => /^(insert|update|delete|with w)\b|for update$/i.test(s));
  assert.equal(writes.length, 6, "each locking SELECT is sent once: never refused and sent again");
  for (const write of writes) {
    const at = statements.indexOf(write);
    assert.match(statements[at - 1], /^begin; select set_config\('app\.org_id'/, "a write is bound alone, not in the read-only transaction");
    assert.equal(statements[at + 1], "commit");
  }
  const stored = await admin.db.select({ orgId: products.orgId, handle: products.handle, title: products.title }).from(products).orderBy(products.handle);
  assert.deepEqual(stored, [
    { orgId: a.orgId, handle: "added", title: "Added again" },
    { orgId: a.orgId, handle: "tee", title: "Changed" },
    { orgId: b.orgId, handle: "tee-b", title: "Tee" },
  ]);
  const after = await session(app.pool);
  assert.ok(unbound(after.org));
  assert.equal(after.ro, "off");
});

test("a cart read's discount function runs are still recorded inside a read scope (the write on the Storefront cart query)", async (t) => {
  const { admin, app, a } = await twoShops(t, "readscope_fnruns", 1);
  const functionId = randomUUIDv7();
  const wasm = Buffer.from("not run here");
  await admin.pool.query(`insert into base.cm__functions (org_id, id, handle, title, api_type, api_version, target, input_query, wasm_bytes, wasm_sha256, wasm_size_bytes, enabled)
    values ($1, $2, 'fn', 'fn', 'discounts', '2025-07', 'cart.lines.discounts.generate.run', 'query { cart { lines { id } } }', $3, $4, $5, true)`,
  [a.orgId, functionId, wasm, "0".repeat(64), wasm.length]);
  await withReadOnlyOrgTx(app.db, a.orgId, () => recordFunctionRuns(app.db, [{
    orgId: a.orgId, functionId, target: "cart.lines.discounts.generate.run", status: "success", errorCode: null, errorMessage: null,
    fuelUsed: 5n, fuelLimit: 10n, memoryBytes: 1n, durationMs: 3, inputJson: null, outputJson: null, logs: "", cartId: null, buyerEmail: "buyer@example.com",
  }]));
  const stored = await admin.db.select({ functionId: functionRuns.functionId, fuelUsed: functionRuns.fuelUsed }).from(functionRuns).where(eq(functionRuns.orgId, a.orgId));
  assert.deepEqual(stored, [{ functionId, fuelUsed: 5n }]);
});

test("one failing statement fails alone; the statements queued with it answer as they would on their own", async (t) => {
  const { app, a } = await twoShops(t, "readscope_fail", 1);
  const before = await session(app.pool);
  const outcomes = await withReadOnlyOrgTx(app.db, a.orgId, () => Promise.allSettled([
    app.db.select({ handle: products.handle }).from(products),
    app.pool.query("select 1/0"),
    app.db.select({ handle: products.handle }).from(products),
    app.pool.query("select handle from base.cm__products"),
  ]));
  assert.deepEqual(outcomes.map((o) => o.status), ["fulfilled", "rejected", "fulfilled", "fulfilled"]);
  assert.equal(((outcomes[1] as PromiseRejectedResult).reason as { code?: string }).code, "22012");
  assert.deepEqual(handles((outcomes[2] as PromiseFulfilledResult<{ handle: string }[]>).value), ["tee"]);
  assert.deepEqual(handles((outcomes[3] as PromiseFulfilledResult<pg.QueryResult>).value.rows), ["tee"]);
  const after = await session(app.pool);
  assert.equal(after.pid, before.pid, "a rolled-back read burst keeps the connection usable");
  assert.ok(unbound(after.org));
  assert.equal(after.ro, "off");
});

test("statements issued together share one begin and one commit, where alone each sends three", async (t) => {
  const { app, a } = await twoShops(t, "readscope_count", 4);
  const four = () => Promise.all([1, 2, 3, 4].map(() => app.db.select({ handle: products.handle }).from(products)));
  await withOrg(a.orgId, four); // learns the login once
  const alone = await counted(() => withOrg(a.orgId, four));
  const batched = await counted(() => withReadOnlyOrgTx(app.db, a.orgId, four));
  assert.equal(alone.statements.length, 12, alone.statements.join("\n"));
  assert.equal(batched.statements.length, 6, batched.statements.join("\n"));
  assert.match(batched.statements[0], /^begin read only isolation level read committed; select set_config\('app\.org_id', '[0-9a-f-]+', true\), set_config\('statement_timeout', '\d+', true\)/);
  assert.equal(batched.statements.at(-1), "commit");
  assert.deepEqual(batched.value.map(handles), alone.value.map(handles));
  // A WITH that only reads (the catalog's list queries) joins the transaction too.
  const cte = await counted(() => withReadOnlyOrgTx(app.db, a.orgId, () => Promise.all([
    app.pool.query("with x as materialized (select handle from base.cm__products) select handle from x"), app.db.select({ handle: products.handle }).from(products),
  ])));
  assert.equal(cte.statements.length, 4, cte.statements.join("\n"));
  assert.deepEqual(handles(cte.value[0].rows), ["tee"]);
});

test("no transaction stays open while the scope waits on something else", async (t) => {
  const { admin, app, a } = await twoShops(t, "readscope_idle", 1);
  const states = await withReadOnlyOrgTx(app.db, a.orgId, async () => {
    const { pid } = (await app.pool.query("select pg_backend_pid() as pid")).rows[0];
    // An await on something that is not this pool (an HTTP call, a timer): the connection must be back in the pool, idle and outside a transaction.
    await new Promise((r) => setTimeout(r, 50));
    const { rows } = await admin.pool.query("select state, backend_xid from pg_stat_activity where pid = $1", [pid]);
    return rows;
  });
  assert.deepEqual(states.map((s) => s.state), ["idle"]);
});

test("statements left running after the scope ends go alone; a login that bypasses row-level security sends each statement as before", async (t) => {
  const { app, a } = await twoShops(t, "readscope_after", 1);
  await withOrg(a.orgId, () => app.db.select({ handle: products.handle }).from(products)); // learns the login once
  let late: Promise<{ handle: string }[]> | undefined;
  await withReadOnlyOrgTx(app.db, a.orgId, async () => {
    late = new Promise((resolve, reject) => setTimeout(() => app.db.select({ handle: products.handle }).from(products).then(resolve, reject), 20));
  });
  const lateCount = await counted(() => late!);
  assert.deepEqual(handles(lateCount.value), ["tee"]);
  assert.equal(lateCount.statements.length, 3, `begin and bind, the statement, commit: ${lateCount.statements.join(" | ")}`);

  const owner = await testDatabase("readscope_owner");
  const { db, pool } = createDb(owner.url, 2);
  t.after(async () => { await pool.end(); await owner.drop(); });
  const shop = await seedShop(owner.db);
  const two = () => Promise.all([1, 2].map(() => db.select({ handle: products.handle }).from(products).where(eq(products.orgId, shop.orgId))));
  await withReadOnlyOrgTx(db, shop.orgId, two); // learns the login once
  const bypass = await counted(() => withReadOnlyOrgTx(db, shop.orgId, two));
  assert.equal(bypass.statements.length, 2, bypass.statements.join("\n"));
  assert.deepEqual(bypass.value.map(handles), [["tee"], ["tee"]]);
});

test("a row-locking SELECT never meets the read-only transaction: no 25006, no discarded connection, nothing logged", async (t) => {
  const { app, a } = await twoShops(t, "readscope_locks", 1);
  const logged: string[] = [];
  t.after(setLogSink((line) => logged.push(line)));
  const read = () => app.db.select({ handle: products.handle }).from(products);
  const LOCKS = [
    "select handle from base.cm__products for update",
    "select handle from base.cm__products for no key update",
    "select handle from base.cm__products for share",
    "select handle from base.cm__products for key share skip locked",
    "with p as (select handle from base.cm__products) select handle from p for update",
  ];
  const before = await session(app.pool);
  const { value, statements } = await counted(() => withReadOnlyOrgTx(app.db, a.orgId, async () => {
    const seen: string[][] = [];
    for (const lock of LOCKS) {
      const [x, locked, y] = await Promise.all([read(), app.pool.query(lock), read()]);
      seen.push(handles(x), handles(locked.rows), handles(y));
    }
    return seen;
  }));
  assert.ok(value.every((h) => h.join() === "tee"), JSON.stringify(value));
  for (const lock of LOCKS) {
    assert.equal(statements.filter((s) => s === lock).length, 1, `${lock}: sent once, never refused and sent again`);
    assert.match(statements[statements.indexOf(lock) - 1], /^begin; select set_config\('app\.org_id'/);
  }
  assert.equal(logged.filter((l) => l.includes("db.read_scope.write_sent_alone")).length, 0);
  // The one pooled connection was never discarded and carries nothing out.
  const after = await session(app.pool);
  assert.equal(after.pid, before.pid);
  assert.equal(app.pool.totalCount, 1);
  assert.ok(unbound(after.org));
  assert.equal(after.ro, "off");
});

test("a SELECT that writes without saying so (nextval) is refused once, sent alone, and its connection rolled back and reused", async (t) => {
  const { admin, app, a, role } = await twoShops(t, "readscope_nextval", 1);
  await admin.pool.query(`create sequence base.readscope_seq; grant usage, select, update on sequence base.readscope_seq to ${role}`);
  const logged: string[] = [];
  t.after(setLogSink((line) => logged.push(line)));
  const read = () => app.db.select({ handle: products.handle }).from(products);
  const before = await session(app.pool);
  const { value, statements } = await counted(() => withReadOnlyOrgTx(app.db, a.orgId, async () => {
    // Queued siblings of the refused statement still answer, in a fresh read-only transaction.
    const queued = await Promise.all([read(), app.pool.query("select nextval('base.readscope_seq') as n"), read(), read()]);
    const set = await app.pool.query("select setval('base.readscope_seq', 41) as n, 'secret-token@example.com' as who");
    const next = await app.pool.query("select nextval('base.readscope_seq') as n");
    return { queued, set, next };
  }));
  assert.deepEqual([value.queued[0], value.queued[2], value.queued[3]].map(handles), [["tee"], ["tee"], ["tee"]]);
  assert.equal(value.queued[1].rows[0].n, "1", "the refusal did nothing: the alone retry takes the first value");
  assert.equal(value.set.rows[0].n, "41");
  assert.equal(value.next.rows[0].n, "42");
  // Each writing SELECT is sent twice: refused in the read-only transaction (which is then rolled back, not discarded), then alone.
  assert.equal(statements.filter((s) => /^select nextval/.test(s)).length, 4);
  assert.equal(statements.filter((s) => /^select setval/.test(s)).length, 2);
  assert.equal(statements.filter((s) => s === "rollback").length, 3, statements.join("\n"));
  const after = await session(app.pool);
  assert.equal(after.pid, before.pid, "the refused transaction's connection was rolled back and reused, not discarded");
  assert.equal(app.pool.totalCount, 1);
  assert.ok(unbound(after.org));
  assert.equal(after.ro, "off");
  const { rows: [{ state }] } = await admin.pool.query("select state from pg_stat_activity where pid = $1", [after.pid]);
  assert.equal(state, "idle", "no aborted transaction is left on the pooled connection");
  // The log names each statement by its shape: no literal reaches it.
  const warned = logged.filter((l) => l.includes("db.read_scope.write_sent_alone")).map((l) => JSON.parse(l) as { statement: string; hash: string });
  assert.deepEqual(warned.map((w) => w.statement).sort(), ["select nextval(?) as n", "select setval(?, ?) as n, ? as who"]);
  assert.ok(warned.every((w) => /^[0-9a-f]{12}$/.test(w.hash)));
  assert.ok(!logged.some((l) => l.includes("secret-token") || l.includes("readscope_seq")));
});

test("sqlFingerprint takes every literal out of a statement", () => {
  assert.equal(sqlFingerprint("select * from t1 where email = 'a@b.com' and n = 42 and x = 1.5e3 and y = $1"), "select * from t1 where email = ? and n = ? and x = ? and y = $1");
  assert.equal(sqlFingerprint("select E'tok\\'en', $$sec'ret$$, $q$more$q$, 'it''s', U&'d\\0061t', X'1F'\n  from t"), "select ?, ?, ?, ?, ?, ? from t");
  assert.equal(sqlFingerprint("select 'unterminated secret"), "select ?");
  assert.equal(sqlFingerprint("select $tag$unterminated secret"), "select ?");
});
