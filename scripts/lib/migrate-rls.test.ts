// The tax chain 0724-0732 under row-level security (TAXREC10). Under the forced tenant policies (db/activation/tenant_rls.sql) the schema owner,
// the documented migration account, sees no row: db/0727 and db/0728 ran their row steps over nothing, the runner recorded them, and only
// db/0732 stopped the run, so a later run as a role that sees every row never recovered the lines' tax (#1002 stayed NULL where a
// superuser run gives known 130). The chain stops at its first file, and again at 0727 and 0728, before it changes or records anything.
// Databases are named after DATABASE_URL's.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";
import pg from "pg";
import { runMigrationFile } from "../../src/db/migration-sql.ts";
import { LEDGER, loadMigrations, migrate } from "./migrate.ts";

const base = process.env.DATABASE_URL;
if (!base) throw new Error("Set DATABASE_URL (e.g. postgres://postgres:dev@127.0.0.1:5432/commerce_dev)");
const at = (database: string) => { const u = new URL(base); u.pathname = `/${database}`; return u.toString(); };
const prefix = `${new URL(base).pathname.slice(1)}_rls_${process.pid}`;
const owner = `cm_chain_owner_${process.pid}`;
const all = loadMigrations(new URL("../../db/", import.meta.url));
const org = randomUUID();
// The shapes: automatic Checkout orders, shipping 0, order tax 130, no line tax. #1002 has one placed line (its tax is the order's: known
// 130); #1003 has two (the tax cannot be put on one line: pending until the sweep reads Stripe).
const lone = { order: randomUUID(), checkout: randomUUID(), lines: [randomUUID()] };
const pair = { order: randomUUID(), checkout: randomUUID(), lines: [randomUUID(), randomUUID()] };
const hidden = (file: string) =>
  new RegExp(`(^|: )db/${file} must run as a role that sees every row \\(superuser or BYPASSRLS\\); role ${owner} is subject to row-level security on base\\.cm__orders[^\\n]*: nothing was changed`);

let admin: pg.Client;
const made: string[] = [];
async function connect(name: string, as: "owner" | "superuser" = "superuser") {
  const c = new pg.Client({ connectionString: at(name) });
  await c.connect();
  c.on("notice", () => {});
  if (as === "owner") await c.query(`set role ${owner}`);
  return c;
}
async function clone(label: string) {
  const name = `${prefix}_${label}`;
  made.push(name);
  await admin.query(`create database "${name}" template "${prefix}_0723"`);
  return name;
}
/** The tenant policy of the activation SQL on every tenant table: forced, enabled only (the owner bypasses it), or none. */
async function rowSecurity(name: string, mode: "forced" | "enabled" | "off") {
  const c = await connect(name);
  try {
    await c.query(`do $rls$ declare t text; begin
      for t in select c.relname from pg_class c join pg_attribute a on a.attrelid = c.oid
          where c.relnamespace = 'base'::regnamespace and c.relkind in ('r', 'p') and starts_with(c.relname, 'cm__')
            and a.attname = 'org_id' and a.atttypid = 'uuid'::regtype and not a.attisdropped
            and c.relname not in ('cm__shops', 'cm__schema_migrations', 'cm__reconcile_schedule', 'cm__shop_cron_schedule') loop
        execute format('alter table only base.%I ${mode === "off" ? "disable" : "enable"} row level security', t);
        execute format('alter table only base.%I ${mode === "forced" ? "" : "no"} force row level security', t);
        execute format('drop policy if exists tenant_org on base.%I', t);
        ${mode === "off" ? "" : `execute format($p$create policy tenant_org on base.%I
          using (org_id = (select nullif(current_setting('app.org_id', true), '')::uuid))
          with check (org_id = (select nullif(current_setting('app.org_id', true), '')::uuid))$p$, t);`}
      end loop; end $rls$`);
  } finally {
    await c.end();
  }
}
/** The runner over `files` as the owner (`bypass`: given BYPASSRLS) or the superuser the test connects as. */
async function run(name: string, as: "owner" | "bypass" | "superuser", files = all) {
  await admin.query(`alter role ${owner} ${as === "bypass" ? "bypassrls" : "nobypassrls"}`);
  const c = await connect(name, as === "superuser" ? "superuser" : "owner");
  try {
    return await migrate(c, files);
  } finally {
    await c.end();
  }
}
/** What a run could change: the ledger, the schema of base, and every order line. */
async function snapshot(name: string) {
  const c = await connect(name);
  try {
    return (await c.query(`select
      (select string_agg(name, ',' order by name) from ${LEDGER}) as ledger,
      (select md5(string_agg(table_name || '.' || column_name || ':' || data_type, ',' order by table_name, column_name))
        from information_schema.columns where table_schema = 'base') as columns,
      (select md5(string_agg(oid::regprocedure::text || md5(prosrc), ',' order by oid::regprocedure::text)) from pg_proc
        where pronamespace = 'base'::regnamespace) as routines,
      (select md5(string_agg(indexrelid::regclass::text, ',' order by indexrelid::regclass::text)) from pg_index
        where indrelid::regclass::text like 'base.%') as indexes,
      (select md5(string_agg(to_jsonb(l)::text, ',' order by l.org_id, l.id)) from base.cm__order_lines l) as lines`)).rows[0];
  } finally {
    await c.end();
  }
}
/** The recovered tax of the two orders: state and amount of each line. */
async function recovered(name: string) {
  const c = await connect(name);
  try {
    const state = async (id: string) => (await c.query("select tax_recovery_state || ' ' || coalesce(edited_tax_minor::text, '-') as s from base.cm__order_lines where id = $1", [id])).rows[0].s;
    return { lone: await state(lone.lines[0]), pair: [await state(pair.lines[0]), await state(pair.lines[1])] };
  } finally {
    await c.end();
  }
}
/** The files of the tax chain (0724-0732) the ledger records. A later file (db/0733 on) is no part of the chain and is not listed. */
const ledgerHas = async (name: string) => {
  const c = await connect(name);
  try { return (await c.query(`select name from ${LEDGER} where name >= '0724' and name < '0733' order by name`)).rows.map((r) => r.name.slice(0, 4)); } finally { await c.end(); }
};
const SUPERUSER_RESULT = { lone: "known 130", pair: ["pending -", "pending -"] };

before(async () => {
  admin = new pg.Client({ connectionString: at("postgres") });
  await admin.connect();
  await admin.query(`drop role if exists ${owner}`);
  await admin.query(`create role ${owner} nologin`);
  made.push(`${prefix}_0723`);
  await admin.query(`create database "${prefix}_0723"`);
  const c = await connect(`${prefix}_0723`);
  try {
    await migrate(c, all.filter((m) => m.name < "0724"));
    await c.query("insert into base.orgs (id, name) values ($1, 'chain')", [org]);
    await c.query("insert into base.cm__shops (org_id, name, currency, storefront_token_sha256) values ($1, 'chain', 'CAD', md5($2::text))", [org, org]);
    for (const [i, o] of [lone, pair].entries()) {
      const cart = randomUUID();
      await c.query("insert into base.cm__carts (org_id, id, token, key_sha256, currency) values ($1, $2, $3, md5($4::text), 'CAD')", [org, cart, cart, cart]);
      await c.query(
        `insert into base.cm__checkouts (org_id, id, cart_id, cart_version, currency, expires_at, lines, subtotal_minor)
           values ($1, $2, $3, 1, 'CAD', now(), '[]', 1000)`,
        [org, o.checkout, cart],
      );
      await c.query(
        `insert into base.cm__orders (org_id, id, legacy_id, number, currency, subtotal_minor, shipping_minor, tax_minor, total_minor,
           stripe_amount_total_minor, financial_status, stripe_checkout_session_id, checkout_id, placed_at)
           values ($1, $2, $3, $4, 'CAD', 1000, 0, 130, 1130, 1130, 'paid', $5, $6, now())`,
        [org, o.order, 1002 + i, 1002 + i, `cs_${o.order}`, o.checkout],
      );
      for (const line of o.lines) {
        await c.query(
          `insert into base.cm__order_lines (org_id, id, order_id, product_title, variant_title, quantity, unit_price_minor)
             values ($1, $2, $3, 'Mug', 'Blue', 1, $4)`,
          [org, line, o.order, 1000 / o.lines.length],
        );
      }
    }
    // The documented migration account: owns the schema and every object in it, not a superuser, no BYPASSRLS.
    await c.query(`do $own$ declare r record; begin
      alter schema base owner to ${owner};
      for r in select c.oid::regclass as n from pg_class c where c.relnamespace = 'base'::regnamespace and c.relkind in ('r', 'p', 'v', 'm') loop
        execute format('alter table %s owner to ${owner}', r.n); end loop;
      for r in select c.oid::regclass as n from pg_class c where c.relnamespace = 'base'::regnamespace and c.relkind = 'S'
          and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype in ('a', 'i')) loop
        execute format('alter sequence %s owner to ${owner}', r.n); end loop;
      for r in select p.oid::regprocedure as n from pg_proc p where p.pronamespace = 'base'::regnamespace loop
        execute format('alter routine %s owner to ${owner}', r.n); end loop;
      for r in select t.oid::regtype as n from pg_type t where t.typnamespace = 'base'::regnamespace and t.typtype in ('e', 'd') loop
        execute format('alter type %s owner to ${owner}', r.n); end loop;
    end $own$`);
  } finally {
    await c.end();
  }
});
after(async () => {
  for (const name of made) await admin.query(`drop database if exists "${name}" with (force)`);
  await admin.query(`drop role if exists ${owner}`);
  await admin.end();
});

describe("the tax chain 0724-0732 and row-level security", () => {
  test("the owner under forced row-level security: the chain stops at db/0724 with the role named, no file recorded, nothing changed", async () => {
    const name = await clone("forced");
    await rowSecurity(name, "forced");
    const was = await snapshot(name);
    const error = await run(name, "owner").then(() => null, (e: Error) => e);
    assert.ok(error, "the run stops");
    assert.match(error.message, hidden("0724"));
    assert.deepEqual(await ledgerHas(name), [], "the ledger has none of 0724-0732");
    assert.deepEqual(await snapshot(name), was, "nothing changed");
  });

  test("0724-0726 applied before the policies, then the owner under forced row-level security: it stops at db/0727, nothing changed", async () => {
    const name = await clone("partial");
    await run(name, "superuser", all.filter((m) => m.name < "0727"));
    await rowSecurity(name, "forced");
    const was = await snapshot(name);
    const error = await run(name, "owner").then(() => null, (e: Error) => e);
    assert.ok(error, "the run stops");
    assert.match(error.message, hidden("0727"));
    assert.deepEqual(await ledgerHas(name), ["0724", "0725", "0726"]);
    assert.deepEqual(await snapshot(name), was, "nothing changed");
  });

  test("db/0728 run alone by the owner under forced row-level security stops before it changes anything", async () => {
    const name = await clone("alone");
    await run(name, "superuser", all.filter((m) => m.name < "0728"));
    await rowSecurity(name, "forced");
    const was = await snapshot(name);
    await admin.query(`alter role ${owner} nobypassrls`);
    const c = await connect(name, "owner");
    const error = await runMigrationFile(c, readFileSync(new URL("../../db/0728_renewal_tax_recovery.sql", import.meta.url), "utf8"))
      .then(() => null, (e: Error) => e).finally(() => c.end());
    assert.ok(error, "db/0728 stops");
    assert.match(error.message, hidden("0728"));
    assert.deepEqual(await snapshot(name), was, "nothing changed");
  });

  for (const [label, mode, as] of [
    ["bypass", "forced", "bypass"],
    ["superuser", "forced", "superuser"],
    ["enabled", "enabled", "owner"],
    ["off", "off", "owner"],
  ] as const) {
    test(`${as === "bypass" ? "the owner with BYPASSRLS" : as} under ${mode === "off" ? "no" : mode} row-level security: the whole chain applies and recovers the tax as a superuser run does`, async () => {
      const name = await clone(label);
      await rowSecurity(name, mode);
      await run(name, as);
      assert.deepEqual(await ledgerHas(name), ["0724", "0725", "0726", "0727", "0728", "0729", "0730", "0731", "0732"]);
      assert.deepEqual(await recovered(name), SUPERUSER_RESULT);
    });
  }

  // docs/migrations.md: a run of 0727 or 0728 that stopped (a lock not got, a lost connection) is run again from its first statement. Running
  // them again after a complete run changes nothing. (Re-running them to recover a database a hidden role migrated is not supported: TAXREC11.)
  test("db/0727 and db/0728 run again after a complete run change nothing", async () => {
    const name = await clone("again");
    await run(name, "superuser");
    const c = await connect(name);
    const file = (n: string) => readFileSync(new URL(`../../db/${all.find((m) => m.name.startsWith(n))!.name}`, import.meta.url), "utf8");
    try {
      assert.deepEqual(await recovered(name), SUPERUSER_RESULT);
      const once = await snapshot(name);
      await runMigrationFile(c, file("0727"));
      await runMigrationFile(c, file("0728"));
      assert.deepEqual(await snapshot(name), once, "the second run changed nothing");
    } finally {
      await c.end();
    }
  });

  // The preflight's first line said "it sees every row" after checking five tables, while the chain and the
  // skipped-line listing read nine. Forced policies on order lines alone: the preflight as the owner does not claim it, names the table, exits 1.
  test("the preflight as the owner with forced row-level security on order lines only does not say it sees every row", async () => {
    const name = await clone("lines");
    await run(name, "superuser");
    const c = await connect(name);
    try {
      await c.query("alter table base.cm__order_lines enable row level security, force row level security");
    } finally {
      await c.end();
    }
    await admin.query(`alter role ${owner} nobypassrls`);
    const url = new URL(at(name));
    url.searchParams.set("options", `-c role=${owner}`);
    const { DATABASE_URL_UNPOOLED: _p, ...env } = process.env;
    const out = await promisify(execFile)(process.execPath, ["scripts/number-money-timeline.ts", "--list"], { env: { ...env, DATABASE_URL: url.href } })
      .then((r) => ({ code: 0, ...r }), (e: { code: number; stdout: string; stderr: string }) => e);
    assert.equal(out.code, 1);
    assert.match(out.stdout, new RegExp(`^connected to database ${name} as role ${owner}: row-level security hides rows from it`, "m"));
    assert.doesNotMatch(out.stdout, /it sees every row/);
    assert.match(out.stderr, /Row-level security is active for role \S+ on base\.cm__order_lines:/);
  });

  test("an empty database: the runner applies every file of db/", async () => {
    const name = `${prefix}_fresh`;
    made.push(name);
    await admin.query(`create database "${name}"`);
    const c = await connect(name);
    try {
      const report = await migrate(c, all);
      assert.equal(report.applied.length + report.adopted.length, all.length);
      const routingState = async () => (await c.query(`select c.relname, c.relrowsecurity, c.relforcerowsecurity, p.polname
        from pg_class c join pg_policy p on p.polrelid = c.oid
        where c.relnamespace = 'base'::regnamespace
          and c.relname in ('cm__payment_routing_rules', 'cm__payment_routing_fallbacks') order by c.relname`)).rows;
      const initial = await routingState();
      assert.deepEqual(initial, ["cm__payment_routing_fallbacks", "cm__payment_routing_rules"].map(relname =>
        ({ relname, relrowsecurity: true, relforcerowsecurity: true, polname: "tenant_org" })));
      for (const file of ["0857_payment_routing_rules.sql", "0859_billing_attempts_dispatching.sql",
        "0860_billing_attempts_in_flight_and_acceptance_view.sql"]) {
        const sql = readFileSync(new URL("../../db/" + file, import.meta.url), "utf8");
        await runMigrationFile(c, sql);
        await runMigrationFile(c, sql);
      }
      assert.deepEqual(await routingState(), initial);
    } finally {
      await c.end();
    }
  });
});
