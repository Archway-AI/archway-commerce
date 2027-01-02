// The reads that span every shop (the /internal/ops/health counts, the Base outcome claim, the hourly reconcile's shop order) see every shop
// under a NOSUPERUSER NOBYPASSRLS role: row-level security would show them no shop at all and they would report zeros. They go through
// SECURITY DEFINER functions (db/0749_rls_lookups.sql) that refuse (42501) instead of answering when their owner cannot see every row.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { sql } from "drizzle-orm";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { restrictedTestDatabase, type AdminDb } from "../db/rls-test-support.ts";
import { govOutcomeOutbox, govRequests, outbox, reconcileRuns } from "../db/schema.ts";
import { deliverDue } from "../governance/outcome-outbox.ts";
import { opsHealth } from "./health.ts";
import { runHourlyReconcile } from "./reconcile-hourly.ts";

test("ops health counts every shop, or the one it is asked about, under the restricted role", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "sysreads_health");
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);
  for (const orgId of [a.orgId, b.orgId]) await admin.db.insert(outbox).values({ orgId, id: randomUUID(), topic: "orders/create", payload: {} });

  assert.equal((await opsHealth(app.db)).counts.undeliveredOutboxRows, 2);
  assert.equal((await opsHealth(app.db, { orgId: a.orgId })).counts.undeliveredOutboxRows, 1);
});

const refused = (e: { code?: string; cause?: { code?: string } }) => (e.cause?.code ?? e.code) === "42501";

/** A pending Base outcome report for `orgId`, due since a minute ago. */
async function dueReport(admin: AdminDb, orgId: string, nextAttemptAt = new Date(Date.now() - 60_000)) {
  const requestId = randomUUID();
  await admin.db.insert(govRequests).values({
    orgId, id: requestId, action: "cm.test", params: {}, paramsSha256: "x", movesMoney: false, level: 0, requester: {}, requesterId: "r",
    idempotencyKey: requestId, baseRequestId: requestId, status: "executed", executor: "base", reason: "test", expiresAt: new Date(Date.now() + 3_600_000),
  } as typeof govRequests.$inferInsert);
  await admin.db.insert(govOutcomeOutbox).values({ orgId, requestId, outcome: { ok: true }, nextAttemptAt } as typeof govOutcomeOutbox.$inferInsert);
  return requestId;
}

test("the Base outcome claim takes due reports from every shop under the restricted role", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "sysreads_outcome");
  for (const { orgId } of [await seedShop(admin.db), await seedShop(admin.db)]) await dueReport(admin, orgId);
  const result = await deliverDue(app.db, async () => null, () => new Date());
  assert.equal(result.claimed, 2);
});

test("bound to one shop, the health counts, the outcome claim and the reconcile order refuse another shop and every shop, and move nothing of another shop", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "sysreads_bound");
  const a = (await seedShop(admin.db)).orgId;
  const b = (await seedShop(admin.db)).orgId;
  for (const orgId of [a, b]) await admin.db.insert(outbox).values({ orgId, id: randomUUID(), topic: "orders/create", payload: {} });
  const due = new Date(Date.now() - 60_000);
  await dueReport(admin, a, due);
  const bReport = await dueReport(admin, b, due);

  await assert.rejects(withOrg(a, () => opsHealth(app.db, { orgId: b })), refused, "another shop's counts");
  await assert.rejects(withOrg(a, () => opsHealth(app.db)), refused, "every shop's counts");
  assert.equal((await withOrg(a, () => opsHealth(app.db, { orgId: a }))).counts.undeliveredOutboxRows, 1, "its own counts");

  const send = async () => null;
  await assert.rejects(withOrg(a, () => deliverDue(app.db, send, () => new Date(), { orgId: b })), refused, "another shop's reports");
  await assert.rejects(withOrg(a, () => deliverDue(app.db, send, () => new Date())), refused, "every shop's reports");
  await assert.rejects(withOrg(a, () => app.db.execute(sql`select * from base.cm_gov_outcome_claim(gen_random_uuid(), now(), now() + interval '100 years', 1000, ${b}::uuid)`)),
    refused, "a hand-made claim on another shop");
  await assert.rejects(withOrg(a, () => app.db.execute(sql`select * from base.cm_gov_outcome_claim(gen_random_uuid(), now(), now(), 1, null)`)), refused, "a NULL org (every shop) claim");
  await assert.rejects(withOrg(a, () => app.db.execute(sql`select * from base.cm_gov_outcome_claim_for_mode(gen_random_uuid(), now(), now() + interval '100 years', 1000, ${b}::uuid, 'action_ledger')`)),
    refused, "a hand-made mode claim on another shop");
  await assert.rejects(withOrg(a, () => app.db.execute(sql`select * from base.cm_gov_outcome_claim_for_mode(gen_random_uuid(), now(), now(), 1, null, 'action_ledger')`)), refused, "a NULL org (every shop) mode claim");
  await assert.rejects(withOrg(a, () => app.db.execute(sql`select * from base.cm_ops_health(null, null, 10, 10, 12)`)), refused, "NULL org (every shop) counts");
  const [row] = (await admin.db.execute<{ next_attempt_at: Date; claim_id: string | null }>(
    sql`select next_attempt_at, claim_id from base.cm__gov_outcome_outbox where org_id = ${b} and request_id = ${bReport}`)).rows;
  assert.deepEqual([new Date(row.next_attempt_at).getTime(), row.claim_id], [due.getTime(), null], "another shop's report is untouched");

  assert.equal((await withOrg(a, () => deliverDue(app.db, send, () => new Date(), { orgId: a }))).claimed, 1, "its own reports");
  assert.equal((await deliverDue(app.db, send, () => new Date())).claimed, 1, "an unbound system run still takes every shop's due reports");
  assert.equal((await opsHealth(app.db)).counts.undeliveredOutboxRows, 2, "an unbound system run still counts every shop");
  assert.equal((await app.db.execute(sql`select * from base.cm_ops_health(null, null, 10, 10, 12)`)).rows.length, 1, "an unbound NULL-org call answers");

  const order = sql`select org_id from base.cm_reconcile_shop_order() as org_id`;
  await assert.rejects(withOrg(a, () => app.db.execute(order)), refused, "every shop's reconcile order, bound by withOrg");
  await assert.rejects(withTx(app.db, (tx) => tx.execute(order), { orgId: a }), refused, "every shop's reconcile order, bound by withTx");
  await assert.rejects(withOrg(a, () => runHourlyReconcile(app.db, async () => Response.json({}))), refused, "the hourly reconcile bound to one shop");
  assert.deepEqual(new Set((await app.db.execute<{ org_id: string }>(order)).rows.map((r) => r.org_id)), new Set([a, b]), "an unbound call orders every shop");
});

for (const login of ["owner", "unbound restricted role"]) {
  test(`the outcome claim honors a limit of 101 and the requested lease for the ${login}`, async (t) => {
    const { admin, app } = await restrictedTestDatabase(t, "sysreads_limit");
    const { orgId } = await seedShop(admin.db);
    for (let i = 0; i < 102; i++) await dueReport(admin, orgId);
    const pool = login === "owner" ? admin.pool : app.pool;
    const now = new Date();
    const until = new Date(now.getTime() + 7_530_000);
    const claimId = randomUUID();
    const claimed = await pool.query("select * from base.cm_gov_outcome_claim($1, $2, $3, 101, null)", [claimId, now, until]);
    assert.equal(claimed.rows.length, 101);
    const { rows } = await admin.pool.query(`
      select count(*) filter (where claim_id = $1 and next_attempt_at = $2)::int as leased,
             count(*) filter (where claim_id is null and next_attempt_at <= $3)::int as due
      from base.cm__gov_outcome_outbox`, [claimId, until, now]);
    assert.deepEqual(rows, [{ leased: 101, due: 1 }]);
  });
}

for (const login of ["owner", "unbound restricted role"]) {
  test(`the outcome claim takes every due report under a limit past 2^31 for the ${login}`, async (t) => {
    const { admin, app } = await restrictedTestDatabase(t, "sysreads_biglimit");
    const { orgId } = await seedShop(admin.db);
    for (let i = 0; i < 3; i++) await dueReport(admin, orgId);
    const { db, pool } = login === "owner" ? admin : app;
    const direct = await pool.query("select * from base.cm_gov_outcome_claim(gen_random_uuid(), now(), now() + interval '1 hour', $1, null)", [3_000_000_000]);
    assert.equal(direct.rows.length, 3);
    await admin.pool.query("update base.cm__gov_outcome_outbox set claim_id = null, next_attempt_at = now() - interval '1 minute'");
    assert.equal((await deliverDue(db, async () => null, () => new Date(), { limit: 3_000_000_000 })).claimed, 3);
  });
}

test("a second worker cannot claim the last outcome of a slow 25-report batch after an hour", async (t) => {
  const { admin } = await restrictedTestDatabase(t, "sysreads_slow");
  const orgId = (await seedShop(admin.db)).orgId;
  let time = Date.parse("2026-12-12T12:00:00Z");
  const clock = () => new Date(time);
  const requests = new Set<string>();
  for (let i = 0; i < 25; i++) requests.add(await dueReport(admin, orgId, clock()));
  const sent: string[] = [];
  let secondClaimed: number | undefined;
  const send = async (id: string) => {
    sent.push(id);
    if (sent.length < 25) time += 149_000;
    if (sent.length === 25) {
      time += 25_000;
      secondClaimed = (await deliverDue(admin.db, send, clock)).claimed;
    }
    return null;
  };
  const first = await deliverDue(admin.db, send, clock, { sendTimeoutMs: 150_000 });
  assert.deepEqual({ secondClaimed, sends: sent.length, delivered: first.delivered }, { secondClaimed: 0, sends: 25, delivered: 25 });
  assert.deepEqual(new Set(sent), requests);
});

test("the hourly reconcile serves every shop, least recently reconciled first, under the restricted role", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "sysreads_hourly");
  const [first, second] = [(await seedShop(admin.db)).orgId, (await seedShop(admin.db)).orgId].sort();
  // The shop that sorts first by id was reconciled a minute ago, so the other one is due first: an order that cannot see the runs would get it wrong.
  const now = new Date();
  await admin.db.insert(reconcileRuns).values({ orgId: first, id: randomUUID(), ranAt: now, sinceAt: now, untilAt: now, environment: "test", sessions: 0, charges: 0,
    orders: 0, differenceCount: 0, differences: [], status: "complete", finishedAt: now, startedBy: "cron" } as typeof reconcileRuns.$inferInsert);
  const shops = [second, first];
  const served: string[] = [];
  await runHourlyReconcile(app.db, async (orgId) => {
    served.push(orgId);
    return Response.json({ shops: 1, skipped: 0, differences: 0, failed: 0, unfinished: 0, noStripe: 0 });
  });
  assert.deepEqual(served, shops);
});

test("each function refuses, rather than answering zeros or nothing, when its owner does not bypass row-level security", async (t) => {
  const { admin } = await restrictedTestDatabase(t, "sysreads_guard");
  const role = `commerce_test_guard_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  await admin.db.execute(sql.raw(`create role ${role} nosuperuser nobypassrls; grant usage on schema base to ${role}; grant select, update on all tables in schema base to ${role}`));
  const { rows } = await admin.pool.query<{ fn: string }>(`select p.oid::regprocedure::text as fn from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'base' and p.prosecdef order by 1`);
  const owner = (to: string) => admin.pool.query(rows.map(({ fn }) => `alter function ${fn} owner to ${to}`).join("; "));
  const calls = [
    "base.cm_preorg_domain('a.test')", "base.cm_preorg_storefront_token('x', 'a.test')", "base.cm_preorg_storefront_token_catalog('x', 'a.test')", "base.cm_preorg_gov_key_org('x')",
    "base.cm_preorg_app_client_org('x')", "base.cm_preorg_app_token_org('x')", "base.cm_preorg_customer_client_org('x')",
    "base.cm_preorg_stripe_connect_account('acct_test', false)",
    "base.cm_preorg_paypal_merchant('seller_test', false)",
    "base.cm_preorg_shipping_account_org('easypost_managed', 'test', 'user_test')",
    "base.cm_preorg_customer_token_org('x')", "base.cm_preorg_cart_orgs('x', 'x', null)", "base.cm_preorg_checkout_session_orgs('x', null)",
    "base.cm_preorg_checkout_handle_orgs('x')", "base.cm_preorg_domain_owner('a.test')", "base.cm_preorg_console_binding('org', 'store')", "base.cm_reconcile_shop_order()", "base.cm_ops_health(null, null, 10, 10, 12)", `base.cm_ops_health('${randomUUID()}', null, 10, 10, 12)`,
    "base.cm_gov_outcome_claim(gen_random_uuid(), now(), now(), 1, null)", `base.cm_gov_outcome_claim(gen_random_uuid(), now(), now(), 1, '${randomUUID()}')`,
    "base.cm_gov_outcome_claim_for_mode(gen_random_uuid(), now(), now(), 1, null, 'action_ledger')", `base.cm_gov_outcome_claim_for_mode(gen_random_uuid(), now(), now(), 1, '${randomUUID()}', 'base')`,
  ];
  assert.equal(new Set(calls.map((c) => c.slice(0, c.indexOf("(")))).size, rows.length, "every SECURITY DEFINER function is called");
  await owner(role);
  try {
    const answered: string[] = [];
    for (const call of calls) await admin.pool.query(`select * from ${call}`).then(() => answered.push(call), (e) => { if (e.code !== "42501") throw e; });
    assert.deepEqual(answered, []);
  } finally {
    await owner("current_user");
    await admin.db.execute(sql.raw(`drop owned by ${role}; drop role ${role}`));
  }
});
