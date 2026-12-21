import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { and, eq, lte, notInArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { seedShop } from "../checkout/test-support.ts";
import { runMigrationFile } from "../db/migration-sql.ts";
import { withOrg } from "../db/org-scope.ts";
import { runActivation } from "../db/app-role-grant.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { subscriptionContracts as contracts, subscriptionCycleCharges as claims } from "../db/schema.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../payments/accounts.ts";
import { readContracts } from "./contracts.ts";

const SQL_0856 = readFileSync(new URL("../../db/0856_security_and_subscription_indexes.sql", import.meta.url), "utf8");
const INDEXES = ["cm__subscription_contracts_origin_order_ix", "cm__subscription_contracts_mit_due_ix", "cm__cycle_charges_mit_sent_lease_ix"];
const FN = "base.cm_preorg_domain_owner(text)";

type Plan = { "Node Type": string; "Index Name"?: string; "Relation Name"?: string; Plans?: Plan[] };
function nodes(plan: Plan): Plan[] {
  return [plan, ...(plan.Plans ?? []).flatMap(nodes)];
}

async function indexState(pool: pg.Pool) {
  const { rows } = await pool.query(`select c.relname as name, i.indisvalid and i.indisready as ok from pg_index i join pg_class c on c.oid = i.indexrelid
    where c.relname = any($1) order by c.relname`, [INDEXES]);
  return rows;
}

test("0856 refuses PUBLIC and unprivileged logins EXECUTE on cm_preorg_domain_owner before activation", async t => {
  const { admin, role } = await restrictedTestDatabase(t, "sub_ix_acl");
  const can = async (who: string) => (await admin.pool.query("select has_function_privilege($1, $2, 'EXECUTE') as ok", [who, FN])).rows[0].ok;
  assert.equal(await can("public"), false);
  assert.equal(await can(role), true);

  const stranger = `cm_sub_ix_stranger_${randomBytes(6).toString("hex")}`;
  const password = randomBytes(24).toString("hex");
  await admin.pool.query(`create role ${stranger} login nosuperuser nobypassrls password '${password}'; grant usage on schema base to ${stranger}`);
  const url = new URL(admin.url);
  url.username = stranger;
  url.password = password;
  const client = new pg.Client({ connectionString: url.href });
  try {
    await client.connect();
    await assert.rejects(client.query("select base.cm_preorg_domain_owner('a.test')"), { code: "42501" });
  } finally {
    await client.end();
    await admin.pool.query(`drop owned by ${stranger}; drop role ${stranger}`);
  }
});

test("a runtime login granted table privileges after migrations needs grant_app_role.sql for cm_preorg_domain_owner", async t => {
  const { admin } = await restrictedTestDatabase(t, "sub_ix_late");
  const late = `cm_sub_ix_late_${randomBytes(6).toString("hex")}`;
  const password = randomBytes(24).toString("hex");
  await admin.pool.query(`create role ${late} login nosuperuser nobypassrls password '${password}';
    grant usage on schema base to ${late};
    grant select, insert, update, delete on all tables in schema base to ${late};
    grant usage, select on all sequences in schema base to ${late}`);
  const url = new URL(admin.url);
  url.username = late;
  url.password = password;
  const client = new pg.Client({ connectionString: url.href });
  try {
    await client.connect();
    await assert.rejects(client.query("select base.cm_preorg_domain_owner('a.test')"), { code: "42501" });
    await runActivation(admin.url, "grant_app_role.sql", late);
    const { rows } = await client.query("select base.cm_preorg_domain_owner('a.test') as org");
    assert.deepEqual(rows, [{ org: null }]);
  } finally {
    await client.end();
    await admin.pool.query(`reassign owned by ${late} to current_user; drop owned by ${late}; drop role ${late}`);
  }
});

test("replaying 0856 is clean and rebuilds an interrupted index build", async t => {
  const { admin } = await restrictedTestDatabase(t, "sub_ix_replay");
  const client = await admin.pool.connect();
  try {
    await runMigrationFile(client, SQL_0856);
    assert.deepEqual(await indexState(admin.pool), INDEXES.toSorted().map(name => ({ name, ok: true })));
    await client.query(`update pg_index set indisvalid = false where indexrelid = 'base.cm__subscription_contracts_mit_due_ix'::regclass`);
    await runMigrationFile(client, SQL_0856);
    await runMigrationFile(client, SQL_0856);
    assert.deepEqual(await indexState(admin.pool), INDEXES.toSorted().map(name => ({ name, ok: true })));

    // A run that stopped after moving the failed build aside leaves only the *_invalid name.
    await client.query(`update pg_index set indisvalid = false where indexrelid = 'base.cm__subscription_contracts_origin_order_ix'::regclass`);
    await client.query("alter index base.cm__subscription_contracts_origin_order_ix rename to cm__subscription_contracts_origin_order_ix_invalid");
    assert.deepEqual(await indexState(admin.pool), INDEXES.filter(name => name !== INDEXES[0]).toSorted().map(name => ({ name, ok: true })));
    await runMigrationFile(client, SQL_0856);
  } finally {
    client.release();
  }
  assert.deepEqual(await indexState(admin.pool), INDEXES.toSorted().map(name => ({ name, ok: true })));
  const staged = await admin.pool.query("select to_regclass('base.' || name || '_invalid') as idx from unnest($1::text[]) name", [INDEXES]);
  assert.deepEqual(staged.rows, INDEXES.map(() => ({ idx: null })));
  assert.equal((await admin.pool.query("select has_function_privilege('public', $1, 'EXECUTE') as ok", [FN])).rows[0].ok, false);
});

test("origin order, MIT due and expired sent lease reads use the 0856 indexes under the owner and FORCE RLS", async t => {
  const { admin, app } = await restrictedTestDatabase(t, "sub_ix_plan");
  const { orgId } = await seedShop(admin.db);
  const { pool } = admin;
  const forced = await pool.query(`select relrowsecurity and relforcerowsecurity as forced from pg_class
    where oid in ('base.cm__subscription_contracts'::regclass, 'base.cm__subscription_cycle_charges'::regclass)`);
  assert.deepEqual(forced.rows, [{ forced: true }, { forced: true }]);

  const account = await registerPaymentAccount(admin.db, orgId, { paymentProvider: "adyen", merchantRef: "test", accepting: true, live: false });
  const merchant = await registerMerchantAccount(admin.db, orgId, { providerAccountId: account.id, externalRef: "test" });
  const customerId = randomUUID();
  await pool.query("insert into base.cm__customers (org_id,id,legacy_id,email) values ($1,$2,1,'mit@example.test')", [orgId, customerId]);
  await pool.query(`insert into base.cm__orders (org_id,id,legacy_id,number,customer_id,currency,subtotal_minor,total_minor,
      stripe_amount_total_minor,captured_minor,financial_status,stripe_checkout_session_id,placed_at)
    select $1,gen_random_uuid(),i,1000+i,$2,'CAD',100,100,100,100,'paid','cs_'||i,now()-interval '1 hour'*i from generate_series(1,4400) i`, [orgId, customerId]);
  await pool.query(`insert into base.cm__subscription_contracts (org_id,id,legacy_id,customer_id,status,currency,billing_interval,billing_interval_count,
      delivery_interval,delivery_interval_count,lines,billing_engine,payment_provider,provider_account_id,merchant_account_id,provider_customer_id,
      provider_payment_method_id,origin_order_id,next_billing_at)
    select o.org_id,gen_random_uuid(),o.legacy_id,$2,case when o.legacy_id>4000 then (array['cancelled','paused'])[1+o.legacy_id%2] else 'active' end,'CAD',
      'MONTH',1,'MONTH',1,'[]','archway_mit','adyen',$3,$4,'shopper','pm_'||o.legacy_id,o.id,
      case when o.legacy_id<=20 then now()-interval '1 minute'*o.legacy_id else now()+interval '1 minute'*(o.legacy_id*10) end
    from base.cm__orders o where o.org_id=$1`, [orgId, customerId, account.id, merchant.id]);
  await pool.query(`insert into base.cm__subscription_cycle_charges (org_id,id,contract_id,cycle_index,idempotency_key,billing_engine,claim_state,lease_until)
    select c.org_id,gen_random_uuid(),c.id,0,'key_'||c.legacy_id,'archway_mit',
      case when c.legacy_id<=400 then 'sent' when c.legacy_id%7=0 then 'failed' else 'paid' end,
      case when c.legacy_id<=5 then now()-interval '1 minute' when c.legacy_id<=400 then now()+interval '5 minutes' end
    from base.cm__subscription_contracts c where c.org_id=$1`, [orgId]);
  await pool.query("analyze base.cm__orders, base.cm__subscription_contracts, base.cm__subscription_cycle_charges");
  const { rows: [origin] } = await pool.query("select id from base.cm__orders where org_id=$1 and legacy_id=2000", [orgId]);

  const { rows: [first] } = await pool.query("select id from base.cm__subscription_contracts where org_id=$1 and origin_order_id=$2", [orgId, origin.id]);
  const now = new Date();

  for (const role of [admin, app]) await withOrg(orgId, async () => {
    const statements: { query: string; values: unknown[] }[] = [];
    const db = drizzle(role.pool, { logger: { logQuery(query, values) { statements.push({ query, values }); } } });
    async function plan(run: () => Promise<unknown>) {
      await run();
      const { query, values } = statements.at(-1)!;
      return nodes((await role.pool.query("explain (format json) " + query, values)).rows[0]["QUERY PLAN"][0].Plan);
    }
    const uses = (p: Plan[], ...indexes: string[]) => {
      assert.ok(p.some(n => indexes.includes(n["Index Name"] ?? "")), p.map(n => n["Index Name"] ?? n["Node Type"]).join(","));
      assert.ok(!p.some(n => n["Node Type"] === "Seq Scan" || n["Node Type"] === "Sort"), JSON.stringify(p));
    };

    uses(await plan(() => db.select({ id: contracts.id }).from(contracts).where(and(eq(contracts.orgId, orgId),
      eq(contracts.originOrderId, origin.id), notInArray(contracts.status, ["cancelled", "expired"]))).limit(1)), INDEXES[0]);
    uses(await plan(() => readContracts(db, orgId, { originOrderId: origin.id })), INDEXES[0]);
    uses(await plan(() => db.select().from(contracts).where(and(eq(contracts.orgId, orgId), eq(contracts.id, first.id),
      eq(contracts.billingEngine, "archway_mit"), eq(contracts.originOrderId, origin.id)))),
      INDEXES[0], "cm__subscription_contracts_pkey", "cm_contract_engine_ux");
    uses(await plan(() => db.select({ id: contracts.id }).from(contracts).where(and(eq(contracts.orgId, orgId),
      eq(contracts.billingEngine, "archway_mit"), eq(contracts.status, "active"), lte(contracts.nextBillingAt, now)))
      .orderBy(contracts.nextBillingAt, contracts.id)), INDEXES[1]);
    uses(await plan(() => db.select({ id: claims.id }).from(claims).where(and(eq(claims.orgId, orgId),
      eq(claims.billingEngine, "archway_mit"), eq(claims.claimState, "sent"), lte(claims.leaseUntil, now)))), INDEXES[2]);
  });
});
