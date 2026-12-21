// Run with DATABASE_URL pointing to a disposable postgres://...@127.0.0.1:port/commerce_t_* server
// and PGBOUNCER_BIN pointing to PgBouncer 1.26. Use ARCHWAY_PG_PGBOUNCER_TRANSACTION=1
// if named queries are enabled. The test owns its database, login and proxy.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUIDv7 } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { sql } from "drizzle-orm";
import pg from "pg";
import { seedShop, testDatabase } from "../../src/checkout/test-support.ts";
import { runActivation } from "../../src/db/app-role-grant.ts";
import { withReadOnlyOrgTx, withTx } from "../../src/db/client.ts";
import { withOrg } from "../../src/db/org-scope.ts";
import { prepared } from "../../src/db/prepared.ts";
import { assertRestricted, grantAppRole, restrictedConnection, type AdminDb, type AppDb } from "../../src/db/rls-test-support.ts";
import { customers, outbox, shopSettingsRows } from "../../src/db/schema.ts";
import { inventory, policyGaps } from "../../src/db/tenant-rls-catalog-test-support.ts";

const workers = 40;
const rounds = 100;
const servers = 4;

async function proxy(admin: AdminDb, cleanup: AsyncDisposableStack) {
  const target = new URL(admin.url);
  const database = target.pathname.slice(1);
  const port = Number(process.env.PGBOUNCER_PORT ?? 56438);
  assert.ok(Number.isInteger(port) && port > 1023 && port <= 65535);
  const role = "soak_" + randomBytes(8).toString("hex");
  const password = randomBytes(32).toString("hex");
  try {
    await admin.pool.query(`create role ${role} login nosuperuser nobypassrls password '${password}'`);
  } catch (error) {
    throw new Error(`Failed to create disposable login (SQLSTATE ${(error as pg.DatabaseError).code})`);
  }
  cleanup.defer(async () => { await admin.pool.query(`drop owned by ${role}; drop role ${role}`); });
  await grantAppRole(admin.pool, role);
  await runActivation(admin.url, "revoke_public_lookups.sql");

  const dir = mkdtempSync(join(tmpdir(), "tx-soak-"));
  cleanup.defer(() => rmSync(dir, { recursive: true }));
  writeFileSync(join(dir, "users"), `"${role}" "${password}"\n`, { mode: 0o600 });
  writeFileSync(join(dir, "pool.ini"), `[databases]
${database} = host=127.0.0.1 port=${target.port || 5432} dbname=${database}
[pgbouncer]
listen_addr = 127.0.0.1
listen_port = ${port}
unix_socket_dir = ${dir}
auth_type = scram-sha-256
auth_file = ${dir}/users
stats_users = ${role}
pool_mode = transaction
default_pool_size = ${servers}
max_db_connections = ${servers}
max_client_conn = 80
reserve_pool_size = 2
server_idle_timeout = 30
max_prepared_statements = 0
server_reset_query_always = 0
stats_period = 1
`);
  const child = spawn(process.env.PGBOUNCER_BIN || "pgbouncer", [join(dir, "pool.ini")], { stdio: "ignore" });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const stop = () => { child.kill("SIGINT"); };
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, stop);
  cleanup.defer(async () => {
    for (const signal of ["SIGTERM", "SIGINT"]) process.off(signal, stop);
    stop();
    await closed;
  });
  await new Promise<void>((resolve, reject) => child.once("spawn", resolve).once("error", reject));
  for (let i = 0; !existsSync(join(dir, `.s.PGSQL.${port}`)); i++) {
    if (child.exitCode !== null || i >= 200) throw new Error("PgBouncer failed to start. Check PGBOUNCER_BIN and PGBOUNCER_PORT.");
    await delay(25);
  }
  const stats = new pg.Client({ host: "127.0.0.1", port, database: "pgbouncer", user: role, password });
  const disconnected = new AbortController();
  stats.on("error", (error) => disconnected.abort(error));
  cleanup.defer(() => stats.end());
  await stats.connect();
  target.port = String(port);
  const app = restrictedConnection(target.href, role, password, workers);
  cleanup.defer(() => app.pool.end());
  await assertRestricted(app.pool, role);
  const show = async (command: string) => {
    const { rows } = await stats.query(command);
    const row = rows.find((r) => r.database === database);
    assert.ok(row, command);
    return row;
  };
  const backends = async () => (await admin.pool.query(
    "select pid from pg_stat_activity where datname = current_database() and usename = $1 order by pid", [role])).rows;
  return { app, show, backends, signal: disconnected.signal, version: (await stats.query("show version")).rows[0].version };
}

async function seed(admin: AdminDb) {
  const orgs: string[] = [];
  for (let i = 0; i < 10; i++) {
    const { orgId } = await seedShop(admin.db);
    orgs.push(orgId);
    await admin.db.insert(customers).values({ orgId, id: randomUUIDv7(), legacyId: 1n, email: `test${i}@example.org` });
    await admin.db.insert(shopSettingsRows).values({ orgId, settings: { name: orgId } });
    await admin.db.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "soak/seed", payload: {} });
  }
  assert.equal((await admin.pool.query("select * from base.cm__shops where disabled_at is null")).rowCount, 10);
  return orgs;
}

const readProduct = prepared<[org: string], { org_id: string }>("soak_product",
  sql`select org_id from base.cm__products where org_id = $1`);
const visible = `select org_id from base.cm__products
  union all select org_id from base.cm__customers
  union all select org_id from base.cm__shop_settings
  union all select distinct org_id from base.cm__outbox`;
const rollback = new Error("intentional rollback");
const sqlState = (code: string) => (error: Error) => (error.cause as pg.DatabaseError)?.code === code;

function workload({ db, pool }: AppDb, orgs: string[]) {
  const pids = new Set<number>();
  let leaks = 0;
  function check(rows: { org_id: string }[], orgId: string | undefined, count: number) {
    leaks += rows.filter((r) => r.org_id !== orgId).length;
    assert.equal(leaks, 0, "tenant isolation failed");
    assert.equal(rows.length, count);
  }
  const read = async (orgId?: string) => check((await pool.query(visible)).rows, orgId, orgId ? 4 : 0);
  async function operation(worker: number, round: number) {
    const orgId = orgs[worker % orgs.length];
    const other = orgs[(worker + 1) % orgs.length];
    const row = { orgId, id: randomUUIDv7(), topic: "soak/write", payload: {} };
    const kind = (worker + round) % 10;
    switch (kind) {
      case 0:
        return withOrg(orgId, () => read(orgId));
      case 1:
        return withOrg(orgId, async () => check((await pool.query(
          "insert into base.cm__outbox (org_id,id,topic,payload) values ($1,$2,$3,'{}') returning org_id",
          [orgId, row.id, row.topic])).rows, orgId, 1));
      case 2:
        return withTx(db, async (tx) => {
          await tx.insert(outbox).values(row);
          check((await tx.execute<{ org_id: string }>(sql`select org_id from base.cm__outbox where id = ${row.id}`)).rows, orgId, 1);
        }, { orgId });
      case 3:
        return withReadOnlyOrgTx(db, orgId, async () => {
          const session = async () => (await pool.query("select pg_backend_pid() as pid, current_setting('transaction_read_only') as ro, transaction_timestamp()::text as started")).rows[0];
          const [first, , last] = await Promise.all([session(), read(orgId), session()]);
          assert.equal(first.ro, "on");
          assert.deepEqual(last, first);
          pids.add(first.pid);
        });
      case 4:
        return withOrg(orgId, async () => {
          check(await readProduct(db, orgId), orgId, 1);
          check(await readProduct(db, other), undefined, 0);
        });
      case 5:
        await read();
        assert.ok(!(await pool.query("select nullif(current_setting('app.org_id', true), '') as org")).rows[0].org);
        return;
      case 6:
        return assert.rejects(withTx(db, async (tx) => {
          await tx.insert(outbox).values({ ...row, topic: "soak/rollback" });
          throw rollback;
        }, { orgId }), (error) => error === rollback);
      case 7:
      case 8:
        await assert.rejects(withTx(db, async (tx) => {
          if (kind === 8) {
            await tx.execute(sql`set local statement_timeout = '10ms'`);
            await assert.rejects(tx.execute(sql`select pg_sleep(1)`), sqlState("57014"));
          } else {
            await assert.rejects(tx.execute(sql`select 1/0`), sqlState("22012"));
          }
          await tx.execute(sql`select 1`);
        }, { orgId }), sqlState("25P02"));
        return withOrg(orgId, () => read(orgId));
      case 9:
        return withReadOnlyOrgTx(db, orgId, () => Promise.all([
          assert.rejects(pool.query("select 1/0"), { code: "22012" }), read(orgId),
        ]));
    }
  }
  return { operation, counts: () => ({ leaks, backendPids: pids.size }) };
}

export async function soak() {
  const url = new URL(process.env.DATABASE_URL ?? "about:blank");
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol) && url.hostname === "127.0.0.1"
    && /^\/commerce_t_[a-z0-9_]{1,24}$/.test(url.pathname) && !url.search && !url.hash,
    "Use a loopback DATABASE_URL on 127.0.0.1 with a commerce_t_* database and no options");
  await using cleanup = new AsyncDisposableStack();
  const admin = await testDatabase("pgbouncer");
  cleanup.defer(admin.drop);
  assert.deepEqual(policyGaps(await inventory(admin.pool)), []);
  const orgs = await seed(admin);
  const { app, show, backends, signal, version } = await proxy(admin, cleanup);
  const { operation, counts } = workload(app, orgs);
  await Promise.all(Array.from({ length: workers }, () => app.pool.query("select pg_sleep(0.01)")));
  const initial = await backends();
  assert.equal(initial.length, servers);
  await assert.rejects(withOrg(orgs[0], () => app.pool.query("select 1/0")), { code: "22012" });
  await app.pool.query("select 1");
  assert.deepEqual(await backends(), initial, "a failed bare query must not retire a PgBouncer backend");
  const before = await show("show stats");
  const latencies: number[] = [];
  const errors: unknown[] = [];
  const busy = Promise.withResolvers<void>();
  const start = performance.now();
  const loops = Array.from({ length: workers }, async (_, worker) => {
    for (let i = 0; i < rounds && !signal.aborted; i++) {
      const at = performance.now();
      try { await operation(worker, i); }
      catch (error) { errors.push(error); }
      latencies.push(performance.now() - at);
      if (latencies.length === workers * 2) busy.resolve();
    }
  });
  const complete = Promise.all(loops);
  await Promise.race([busy.promise, complete]);
  signal.throwIfAborted();
  const pools = await show("show pools");
  await complete;
  signal.throwIfAborted();
  const elapsed = performance.now() - start;
  const stats = await show("show stats");
  latencies.sort((a, b) => a - b);
  const percentile = (p: number) => +latencies[Math.ceil(latencies.length * p) - 1].toFixed(2);
  const result = {
    version, postgres: (await admin.pool.query("show server_version")).rows[0].server_version,
    workers, operations: latencies.length, unexpectedErrors: errors.length, ...counts(),
    elapsedMs: +elapsed.toFixed(2), opsPerSecond: +(latencies.length * 1000 / elapsed).toFixed(2),
    p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99),
    pools, stats, timedXacts: Number(stats.total_xact_count) - Number(before.total_xact_count),
  };
  console.log(JSON.stringify(result));
  if (errors.length) throw errors[0];
  assert.equal(pools.pool_mode, "transaction");
  assert.equal(Number(pools.cl_active) + Number(pools.cl_waiting), workers);
  assert.equal(Number(pools.sv_active) + Number(pools.sv_idle), servers);
  assert.equal(result.backendPids, servers);
  assert.deepEqual(await backends(), initial, "transaction failures must preserve all four backends");
  const { rows } = await admin.pool.query(`select org_id, count(*)::int as writes,
    count(*) filter (where topic = 'soak/rollback')::int as rolled_back
    from base.cm__outbox where topic <> 'soak/seed' group by org_id`);
  assert.equal(rows.length, orgs.length);
  for (const r of rows) {
    assert.equal(r.rolled_back, 0);
    assert.equal(r.writes, workers * rounds / 5 / orgs.length);
  }
  return result;
}

if (import.meta.main) await soak();
