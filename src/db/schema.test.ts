// Drift gate: loads db/*.sql into a fresh database and compares the migrated catalog with the Drizzle models in
// schema.ts. The SQL is authoritative, so any difference fails the test. Needs DATABASE_URL (the server's admin
// login); the test creates `<database>_drift_<pid>` beside it and drops it afterwards.
import { firstDiffSummary, generateCanonicalSchema, SCHEMA_SNAPSHOT_PATH } from "../../scripts/db-schema-snapshot.ts";
import { requirePgTool } from "../../scripts/lib/pg-tools.ts";
import { runMigrationFile } from "./migration-sql.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { getTableName, is, SQL } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import type { AnyPgColumn, AnyPgTable } from "drizzle-orm/pg-core";
import pg from "pg";
import * as models from "./schema.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL (e.g. postgres://postgres:dev@127.0.0.1:54417/commerce_pgdz)");
const withDatabase = (name: string) => {
  const next = new URL(url);
  next.pathname = `/${name}`;
  return next.toString();
};
const driftName = `${new URL(url).pathname.slice(1)}_drift_${process.pid}`;
const MIGRATIONS = new URL("../../db/", import.meta.url);
const files = readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();

// ---- the migrated catalog -----------------------------------------------------------------

type CatalogTable = {
  columns: Map<string, string>; // column -> "type, null | not null"
  primaryKey: string[];
  unique: string[]; // "cols" or "cols where <partial>", sorted
  foreignKeys: string[]; // "cols -> schema.table(cols) on delete <action>", sorted
};
const DELETE_ACTIONS: Record<string, string> = { a: "no action", r: "restrict", c: "cascade", n: "set null", d: "set default" };

async function readCatalog(client: pg.Client): Promise<Map<string, CatalogTable>> {
  const tables = new Map<string, CatalogTable>();
  const table = (name: string) => {
    let t = tables.get(name);
    if (!t) tables.set(name, (t = { columns: new Map(), primaryKey: [], unique: [], foreignKeys: [] }));
    return t;
  };
  const { rows: columns } = await client.query<{ t: string; name: string; type: string; notnull: boolean }>(`
    select c.relname as t, a.attname::text as name, format_type(a.atttypid, a.atttypmod) as type, a.attnotnull as notnull
    from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'base' and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped`);
  for (const r of columns) table(r.t).columns.set(r.name, `${r.type}, ${r.notnull ? "not null" : "null"}`);

  const { rows: constraints } = await client.query<{ t: string; kind: string; cols: string[]; ref_schema: string | null; ref_table: string | null; ref_cols: string[] | null; del: string }>(`
    select c.relname as t, k.contype as kind,
      (select array_agg(a.attname::text order by o.ord) from unnest(k.conkey) with ordinality o(attnum, ord) join pg_attribute a on a.attrelid = k.conrelid and a.attnum = o.attnum) as cols,
      rn.nspname as ref_schema, rc.relname as ref_table,
      (select array_agg(a.attname::text order by o.ord) from unnest(k.confkey) with ordinality o(attnum, ord) join pg_attribute a on a.attrelid = k.confrelid and a.attnum = o.attnum) as ref_cols,
      k.confdeltype as del
    from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_namespace n on n.oid = c.relnamespace
      left join pg_class rc on rc.oid = k.confrelid left join pg_namespace rn on rn.oid = rc.relnamespace
    where n.nspname = 'base' and k.contype in ('p', 'u', 'f')`);
  for (const r of constraints) {
    const t = table(r.t);
    if (r.kind === "p") t.primaryKey = r.cols;
    else if (r.kind === "u") t.unique.push(r.cols.join(", "));
    else t.foreignKeys.push(foreignKeyLabel(r.cols, `${r.ref_schema}.${r.ref_table}`, r.ref_cols!, DELETE_ACTIONS[r.del]));
  }

  // Foreign keys reference a unique index via conindid but do not own it.
  const { rows: indexes } = await client.query<{ t: string; cols: string[]; partial: boolean }>(`
    select c.relname as t, x.indpred is not null as partial,
      (select array_agg(a.attname::text order by o.ord) from unnest(x.indkey) with ordinality o(attnum, ord) join pg_attribute a on a.attrelid = x.indrelid and a.attnum = o.attnum) as cols
    from pg_index x join pg_class c on c.oid = x.indrelid join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'base' and x.indisunique and not exists (select 1 from pg_constraint k where k.conindid = x.indexrelid and k.contype in ('p', 'u', 'x'))`);
  for (const r of indexes) table(r.t).unique.push(uniqueLabel(r.cols, r.partial));

  for (const t of tables.values()) { t.unique.sort(); t.foreignKeys.sort(); }
  return tables;
}

async function readFunctionDefinitions(client: pg.Client) {
  const { rows } = await client.query<{ name: string; definition: string }>(`
    select p.oid::regprocedure::text as name, pg_get_functiondef(p.oid) as definition
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'base' and p.prokind in ('f', 'p', 'w')
    order by name`);
  return rows;
}

const uniqueLabel = (cols: string[], partial: boolean) => cols.join(", ") + (partial ? " where <partial>" : "");
const foreignKeyLabel = (cols: string[], target: string, targetCols: string[], onDelete: string) =>
  `${cols.join(", ")} -> ${target}(${targetCols.join(", ")}) on delete ${onDelete}`;

// ---- the models, read the same way ----------------------------------------------------------

// pg prints types as `character(3)` and `numeric(5,2)`; Drizzle prints `char(3)` and `numeric(5, 2)`.
const normalizeType = (type: string) => type.replace(/\s+/g, " ").replace(/, /g, ",").replace(/^char\(/, "character(");

function readModels(): Map<string, CatalogTable> {
  const tables = new Map<string, CatalogTable>();
  for (const value of Object.values(models)) {
    if (!is(value, PgTable)) continue;
    const config = getTableConfig(value as AnyPgTable);
    const columnName = (c: AnyPgColumn) => c.name;
    tables.set(config.name, {
      columns: new Map(config.columns.map((c) => [c.name, `${normalizeType(c.getSQLType())}, ${c.notNull ? "not null" : "null"}`])),
      primaryKey: config.primaryKeys.flatMap((pk) => pk.columns.map(columnName)).concat(config.columns.filter((c) => c.primary).map(columnName)),
      unique: [
        ...config.uniqueConstraints.map((u) => u.columns.map(columnName).join(", ")),
        ...config.indexes.filter((i) => i.config.unique)
          // An expression key part has no column: pg_index lists it as attnum 0, which the catalog read above skips too.
          .map((i) => uniqueLabel(i.config.columns.filter((c) => !is(c, SQL)).map((c) => (c as AnyPgColumn).name), i.config.where !== undefined)),
        ...config.columns.filter((c) => c.isUnique).map((c) => c.name),
      ].sort(),
      foreignKeys: config.foreignKeys.map((fk) => {
        const ref = fk.reference();
        const target = getTableConfig(ref.foreignTable);
        return foreignKeyLabel(ref.columns.map(columnName), `${target.schema ?? "public"}.${getTableName(ref.foreignTable)}`, ref.foreignColumns.map(columnName), fk.onDelete ?? "no action");
      }).sort(),
    });
  }
  return tables;
}

// ---- the test ---------------------------------------------------------------------------------

describe("Drizzle models match the migrated catalog", () => {
  const admin = new pg.Client({ connectionString: withDatabase("postgres") });
  const fresh = new pg.Client({ connectionString: withDatabase(driftName) });
  let catalog: Map<string, CatalogTable>;
  let originalEventsFunction: string;
  const modelled = readModels();

  before(async () => {
    await admin.connect();
    await admin.query(`create database "${driftName}"`);
    await fresh.connect();
    fresh.on("notice", () => {});
    for (const file of files) {
      if (file === "0024_events_privacy_erasure.sql") {
        const { rows: [row] } = await fresh.query<{ definition: string }>(`
          select pg_get_functiondef('base.cm__events_append_only()'::regprocedure) as definition`);
        originalEventsFunction = row.definition;
      }
      await runMigrationFile(fresh, readFileSync(new URL(file, MIGRATIONS), "utf8"));
    }
    catalog = await readCatalog(fresh);
  });

  after(async () => {
    await fresh.end().catch(() => {});
    await admin.query(`drop database if exists "${driftName}" with (force)`);
    await admin.end();
  });

  test("replaying each migration preserves the complete schema", async () => {
    await fresh.query(originalEventsFunction);
    await fresh.query(`
      create or replace function base.cm_timeline_order_id(topic text, payload jsonb)
      returns text language sql immutable strict as $$
        select case when topic = 'orders/edited' then payload ->> 'order_id' end
      $$;
      create or replace trigger cm__gov_receipts_append_only before truncate on base.cm__gov_receipts
        for each statement execute function base.cm__refuse_delete()`);
    const connection = new URL(withDatabase(driftName));
    const password = connection.searchParams.get("password") ?? decodeURIComponent(connection.password);
    connection.password = "";
    connection.searchParams.delete("password");
    const container = process.env.PG_CONTAINER;
    if (container) {
      connection.hostname = "127.0.0.1";
      connection.port = "5432";
    }
    const pgDumpBin = container ? null : requirePgTool("pg_dump", { minMajor: 18 }).bin;
    const dumpKey = randomUUID().replaceAll("-", "");
    const args = ["--schema-only", "--restrict-key", dumpKey, "--dbname", connection.href];
    const dump = () => execFileSync(container ? "docker" : pgDumpBin!,
      container ? ["exec", "-e", "PGPASSWORD", container, "pg_dump", ...args] : args, {
        encoding: "utf8",
        maxBuffer: 16 << 20,
        env: { ...process.env, ...(password && { PGPASSWORD: password }) },
      });
    const expected = dump();
    const functions = await readFunctionDefinitions(fresh);
    for (const file of files) {
      // The same way the runner applies the file: a `-- migrate: no-transaction` file (0510, 0701, 0702, 0715) a statement at a time, outside a transaction.
      // 0851 checks the exact five-provider definition and pre-store-credit transaction checks. Rebuild that historical domain
      // on the fully migrated fixture, then restore the 0865 and 0873 definitions before comparing the dump.
      if (file === "0851_payment_gateways_wave2_domain.sql") {
        await fresh.query("alter table base.cm__payment_accounts drop constraint cm_payment_account_provider_domain");
        await fresh.query("alter table base.cm__payment_transactions drop constraint cm_payment_transactions_complete_w2, drop constraint cm_payment_txn_provider_domain_w2, drop constraint cm_required_object_id_w2");
      }
      // 0854 verifies the exact pre-tip equations. Rebuild them before replaying the tipping migration.
      if (file === "0854_landed_cost_constraints.sql") {
        await fresh.query("alter table base.cm__checkouts drop constraint cm_checkout_total_check");
        await fresh.query("alter table base.cm__orders drop constraint cm_order_total_check");
      }
      await assert.doesNotReject(runMigrationFile(fresh, readFileSync(new URL(file, MIGRATIONS), "utf8")), file);
      // 0609 reinstates the two-state email check and 0615 replaces the
      // immutable columns. Restore both additions from 0920 after each replay.
      if (file === "0609_sms_consent.sql" || file === "0615_consent_rehome.sql") {
        await runMigrationFile(fresh, readFileSync(new URL("0920_customer_consent_sources.sql", MIGRATIONS), "utf8"));
      }
      if (file === "0854_landed_cost_constraints.sql") {
        await runMigrationFile(fresh, readFileSync(new URL("0866_checkout_tipping.sql", MIGRATIONS), "utf8"));
      }
      if (file === "0851_payment_gateways_wave2_domain.sql") {
        await runMigrationFile(fresh, readFileSync(new URL("0865_paypal_complete_payments.sql", MIGRATIONS), "utf8"));
        await runMigrationFile(fresh, readFileSync(new URL("0873_order_edit_shipping_and_store_credit_checkout.sql", MIGRATIONS), "utf8"));
      }
      if (file === "0806_catalog_version_domains.sql") {
        await runMigrationFile(fresh, readFileSync(new URL("0879_catalog_version_inventory_shards.sql", MIGRATIONS), "utf8"));
      }
      if (file === "0809_outbox_claim_indexes.sql") {
        await runMigrationFile(fresh, readFileSync(new URL("0867_outbox_email_claim_indexes_v2.sql", MIGRATIONS), "utf8"));
        // 0892 rebuilds both claim indexes once more, with the back-in-stock email topic.
        await runMigrationFile(fresh, readFileSync(new URL("0892_back_in_stock_waitlist.sql", MIGRATIONS), "utf8"));
      }
      // 0892 rebuilt the email claim indexes that 0867 (replayed on its own here) builds with one topic fewer.
      if (file === "0867_outbox_email_claim_indexes_v2.sql") {
        await runMigrationFile(fresh, readFileSync(new URL("0892_back_in_stock_waitlist.sql", MIGRATIONS), "utf8"));
      }
      // Each of these recreates the claim indexes using the set of topics at that release.
      if (["0809_outbox_claim_indexes.sql", "0867_outbox_email_claim_indexes_v2.sql", "0892_back_in_stock_waitlist.sql"].includes(file)) {
        await runMigrationFile(fresh, readFileSync(new URL("0930_reverse_delivery_email.sql", MIGRATIONS), "utf8"));
      }
      if (file === "0876_scale_hot_path_indexes.sql") {
        await runMigrationFile(fresh, readFileSync(new URL("0881_checkouts_cart_org_index.sql", MIGRATIONS), "utf8"));
      }
      // 0716 puts back the two-scope check that 0868 replaces with the per-resource staff scopes.
      if (file === "0716_finance.sql") {
        await runMigrationFile(fresh, readFileSync(new URL("0868_staff_resource_scopes.sql", MIGRATIONS), "utf8"));
      }
      // 0863, 0895 (partially_paid) and 0947 (step 2A rules) patch or replace the rule function 0723 installs.
      if (file === "0723_order_money_ledger.sql") {
        await runMigrationFile(fresh, readFileSync(new URL("0863_manual_payment_capture.sql", MIGRATIONS), "utf8"));
        await runMigrationFile(fresh, readFileSync(new URL("0895_preorder_deposits.sql", MIGRATIONS), "utf8"));
        await runMigrationFile(fresh, readFileSync(new URL("0947_money_ledger_step2_prep.sql", MIGRATIONS), "utf8"));
      }
      if (file === "0835_payment_routing_and_accounts.sql") {
        await runMigrationFile(fresh, readFileSync(new URL("0862_stripe_connect_standard.sql", MIGRATIONS), "utf8"));
      }
      // 0857 drops and recreates tenant_org with the pre-0944 raw current_setting expression; 0944 restores base.archway_org_id().
      if (file === "0857_payment_routing_rules.sql") {
        await runMigrationFile(fresh, readFileSync(new URL("0944_rls_org_helper_and_table_comments.sql", MIGRATIONS), "utf8"));
      }
      // 0855 and 0870 recreate their functions with SET search_path = pg_catalog; 0945 pins pg_temp last.
      if (file === "0855_fraud_provider_accounts_and_evaluations.sql" || file === "0870_archway_shipping_managed.sql") {
        await runMigrationFile(fresh, readFileSync(new URL("0945_harden_shipping_definer_search_path_and_temp.sql", MIGRATIONS), "utf8"));
      }
      if (file === "0736_billing_attempt_decline.sql") {
        const legacy = await fresh.query(`select conname from pg_constraint
          where conrelid = 'base.cm__subscription_billing_attempts'::regclass
          and conname = 'cm__subscription_billing_attempts_status_check'`);
        assert.equal(legacy.rowCount, 1);
        await runMigrationFile(fresh, readFileSync(new URL("0859_billing_attempts_dispatching.sql", MIGRATIONS), "utf8"));
      }
      assert.deepEqual(await readFunctionDefinitions(fresh), functions, `${file} changed function definitions on replay`);
      assert.ok(dump() === expected, `${file} changed the schema on replay`);
    }
  });

  test("0845, 0847 and 0860 rebuild only an invalid index of their own table, and stop on an index of that name they did not build", async () => {
    const cases = [
      { file: "0845_shop_myshopify_domain_unique_ix.sql", ix: "cm__shops_myshopify_domain_ux", table: "base.cm__shops", wrong: "(handle)", other: "base.cm__apps (handle)" },
      { file: "0860_billing_attempts_in_flight_and_acceptance_view.sql", ix: "cm__billing_attempts_one_in_flight_ux",
        table: "base.cm__subscription_billing_attempts", wrong: "(org_id, id)", other: "base.cm__shops (handle)" },
      { file: "0847_apps_platform_app_ux.sql", ix: "cm__apps_org_platform_app_ux", table: "base.cm__apps", wrong: "(org_id, handle)", other: "base.cm__shops (handle)" },
    ];
    const indexState = async (name: string) => (await fresh.query<{ def: string; valid: boolean }>(`select pg_get_indexdef(i.indexrelid) as def, i.indisvalid and i.indisready as valid
      from pg_index i where i.indexrelid = to_regclass($1)`, [`base.${name}`])).rows;
    for (const { file, ix, table, wrong, other } of cases) {
      const sql = readFileSync(new URL(file, MIGRATIONS), "utf8");
      const [canonical] = await indexState(ix);
      assert.ok(canonical?.valid, file);
      // An interrupted CONCURRENTLY build leaves the index invalid: a replay renames it, drops it CONCURRENTLY and builds it again.
      await fresh.query(`update pg_index set indisvalid = false where indexrelid = '${"base." + ix}'::regclass`);
      await runMigrationFile(fresh, sql);
      assert.deepEqual(await indexState(ix), [canonical], `${file} rebuilt the invalid index`);
      assert.deepEqual(await indexState(`${ix}_invalid`), [], `${file} dropped the invalid copy`);
      // A valid index of that name with another definition is not taken for the guarantee: the file stops.
      await fresh.query(`drop index base.${ix}; create unique index ${ix} on ${table} ${wrong}`);
      await assert.rejects(runMigrationFile(fresh, sql), /unexpected definition/, file);
      await fresh.query(`drop index base.${ix}`);
      // A leftover `_invalid` name that is not an invalid index of the table (here, a valid one elsewhere) is never dropped.
      await fresh.query(`create index ${ix}_invalid on ${other}`);
      await assert.rejects(runMigrationFile(fresh, sql), /is not an invalid index/, file);
      await fresh.query(`drop index base.${ix}_invalid`);
      await runMigrationFile(fresh, sql);
      assert.deepEqual(await indexState(ix), [canonical], `${file} built the index again`);
    }
  });

  test("0885 adds the nullable domain challenge and wallet columns, changes no existing row, and replays", async () => {
    const columns = async () => (await fresh.query<{ t: string; c: string; type: string; nullable: string; dflt: string | null }>(`
      select table_name as t, column_name as c, data_type as type, is_nullable as nullable, column_default as dflt from information_schema.columns
      where table_schema = 'base' and ((table_name = 'cm__domains' and column_name in ('verification_token', 'verified_at', 'dns_checked_at'))
        or (table_name = 'cm__shipping_accounts' and column_name in ('wallet_funded_at', 'wallet_method_priority'))) order by table_name, column_name`)).rows;
    const expected = [
      { t: "cm__domains", c: "dns_checked_at", type: "timestamp with time zone", nullable: "YES", dflt: null },
      { t: "cm__domains", c: "verification_token", type: "text", nullable: "YES", dflt: null },
      { t: "cm__domains", c: "verified_at", type: "timestamp with time zone", nullable: "YES", dflt: null },
      { t: "cm__shipping_accounts", c: "wallet_funded_at", type: "timestamp with time zone", nullable: "YES", dflt: null },
      { t: "cm__shipping_accounts", c: "wallet_method_priority", type: "text", nullable: "YES", dflt: null },
    ];
    assert.deepEqual(await columns(), expected);
    // Nothing in the wallet columns can hold a Stripe reference or a key: there is no column for one.
    const { rows } = await fresh.query<{ c: string }>(`select column_name as c from information_schema.columns where table_schema = 'base' and table_name = 'cm__shipping_accounts'`);
    assert.deepEqual(rows.map((r) => r.c).filter((c) => /stripe|payment_method|customer|token|key/.test(c)), []);
    await runMigrationFile(fresh, readFileSync(new URL("0885_self_serve_domains_and_wallet.sql", MIGRATIONS), "utf8"));
    assert.deepEqual(await columns(), expected);
  });

  test("Wave 5 validates the provider, authentication and tip checks", async () => {
    const names = ["cm_payment_account_provider_domain", "cm__payment_accounts_auth_mode_ck",
      "cm__checkouts_tip_minor_ck", "cm__orders_tip_minor_ck"];
    const { rows } = await fresh.query(`select conname from pg_constraint where connamespace = 'base'::regnamespace
      and contype = 'c' and convalidated and conname = any($1::text[])`, [names]);
    assert.deepEqual(rows.map(row => row.conname).sort(), names.sort());
  });

  test("0869 generates segment identities and rejects invalid or duplicate names per shop", async () => {
    const org = randomUUID();
    await fresh.query("begin");
    try {
      await fresh.query("insert into base.orgs (id, name) values ($1, 'Test')", [org]);
      await fresh.query(`insert into base.cm__shops (org_id, name, currency, country, storefront_token_sha256)
        values ($1, 'Test', 'CAD', 'CA', 'abc')`, [org]);
      const insert = (name: string) => fresh.query(`insert into base.cm__customer_segments (org_id, name, query_ast)
        values ($1, $2, '{"combinator":"all","predicates":[{"field":"tag","op":"has","value":"vip"}]}')
        returning uuid_extract_version(id) as kind, legacy_id, version, created_at = updated_at as same_time`, [org, name]);
      const { rows: [row] } = await insert("VIP");
      assert.equal(row.kind, 7);
      assert.ok(BigInt(row.legacy_id) > 0n);
      assert.equal(row.version, 1);
      assert.equal(row.same_time, true);
      for (const name of ["vip", "  ", "x".repeat(121)]) {
        await fresh.query("savepoint invalid");
        await assert.rejects(insert(name), { code: name === "vip" ? "23505" : "23514" });
        await fresh.query("rollback to savepoint invalid; release savepoint invalid");
      }
    } finally {
      await fresh.query("rollback");
    }
  });

  test("PayPal can use every payment route with a complete account identity", async () => {
    const org = randomUUID();
    const account = randomUUID();
    const merchant = randomUUID();
    const cart = randomUUID();
    const checkout = randomUUID();
    const order = randomUUID();
    const customer = randomUUID();
    const contract = randomUUID();
    const cycle = randomUUID();
    const returnId = randomUUID();
    const routed = async (table: string, columns: string, values: string, ...ids: string[]) => {
      const provider = table === "payment_transactions" || table === "provider_events" ? "provider" : "payment_provider";
      const insert = `insert into base.cm__${table} (org_id, ${provider}, provider_account_id, merchant_account_id, ${columns})
        values ($1, 'paypal', $2, $3, ${values})`;
      if (table !== "provider_events") {
        await fresh.query("savepoint unrouted");
        const violation = table === "payment_transactions"
          ? { code: "23514", constraint: "cm_payment_transactions_complete_w2" }
          : { code: table.startsWith("provider_") ? "23502" : "23514" };
        await assert.rejects(fresh.query(insert, [org, null, null, ...ids]), violation, table);
        await fresh.query("rollback to savepoint unrouted; release savepoint unrouted");
      }
      assert.equal((await fresh.query(insert, [org, account, merchant, ...ids])).rowCount, 1, table);
    };

    await fresh.query("begin");
    try {
      await fresh.query("insert into base.orgs (id, name) values ($1, 'Test')", [org]);
      await fresh.query(`insert into base.cm__shops (org_id, name, currency, country, storefront_token_sha256)
        values ($1, 'Test', 'CAD', 'CA', 'abc')`, [org]);
      const accountRow = (provider: string, mode: string, id = randomUUID()) => fresh.query(`insert into base.cm__payment_accounts
        (org_id, id, payment_provider, merchant_ref, live, auth_mode) values ($1, $2, $3, 'test', false, $4)`, [org, id, provider, mode]);
      for (const [provider, mode] of [["unknown", "byok"], ["paypal", "connect_standard"], ["stripe", "oauth_partner"],
        ["adyen", "oauth_partner"], ["paypal", "unknown"]]) {
        await fresh.query("savepoint invalid_account");
        await assert.rejects(accountRow(provider, mode), { code: "23514", constraint: provider === "unknown"
          ? "cm_payment_account_provider_domain" : "cm__payment_accounts_auth_mode_ck" });
        await fresh.query("rollback to savepoint invalid_account; release savepoint invalid_account");
      }
      await accountRow("paypal", "oauth_partner", account);
      await fresh.query(`insert into base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id, external_ref)
        values ($1, 'paypal', $2, $3, 'test')`, [org, account, merchant]);
      await fresh.query(`update base.cm__shops set default_payment_provider = 'paypal', default_payment_account_id = $2,
        wallet_payment_provider = 'paypal', wallet_payment_account_id = $2 where org_id = $1`, [org, account]);
      await fresh.query(`insert into base.cm__carts (org_id, id, token, key_sha256, currency)
        values ($1, $2, 'cart', 'abc', 'CAD')`, [org, cart]);
      await routed("checkouts", "id, cart_id, cart_version, currency, subtotal_minor, lines, expires_at",
        "$4, $5, 1, 'CAD', 100, '[]', now() + interval '1 hour'", checkout, cart);
      await routed("draft_orders", "id, legacy_id, number, currency", "gen_random_uuid(), 1, 1, 'CAD'");
      await routed("orders", `id, legacy_id, number, currency, subtotal_minor, total_minor, financial_status, placed_at,
        provider_payment_id, provider_amount_total_minor`, "$4, 1, 1, 'CAD', 100, 100, 'paid', now(), 'sale', 100", order);
      for (const [table, id] of [["cm__checkouts", checkout], ["cm__orders", order]]) {
        const tip = (amount: number) => fresh.query(`update base.${table} set tip_minor = $2, total_minor = 100 + $2::bigint where id = $1 returning tip_minor`, [id, amount]);
        assert.deepEqual((await fresh.query(`select tip_minor from base.${table} where id = $1`, [id])).rows, [{ tip_minor: "0" }]);
        await fresh.query("savepoint negative_tip");
        await assert.rejects(tip(-1), { code: "23514", constraint: `${table}_tip_minor_ck` });
        await fresh.query("rollback to savepoint negative_tip; release savepoint negative_tip");
        assert.deepEqual((await tip(100)).rows, [{ tip_minor: "100" }]);
      }
      await routed("payment_transactions", `id, order_id, kind, status, amount_minor, currency, provider_event_id,
        provider_object_id, provider_payment_id`, "gen_random_uuid(), $4, 'sale', 'succeeded', 100, 'CAD', 'evt', 'sale', 'sale'", order);
      await routed("payment_attempts", "id, checkout_id, event_id, provider_payment_id, status, amount_minor, currency, attempted_at",
        "gen_random_uuid(), $4, 'failed', 'attempt', 'failed', 100, 'CAD', now()", checkout);
      await routed("agent_payment_attempts", "id, checkout_id, provider_key, amount_minor, currency",
        "gen_random_uuid(), $4, 'attempt', 100, 'CAD'", checkout);
      await routed("refunds", "id, order_id, amount_minor, status", "gen_random_uuid(), $4, 10, 'pending'", order);
      await routed("refund_plans", "request_id, order_id, committed_minor, provider_minor, result", "gen_random_uuid(), $4, 0, 10, '{}'", order);
      await routed("disputes", "id, order_id, provider_dispute_id, kind, amount_minor, currency, reason, status, opened_at",
        "gen_random_uuid(), $4, 'dispute', 'chargeback', 10, 'CAD', 'general', 'needs_response', now()", order);
      await fresh.query(`insert into base.cm__returns (org_id, id, legacy_id, order_id, number, status, requested_by)
        values ($1, $2, 1, $3, 1, 'requested', 'test')`, [org, returnId, order]);
      await routed("return_settlements", "id, return_id, order_id, direction, method, status, amount_minor, currency",
        "gen_random_uuid(), $4, $5, 'charge', 'payment_link', 'pending', 10, 'CAD'", returnId, order);
      await fresh.query("insert into base.cm__customers (org_id, id, legacy_id, email) values ($1, $2, 1, 'test@example.test')", [org, customer]);
      await routed("customer_payment_methods", `id, customer_id, provider_customer_id, provider_payment_method_id,
        brand, last4, exp_month, exp_year, created_at, updated_at`, "gen_random_uuid(), $4, 'customer', 'method', 'visa', '4242', 1, 2030, now(), now()", customer);
      await routed("subscription_contracts", `id, customer_id, legacy_id, status, currency, billing_interval, billing_interval_count,
        delivery_interval, delivery_interval_count, lines, billing_engine, provider_customer_id, provider_payment_method_id`,
        "$4, $5, 1, 'active', 'CAD', 'MONTH', 1, 'MONTH', 1, '[]', 'archway_mit', 'customer', 'method'", contract, customer);
      await routed("subscription_drafts", "id, contract_id, base_version, status, delivery_price_minor, lines",
        "gen_random_uuid(), $4, 1, 'open', 0, '[]'", contract);
      await routed("subscription_cycle_charges", "id, contract_id, cycle_index, idempotency_key, billing_engine",
        "$4, $5, 1, 'claim', 'archway_mit'", cycle, contract);
      await routed("subscription_billing_attempts", `id, contract_id, event_id, status, amount_minor, currency, attempted_at,
        billing_engine, cycle_charge_id, order_id`, "gen_random_uuid(), $4, 'billing', 'success', 100, 'CAD', now(), 'archway_mit', $5, $6", contract, cycle, order);
      await routed("reconcile_findings", "id, identity, kind, first_seen_at, last_seen_at, first_run_id, last_run_id",
        "gen_random_uuid(), 'finding', 'currency_differs', now(), now(), gen_random_uuid(), gen_random_uuid()");
      await routed("provider_events", "event_id, type, payload", "'evt', 'payment', '{}'");
      await routed("provider_operations", "operation_key, operation, request_digest, state", "'key', 'sale', 'digest', 'confirmed'");
      await routed("provider_payouts", "provider_payout_id, kind, status, amount_minor, currency, provider_created_at, livemode",
        "'payout', 'payout', 'paid', 100, 'CAD', now(), false");
      await routed("provider_balance_transactions", `provider_balance_txn_id, provider_type, status, gross_minor,
        fee_minor, net_minor, currency, provider_created_at, livemode`, "'txn', 'charge', 'available', 100, 0, 100, 'CAD', now(), false");
      const acceptance = await fresh.query(`select succeeded_sales, failed_attempts, total_attempts, gross_minor, fee_minor
        from base.cm__payment_acceptance_v where org_id = $1 and merchant_account_id = $2`, [org, merchant]);
      assert.deepEqual(acceptance.rows, [{ succeeded_sales: "1", failed_attempts: "1", total_attempts: "2", gross_minor: "100", fee_minor: "0" }]);
      await routed("provider_finance_state", "feed", "'balance'");
    } finally {
      await fresh.query("rollback");
    }
  });

  // Every table a model declares exists, and every cm__ table has a model.
  test("tables", () => {
    const real = new Set([...catalog.keys()].filter((t) => t.startsWith("cm__") || modelled.has(t)));
    assert.deepEqual([...modelled.keys()].sort(), [...real].sort());
  });

  test("columns: name, type, nullability", () => {
    for (const [name, model] of modelled) {
      assert.deepEqual([...model.columns].sort(), [...(catalog.get(name)?.columns ?? [])].sort(), `${name} columns`);
    }
  });

  test("primary keys", () => {
    for (const [name, model] of modelled) assert.deepEqual(model.primaryKey, catalog.get(name)?.primaryKey, `${name} primary key`);
  });

  test("unique constraints and unique indexes", () => {
    for (const [name, model] of modelled) assert.deepEqual(model.unique, catalog.get(name)?.unique, `${name} unique`);
  });

  test("foreign keys: columns, target, ON DELETE action", () => {
    for (const [name, model] of modelled) assert.deepEqual(model.foreignKeys, catalog.get(name)?.foreignKeys, `${name} foreign keys`);
  });

  test("every core base.cm__* table carries a non-empty COMMENT ON TABLE", async () => {
    const { rows } = await fresh.query<{ relname: string }>(`
      select c.relname
      from pg_catalog.pg_class c
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'base'
        and c.relkind in ('r', 'p')
        and starts_with(c.relname, 'cm__')
        and coalesce(btrim(obj_description(c.oid, 'pg_class')), '') = ''
      order by c.relname`);
    assert.deepEqual(rows.map((r) => r.relname), [], "missing COMMENT ON TABLE on base.cm__* table(s)");
  });

  test("every SECURITY DEFINER function pins pg_temp last in search_path and PUBLIC lacks database TEMPORARY", async () => {
    const { rows: unpinned } = await fresh.query<{ name: string; proconfig: string[] | null }>(`
      select p.oid::regprocedure::text as name, p.proconfig
      from pg_catalog.pg_proc p
      join pg_catalog.pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'base'
        and p.prosecdef
        and not exists (
          select 1 from unnest(coalesce(p.proconfig, '{}')) as cfg
          where cfg ~ '^search_path=.*,\\s*pg_temp$'
        )
      order by name`);
    assert.deepEqual(unpinned, [], "SECURITY DEFINER functions must end search_path with pg_temp");

    const { rows: [tempCheck] } = await fresh.query<{ public_temp: boolean }>(`
      select has_database_privilege('public', current_database(), 'TEMP') as public_temp`);
    assert.equal(tempCheck.public_temp, false, "PUBLIC must not hold TEMPORARY on the migrated database");
  });

  test("db/schema.sql matches fresh migrated and RLS-activated PostgreSQL 18 with zero drift", async () => {
    const committed = readFileSync(SCHEMA_SNAPSHOT_PATH, "utf8");
    const generated = await generateCanonicalSchema(url);
    assert.equal(committed === generated, true, `db/schema.sql drifted from migrated PG18 (${firstDiffSummary(committed, generated)}). Run \`pnpm db:schema:dump\`.`);
  });
});
