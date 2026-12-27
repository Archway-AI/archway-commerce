// The migration runner and its command line, on throwaway databases (named after DATABASE_URL's, so use commerce_f3...).
// Covers: a fresh database, a database built from the old 0001 (commit 9829e9b), a second run, an applied file that changed,
// out-of-order and missing files, a failing file, two runners at once, and seeding only with --seed.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { isNoTransaction, runMigrationFile } from "../../src/db/migration-sql.ts";
import { inventory, policyGaps } from "../../src/db/tenant-rls-catalog-test-support.ts";
import { loadCommerceMigrations } from "./commerce-migrations.ts";
import { LEDGER, loadMigrations, migrate, MigrationError, unwrapTransaction } from "./migrate.ts";
import { loadMigrations as loadTemplateMigrations } from "./test-templates.ts";

const run = promisify(execFile);
const base = process.env.DATABASE_URL;
if (!base) throw new Error("Set DATABASE_URL (e.g. postgres://postgres:dev@127.0.0.1:54417/commerce_f3)");
const at = (database: string) => { const u = new URL(base); u.pathname = `/${database}`; return u.toString(); };
const prefix = `${new URL(base).pathname.slice(1)}_mig_${process.pid}`;
const REAL = new URL("../../db/", import.meta.url);
const ROOT = new URL("../../", import.meta.url).pathname;
/** Whether this checkout has the commit. A squashed public export does not have the commits before the squash. */
function hasGitCommit(sha: string): boolean {
  try { execFileSync("git", ["-C", ROOT, "cat-file", "-e", `${sha}^{commit}`], { stdio: "ignore" }); return true; } catch { return false; }
}

let admin: pg.Client;
let counter = 0;
const made: string[] = [];
const dirs: string[] = [];

async function freshDatabase() {
  const name = `${prefix}_${++counter}`;
  await admin.query(`create database "${name}"`);
  made.push(name);
  const client = new pg.Client({ connectionString: at(name) });
  await client.connect();
  client.on("notice", () => {});
  return { name, url: at(name), client };
}
/** A copy of db/ with the given files taken out and extra files put in, as a URL ending in "/". */
function dbDir(opts: { without?: string[]; extra?: Record<string, string> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "f3-db-"));
  dirs.push(dir);
  cpSync(REAL, dir, { recursive: true });
  for (const f of opts.without ?? []) rmSync(join(dir, f));
  for (const [f, sql] of Object.entries(opts.extra ?? {})) writeFileSync(join(dir, f), sql);
  return pathToFileURL(`${dir}/`);
}
const ledger = async (client: pg.Client) => (await client.query(`select name, checksum, applied_at from ${LEDGER} order by name`)).rows;
const exists = async (client: pg.Client, table: string) => (await client.query("select to_regclass($1) as t", [table])).rows[0].t !== null;
/** Columns, indexes and triggers of schema base, as sorted text, to compare two databases. */
async function shape(client: pg.Client) {
  const q = async (sql: string) => (await client.query(sql)).rows.map((r) => Object.values(r).join("|")).sort();
  return {
    columns: await q(`select table_name, column_name, data_type, is_nullable, column_default from information_schema.columns where table_schema = 'base' and table_name <> 'cm__schema_migrations'`),
    indexes: await q(`select indexname, indexdef from pg_indexes where schemaname = 'base' and tablename <> 'cm__schema_migrations'`),
    triggers: await q(`select c.relname, tg.tgname from pg_trigger tg join pg_class c on c.oid = tg.tgrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'base' and not tg.tgisinternal and c.relname <> 'cm__schema_migrations'`),
  };
}

before(async () => { admin = new pg.Client({ connectionString: at("postgres") }); await admin.connect(); });
after(async () => {
  for (const name of made) await admin.query(`drop database if exists "${name}" with (force)`);
  await admin.end();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("unwrapTransaction", () => {
  test("takes off a leading BEGIN; and a trailing COMMIT; and nothing else", () => {
    assert.equal(unwrapTransaction("-- c\nBEGIN;\nselect 1;\nCOMMIT;\n"), "-- c\nselect 1;\n");
    assert.equal(unwrapTransaction("select 1;\nselect 2;"), "select 1;\nselect 2;");
    assert.equal(unwrapTransaction("BEGIN;\nselect 1;"), "BEGIN;\nselect 1;", "a BEGIN with no closing COMMIT stays as it is");
  });
});

describe("a fresh database", () => {
  test("gets every file of db/ once, in order, and a ledger row with each file's sha256", async () => {
    const { client } = await freshDatabase();
    try {
      const migrations = loadMigrations(REAL);
      const report = await migrate(client, migrations);
      assert.deepEqual(report.applied, migrations.map((m) => m.name));
      assert.deepEqual((await ledger(client)).map((r) => [r.name, r.checksum]), migrations.map((m) => [m.name, m.checksum]));
      for (const name of ["0003_hardening.sql", "0090_notifications.sql", "0091_customer_fields.sql", "0092_order_timeline.sql",
        "0093_locations.sql", "0094_shop_details.sql", "0095_manual_payments.sql"]) {
        assert.ok(report.applied.includes(name), name);
      }
      assert.ok(await exists(client, "base.cm__shops"));
      assert.ok(migrations.some(m => m.name === "0140_shop_settings.sql"));
      assert.ok(await exists(client, "base.cm__shop_secrets"));
      assert.deepEqual(migrations.map((m) => m.name), [...migrations.map((m) => m.name)].sort());
    } finally { await client.end(); }
  });

  test("works with or without 0002: files 0000, 0001 and 0003 alone apply in order, and a 0002 between them lands between them", async () => {
    const without = await freshDatabase();
    const withTwo = await freshDatabase();
    try {
      const keep = ["0000_scratch_core.sql", "0001_core.sql", "0003_hardening.sql"];
      const others = loadMigrations(REAL).map((m) => m.name).filter((n) => !keep.includes(n));
      const a = await migrate(without.client, loadMigrations(dbDir({ without: others })));
      assert.deepEqual(a.applied, keep);
      const b = await migrate(withTwo.client, loadMigrations(dbDir({ without: others, extra: { "0002_probe.sql": "CREATE TABLE base.cm__f3_probe (i int);" } })));
      assert.deepEqual(b.applied, ["0000_scratch_core.sql", "0001_core.sql", "0002_probe.sql", "0003_hardening.sql"]);
      assert.ok(await exists(withTwo.client, "base.cm__f3_probe"));
    } finally { await without.client.end(); await withTwo.client.end(); }
  });

  test("a second run changes nothing", async () => {
    const { client } = await freshDatabase();
    try {
      const migrations = loadMigrations(REAL);
      await migrate(client, migrations);
      const before = await ledger(client);
      const again = await migrate(client, migrations);
      assert.deepEqual([again.applied, again.adopted, again.pending], [[], [], []]);
      assert.deepEqual(await ledger(client), before, "same rows, same applied_at");
    } finally { await client.end(); }
  });

  test("two runners at the same moment apply each file once and neither fails", async () => {
    const { name, client } = await freshDatabase();
    const other = new pg.Client({ connectionString: at(name) });
    await other.connect();
    try {
      const migrations = loadMigrations(REAL);
      const [x, y] = await Promise.all([migrate(client, migrations), migrate(other, migrations)]);
      assert.equal(x.applied.length + y.applied.length, migrations.length);
      assert.equal((await ledger(client)).length, migrations.length);
    } finally { await client.end(); await other.end(); }
  });
});

test("PayPal, tipping, email claim, staff scope and managed shipping migrations run outside a transaction", () => {
  for (const name of ["0865_paypal_complete_payments.sql", "0866_checkout_tipping.sql", "0867_outbox_email_claim_indexes_v2.sql", "0868_staff_resource_scopes.sql", "0870_archway_shipping_managed.sql"]) {
    assert.ok(isNoTransaction(readFileSync(new URL(name, REAL), "utf8")), `${name} needs -- migrate: no-transaction`);
  }
});

describe("a file that builds an index concurrently (VRET MED 6)", () => {
  const MARK = "-- migrate: no-transaction\n";
  const base0 = (extra: Record<string, string>) => {
    const keep = ["0000_scratch_core.sql", "0001_core.sql"];
    const others = loadMigrations(REAL).map((m) => m.name).filter((n) => !keep.includes(n));
    return loadMigrations(dbDir({ without: others, extra }));
  };

  test("is run outside a transaction, a statement at a time, and recorded after it", async () => {
    const { client } = await freshDatabase();
    try {
      const report = await migrate(client, base0({
        "0002_probe.sql": "CREATE TABLE base.cm__f3_probe (i int, j int);\n",
        "0003_probe_ix.sql": `${MARK}-- a comment; with a semicolon\nCREATE INDEX CONCURRENTLY f3_probe_i_ix ON base.cm__f3_probe (i);\nCREATE UNIQUE INDEX CONCURRENTLY f3_probe_j_ux ON base.cm__f3_probe (j) WHERE j IS NOT NULL;\n`,
      }));
      assert.deepEqual(report.applied, ["0000_scratch_core.sql", "0001_core.sql", "0002_probe.sql", "0003_probe_ix.sql"]);
      const ix = (await client.query("select i.indexrelid::regclass::text as name, i.indisvalid from pg_index i where i.indrelid = 'base.cm__f3_probe'::regclass order by 1")).rows;
      assert.deepEqual(ix.map((r) => [r.name, r.indisvalid]), [["base.f3_probe_i_ix", true], ["base.f3_probe_j_ux", true]]);
      assert.ok((await ledger(client)).some((r) => r.name === "0003_probe_ix.sql"));
    } finally { await client.end(); }
  });

  test("that fails part way is not recorded, and run again after the cause is gone it finishes", async () => {
    const { client } = await freshDatabase();
    try {
      const files = {
        "0002_probe.sql": "CREATE TABLE base.cm__f3_probe (i int, j int);\nINSERT INTO base.cm__f3_probe VALUES (1, 7), (2, 7);\n",
        "0003_probe_ix.sql": `${MARK}DROP INDEX CONCURRENTLY IF EXISTS base.f3_probe_i_ix;\nCREATE INDEX CONCURRENTLY f3_probe_i_ix ON base.cm__f3_probe (i);\nDROP INDEX CONCURRENTLY IF EXISTS base.f3_probe_j_ux;\nCREATE UNIQUE INDEX CONCURRENTLY f3_probe_j_ux ON base.cm__f3_probe (j);\n`,
      };
      await assert.rejects(migrate(client, base0(files)), (e: Error) => e instanceof MigrationError && /0003_probe_ix\.sql failed/.test(e.message));
      assert.ok(!(await ledger(client)).some((r) => r.name === "0003_probe_ix.sql"), "a failed file has no ledger row");
      await client.query("DELETE FROM base.cm__f3_probe WHERE i = 2");
      const report = await migrate(client, base0(files));
      assert.deepEqual(report.applied, ["0003_probe_ix.sql"]);
      const bad = (await client.query("select count(*)::int as n from pg_index where indrelid = 'base.cm__f3_probe'::regclass and not indisvalid")).rows[0].n;
      assert.equal(bad, 0, "the leftover invalid index of the first try was dropped and built again");
    } finally { await client.end(); }
  });

  test("the real db/ files keep exclusive-lock work out of a transaction: the returns tables, then each index concurrently, then the old constraint goes", () => {
    const files = loadMigrations(REAL).filter((m) => /returns|fulfillment_order_returns|order_lines_return/.test(m.name) || m.sql.includes("CONCURRENTLY"));
    const by = (n: string) => files.find((m) => m.name.includes(n))!;
    const main = by("returns_exchanges_portal");
    assert.ok(!/CREATE\s+(UNIQUE\s+)?INDEX\s+(?!.*cm__return)(?!IF)/i.test(main.sql.replace(/CREATE (UNIQUE )?INDEX cm__return_(settlements|exchange_lines|lines)\w* ON base\.cm__return/g, "")), "0700 builds no index on a table that already holds rows");
    assert.ok(!/DROP CONSTRAINT/i.test(main.sql), "0700 does not drop the old unique constraint");
    const concurrent = loadMigrations(REAL).filter((m) => /CREATE\s+(UNIQUE\s+)?INDEX\s+CONCURRENTLY/i.test(m.sql));
    assert.ok(concurrent.length >= 2, "the indexes are built concurrently");
    assert.ok(concurrent.some((m) => m.name.startsWith("0715_")), "0715 builds its index on cm__outbox (which grows) concurrently, as 0510 does");
    for (const m of concurrent) assert.ok(m.sql.startsWith(MARK) || m.sql.split("\n").some((l) => l.trim() === MARK.trim()), `${m.name} carries the no-transaction marker`);
    const drop = loadMigrations(REAL).find((m) => /DROP CONSTRAINT/i.test(m.sql) && /cm__fulfillment_orders/.test(m.sql) && m.name > main.name);
    assert.ok(drop, "a later file drops the old constraint");
    // The indexes that take over from the old constraint, by name (the ones the dropping file checks); other files build their own indexes on
    // cm__order_lines and cm__fulfillment_orders concurrently too (0727's pending-tax index, for one), which replace nothing.
    const replacing = concurrent.filter((m) => /INDEX\s+CONCURRENTLY\s+(IF NOT EXISTS\s+)?cm__(order_lines_return_ix|fulfillment_orders_(order|return)_loc_ux)\b/i.test(m.sql));
    assert.ok(replacing.length >= 2 && replacing.every((m) => m.name < drop!.name), "the new indexes exist before the old constraint goes");
    assert.ok(/indisvalid/.test(drop!.sql), "and it checks they are valid first");
  });
});

describe("a database built from the old 0001 (9829e9b)", { skip: hasGitCommit("9829e9b") ? false : "pre-squash commit 9829e9b not present in this checkout" }, () => {
  const oldCore = () => {
    try { return execFileSync("git", ["-C", ROOT, "show", "9829e9b:db/0001_core.sql"], { encoding: "utf8", maxBuffer: 16 << 20 }); }
    catch (error) { throw new Error(`Cannot read db/0001_core.sql at 9829e9b from git (${(error as Error).message}). Fetch the full history.`); }
  };
  const SHOP = "00000000-0000-4000-8000-0000000000aa";
  async function oldDatabase() {
    const d = await freshDatabase();
    await d.client.query(readFileSync(new URL("0000_scratch_core.sql", REAL), "utf8"));
    await d.client.query(oldCore());
    await d.client.query(`insert into base.orgs (id, name) values ('${SHOP}', 'Old shop');
      insert into base.cm__shops (org_id, name, currency, country, storefront_token_sha256) values ('${SHOP}', 'Old shop', 'CAD', 'CA', 'abc')`);
    return d;
  }

  test("starts without flat_shipping_minor and cm__carts_token_ix, as the review found", async () => {
    const { client } = await oldDatabase();
    try {
      assert.equal((await client.query("select 1 from information_schema.columns where table_name = 'cm__shops' and column_name = 'flat_shipping_minor'")).rowCount, 0);
      assert.equal((await client.query("select 1 from pg_indexes where indexname = 'cm__carts_token_ix'")).rowCount, 0);
    } finally { await client.end(); }
  });

  test("is refused without --adopt-existing, and nothing changes", async () => {
    const { client } = await oldDatabase();
    try {
      await assert.rejects(migrate(client, loadMigrations(REAL)), (e: Error) => e instanceof MigrationError && /--adopt-existing/.test(e.message));
      assert.equal(await exists(client, LEDGER), false, "no ledger was made");
      assert.equal((await client.query("select 1 from pg_trigger where tgname like '%append_only'")).rowCount, 0);
    } finally { await client.end(); }
  });

  test("with --adopt-existing it records 0000 and 0001, applies the rest, keeps its data, and ends up shaped like a fresh database", async () => {
    const old = await oldDatabase();
    const fresh = await freshDatabase();
    try {
      const migrations = loadMigrations(REAL);
      const report = await migrate(old.client, migrations, { adoptExisting: true });
      assert.deepEqual(report.adopted, ["0000_scratch_core.sql", "0001_core.sql"]);
      assert.deepEqual(report.applied, migrations.map((m) => m.name).filter((n) => n > "0001_core.sql"));
      const shop = (await old.client.query("select name, flat_shipping_minor::text as flat from base.cm__shops")).rows;
      assert.deepEqual(shop, [{ name: "Old shop", flat: "0" }], "the existing shop kept, with the new column at its default");
      await migrate(fresh.client, migrations);
      assert.deepEqual(await shape(old.client), await shape(fresh.client));
      assert.deepEqual((await ledger(old.client)).map((r) => r.name), (await ledger(fresh.client)).map((r) => r.name));
      const again = await migrate(old.client, migrations);
      assert.deepEqual([again.applied, again.adopted], [[], []]);
    } finally { await old.client.end(); await fresh.client.end(); }
  });

  test("R7: an interruption while the legacy files are recorded leaves no ledger, and a retry adopts both", async () => {
    const { client } = await oldDatabase();
    try {
      const migrations = loadMigrations(REAL);
      // The second legacy row cannot be written (its checksum breaks the ledger's CHECK), after the first one was.
      const broken = migrations.map((m) => (m.name === "0001_core.sql" ? { ...m, checksum: "not-a-checksum" } : m));
      await assert.rejects(migrate(client, broken, { adoptExisting: true }));
      assert.equal(await exists(client, LEDGER), false, "the ledger and the first adopted row were rolled back with the second");
      const report = await migrate(client, migrations, { adoptExisting: true });
      assert.deepEqual(report.adopted, ["0000_scratch_core.sql", "0001_core.sql"]);
      assert.deepEqual((await ledger(client)).map((r) => r.name), migrations.map((m) => m.name));
    } finally { await client.end(); }
  });

  test("R7: a database that has cm__shops but not the rest of 0001 is refused as a legacy baseline, and nothing changes", async () => {
    const { client } = await oldDatabase();
    try {
      await client.query("drop table base.cm__shop_policies");
      await assert.rejects(migrate(client, loadMigrations(REAL), { adoptExisting: true }), (e: Error) => e instanceof MigrationError && /cm__shop_policies/.test(e.message));
      assert.equal(await exists(client, LEDGER), false);
    } finally { await client.end(); }
  });

  test("--dry-run says what it would do and writes nothing", async () => {
    const { client } = await oldDatabase();
    try {
      const report = await migrate(client, loadMigrations(REAL), { adoptExisting: true, dryRun: true });
      assert.deepEqual(report.adopted, ["0000_scratch_core.sql", "0001_core.sql"]);
      assert.ok(report.pending.includes("0003_hardening.sql"));
      assert.equal(await exists(client, LEDGER), false);
    } finally { await client.end(); }
  });
});

test("restores Base holds that Commerce expired and preserves existing receipts on replay", async () => {
  const { client } = await freshDatabase();
  try {
    const migrations = loadMigrations(REAL);
    const repair = "0513_restore_expired_base_requests.sql";
    await migrate(client, migrations.filter((migration) => migration.name < repair));
    const org = "00000000-0000-4000-8000-0000000000ad";
    await client.query("insert into base.orgs (id, name) values ($1, 'Shop')", [org]);
    await client.query(`
      insert into base.cm__gov_requests (org_id, id, action, params, params_sha256, moves_money, level,
        requester, requester_id, idempotency_key, status, executor, reason, base_request_id, expires_at)
      select $1, gen_random_uuid(), 'cm.payment.refund', '{}', repeat('a', 64), true, 1,
        '{}', 'requester', key, status, executor, 'Refund', base_id, now() - interval '1 day'
      from (values ('base', 'expired', 'base', 'breq_old'), ('local', 'expired', 'commerce', null),
        ('closed', 'closed', 'base', 'breq_closed')) as examples(key, status, executor, base_id)`, [org]);
    await client.query(`
      insert into base.cm__gov_receipts (org_id, id, request_id, mode, action, event, requester_id, requester_display, params_sha256)
      select org_id, gen_random_uuid(), id, 'base', action, 'expired', requester_id, 'Requester', params_sha256
      from base.cm__gov_requests where org_id = $1 and idempotency_key = 'base'`, [org]);

    const requests = async () => (await client.query(`
      select idempotency_key, status, updated_at from base.cm__gov_requests where org_id = $1 order by idempotency_key`, [org])).rows;
    const receipts = async () => (await client.query("select * from base.cm__gov_receipts where org_id = $1", [org])).rows;
    const priorReceipts = await receipts();
    await migrate(client, migrations);
    const repaired = await requests();
    assert.deepEqual(repaired.map(({ idempotency_key, status }) => [idempotency_key, status]), [
      ["base", "pending"], ["closed", "closed"], ["local", "expired"],
    ]);
    const repairSql = readFileSync(new URL(repair, REAL), "utf8");
    await client.query(repairSql);
    assert.deepEqual(await requests(), repaired);
    assert.deepEqual(await receipts(), priorReceipts);
  } finally { await client.end(); }
});

describe("refusals", () => {
  test("an applied file whose content changed is refused, with the file named, and nothing runs", async () => {
    const { client } = await freshDatabase();
    try {
      const dir = dbDir();
      await migrate(client, loadMigrations(dir));
      const file = new URL("0003_hardening.sql", dir);
      writeFileSync(file, readFileSync(file, "utf8") + "\n-- edited after it was applied\n");
      writeFileSync(new URL("0199_next.sql", dir), "CREATE TABLE base.cm__f3_next (i int);");
      await assert.rejects(migrate(client, loadMigrations(dir)), (e: Error) => e instanceof MigrationError && /0003_hardening\.sql was applied with a different content/.test(e.message));
      assert.equal(await exists(client, "base.cm__f3_next"), false, "a later file did not run past the refusal");
    } finally { await client.end(); }
  });

  // Only a recorded checksum KNOWN to be an earlier lane text of 0724-0732
  // (scripts/lib/obsolete-lane-revisions.ts) earns the advice to re-seed. Any other mismatch says which side is obsolete no more than a changed
  // local file does, so the refusal asks to verify the checkout and the ledger and gives no advice to delete data.
  describe("a changed file of the 0724-0732 chain", () => {
    const real = readFileSync(new URL("0724_tax_recalculation.sql", REAL));
    const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
    const at0724 = (checksum: string) => [{ name: "0723_order_money_ledger.sql", sql: "select 1;", checksum: "a".repeat(64) }, { name: "0724_tax_recalculation.sql", sql: "select 1;", checksum }];
    const refusal = async (recorded: string, now: string) => {
      const { client } = await freshDatabase();
      try {
        await migrate(client, at0724(recorded));
        const error = await migrate(client, at0724(now)).then(() => assert.fail("the runner accepted a changed file"), (e: Error) => e);
        assert.ok(error instanceof MigrationError);
        assert.deepEqual((await ledger(client)).map((r) => [r.name, r.checksum]), [["0723_order_money_ledger.sql", "a".repeat(64)], ["0724_tax_recalculation.sql", recorded]], "nothing was changed");
        return error.message;
      } finally { await client.end(); }
    };

    test("a recorded text of an earlier #39 head (aa6f58ec's 0724) is refused with the advice to re-seed this lane database", async () => {
      const message = await refusal("70c003185218b7ba4d088d09baed8ac28b0b3d0aa06efcca57d8a682191c371d", sha(real));
      assert.match(message, /^0724_tax_recalculation\.sql was applied with a different content \(recorded sha256 70c003185218, file now 308e6cb83392\)\. Put schema and data changes in a new numbered file\. Nothing was changed\./);
      assert.match(message, /re-seed this lane database/);
    });

    test("the current text recorded and a scratch copy with one more trailing newline: refused, asked to verify, no advice to delete", async () => {
      const message = await refusal(sha(real), sha(Buffer.concat([real, Buffer.from("\n")])));
      assert.match(message, /^0724_tax_recalculation\.sql was applied with a different content/);
      assert.match(message, /the recorded checksum does not match this file; verify the checkout and the migration ledger; do not delete data on this evidence/i);
      assert.doesNotMatch(message, /re-seed|rebuild|seed/i);
    });

    test("an unknown recorded checksum against the current file: the same, never the advice to re-seed", async () => {
      const message = await refusal("b".repeat(64), sha(real));
      assert.match(message, /verify the checkout and the migration ledger/);
      assert.doesNotMatch(message, /re-seed|rebuild|seed/i);
    });

    test("a file outside the chain keeps its message, word for word", async () => {
      const { client } = await freshDatabase();
      try {
        await migrate(client, at0724("c".repeat(64)));
        await assert.rejects(migrate(client, [{ ...at0724("c".repeat(64))[0], checksum: "d".repeat(64) }, at0724("c".repeat(64))[1]]), (e: Error) => e instanceof MigrationError
          && e.message === `0723_order_money_ledger.sql was applied with a different content (recorded sha256 ${"a".repeat(12)}, file now ${"d".repeat(12)}). Put schema and data changes in a new numbered file. Nothing was changed.`);
      } finally { await client.end(); }
    });
  });

  test("a new file numbered below an applied one is refused", async () => {
    const { client } = await freshDatabase();
    try {
      await migrate(client, loadMigrations(dbDir({ without: [] })));
      const late = loadMigrations(dbDir({ extra: { "0001_late.sql": "select 1;" } }));
      await assert.rejects(migrate(client, late), /0001_late\.sql sorts before/);
    } finally { await client.end(); }
  });

  test("a ledger row with no file is refused", async () => {
    const { client } = await freshDatabase();
    try {
      await migrate(client, loadMigrations(REAL));
      const fewer = loadMigrations(dbDir({ without: ["0003_hardening.sql"] }));
      await assert.rejects(migrate(client, fewer), /0003_hardening\.sql is recorded as applied but its file is not in db\//);
    } finally { await client.end(); }
  });

  test("a failing file rolls back whole (its own BEGIN; and COMMIT; included) and leaves no ledger row", async () => {
    const { client } = await freshDatabase();
    try {
      // 0006, 0010 and 0011 use the delete guard 0003 defines, so they go with it; 0018 to 0021 build on 0011, 0026 and 0027 alter the table 0006 makes, and 0032 points at the gift card table 0011 makes.
      const dir = dbDir({ without: ["0003_hardening.sql", "0006_governance.sql", "0010_orders_fulfillment.sql", "0011_returns_giftcards.sql", "0018_gift_card_tender.sql", "0019_gift_card_hold_closed_once.sql", "0020_refund_plans.sql", "0021_refund_tax_reversal.sql", "0026_key_scopes.sql", "0027_gov_key_principal.sql", "0032_gift_card_products.sql"], extra: { "0050_bad.sql": "BEGIN;\nCREATE TABLE base.cm__f3_half (i int);\nSELECT 1/0;\nCOMMIT;\n" } });
      await assert.rejects(migrate(client, loadMigrations(dir)), /0050_bad\.sql failed and was rolled back/);
      assert.equal(await exists(client, "base.cm__f3_half"), false);
      assert.ok(!(await ledger(client)).some((r) => r.name === "0050_bad.sql"));
      assert.ok((await ledger(client)).some((r) => r.name === "0001_core.sql"), "files before it stay applied");
    } finally { await client.end(); }
  });

  test("a file marked no-transaction runs outside a transaction, so CREATE INDEX CONCURRENTLY applies and is recorded", async () => {
    const { client } = await freshDatabase();
    try {
      const file = "-- migrate: no-transaction\n-- an index on a busy table, built without blocking writes\nCREATE INDEX CONCURRENTLY IF NOT EXISTS cm__f3_concurrent_ix ON base.cm__outbox (created_at);\n";
      const report = await migrate(client, loadMigrations(dbDir({ extra: { "0900_concurrent.sql": file } })));
      assert.ok(report.applied.includes("0900_concurrent.sql"));
      const { rows } = await client.query("select i.indisvalid from pg_index i join pg_class c on c.oid = i.indexrelid where c.relname = 'cm__f3_concurrent_ix'");
      assert.deepEqual(rows, [{ indisvalid: true }]);
      assert.ok((await ledger(client)).some((r) => r.name === "0900_concurrent.sql"));
    } finally { await client.end(); }
  });

  test("the test templates apply db/ as the runner does: 0620 builds its index outside a transaction", async () => {
    const { name, client } = await freshDatabase();
    try {
      await loadTemplateMigrations(base, name);
      const { rows } = await client.query("select i.indisvalid from pg_index i join pg_class c on c.oid = i.indexrelid where c.relname = 'cm__outbox_customer_timeline_ix'");
      assert.deepEqual(rows, [{ indisvalid: true }]);
      assert.equal(await exists(client, LEDGER), false, "a template keeps no ledger");
    } finally { await client.end(); }
  });

  test("a failed concurrent index build tells the operator to drop the invalid index before retrying", async () => {
    const { client } = await freshDatabase();
    try {
      const name = "9000_concurrent_index.sql";
      const migrations = loadMigrations(dbDir({ extra: { [name]: `-- migrate: no-transaction
        CREATE TABLE IF NOT EXISTS base.cm__index_probe (id int PRIMARY KEY, value int NOT NULL);
        INSERT INTO base.cm__index_probe VALUES (1, 1), (2, 1) ON CONFLICT (id) DO NOTHING;
        -- Duplicate values leave an invalid index behind.
        CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__index_probe_value ON base.cm__index_probe (value);
      ` } }));
      const index = async () => (await client.query(`select indisvalid from pg_index
        where indexrelid = 'base.cm__index_probe_value'::regclass`)).rows[0];
      await assert.rejects(migrate(client, migrations), (error: Error) => error instanceof MigrationError
        && /9000_concurrent_index\.sql failed/.test(error.message)
        && /INVALID index.*DROP INDEX CONCURRENTLY.*before retrying/.test(error.message));
      assert.deepEqual(await index(), { indisvalid: false });
      assert.ok(!(await ledger(client)).some((row) => row.name === name));

      await client.query("UPDATE base.cm__index_probe SET value = 2 WHERE id = 2");
      await client.query("DROP INDEX CONCURRENTLY base.cm__index_probe_value");
      assert.deepEqual((await migrate(client, migrations)).applied, [name]);
      assert.deepEqual(await index(), { indisvalid: true });
    } finally { await client.end(); }
  });

  test("a file in db/ that is not named NNNN_name.sql is refused", () => {
    assert.throws(() => loadMigrations(dbDir({ extra: { "0001a_catchup.sql": "select 1;" } })), /NNNN_name\.sql: 0001a_catchup\.sql/);
  });
});

describe("db-migrate-remote.ts", () => {
  const cli = (url: string, args: string[]) =>
    run(process.execPath, ["scripts/db-migrate-remote.ts", ...args], { cwd: ROOT, env: { ...process.env, DATABASE_URL: "", DATABASE_URL_UNPOOLED: url }, timeout: 120_000 });
  const shopCount = async (client: pg.Client) => Number((await client.query("select count(*)::int as n from base.cm__shops")).rows[0].n);

  // db/0732's own stop says to re-seed (its text is a checksum and stays). The runner prints the
  // guardrail of the written procedure after it, as its own lines: stop, ask the owner, re-seed only a database declared disposable.
  test("a 0732 stopped on legacy money history: the runner prints the owner and disposable guardrail after the file's message", async () => {
    const { name, url, client } = await freshDatabase();
    try {
      // Every file from 0732 up is left out: the runner refuses to apply a file that sorts before one already applied (db/0733 and later).
      await migrate(client, loadCommerceMigrations().filter((m) => m.name < "0732_money_timeline_seq.sql"));
      const org = "00000000-0000-0000-0000-000000000001", order = "00000000-0000-0000-0000-0000000000a1";
      await client.query("begin");
      await client.query("set local session_replication_role = replica");
      await client.query(`insert into base.cm__orders (org_id, id, legacy_id, number, currency, subtotal_minor, total_minor, stripe_amount_total_minor,
        financial_status, stripe_checkout_session_id, placed_at) values ($1, $2, 1, 1001, 'CAD', 1000, 1000, 1000, 'paid', 'cs_legacy', now())`, [org, order]);
      await client.query(`insert into base.cm__order_edits (org_id, id, order_id, actor, changes, price_difference_minor) values ($1, gen_random_uuid(), $2, 'x', '[]', 0)`, [org, order]);
      await client.query(`insert into base.cm__refunds (org_id, id, order_id, amount_minor, status) values ($1, gen_random_uuid(), $2, 100, 'succeeded')`, [org, order]);
      await client.query("update base.cm__order_edits set write_seq = null; update base.cm__refunds set write_seq = null");
      await client.query("commit");
      const out = await cli(url, ["--expect-db", name, "--expect-host", "127.0.0.1"]).then(() => null, (e: { code: number; stderr: string }) => e);
      assert.equal(out?.code, 1);
      assert.match(out!.stderr, /0732_money_timeline_seq\.sql failed: db\/0732: 1 order carries money history/);
      const after = out!.stderr.slice(out!.stderr.indexOf("A retry starts from its first statement."));
      assert.match(after, /^Stop here: a listed order is not evidence that the database is disposable\. Ask the database's owner before you change anything\.$/m);
      assert.match(after, /^Re-seed only a database its owner has declared disposable \(a lane, CI or synthetic demo database\)\. Never wipe a hosted or populated database on this evidence\.$/m);
    } finally { await client.end(); }
  });

  test("refuses a database or host that is not the one named", async () => {
    const { name, url, client } = await freshDatabase();
    try {
      await assert.rejects(cli(url, ["--expect-db", "other", "--expect-host", "127.0.0.1"]), /Refusing to run/);
      await assert.rejects(cli(url, ["--expect-db", name, "--expect-host", "elsewhere"]), /Refusing to run/);
      assert.equal(await exists(client, LEDGER), false);
    } finally { await client.end(); }
  });

  test("migrates with only segment, routing, Stripe and PayPal Connect state and managed shipping RLS and no seeding, and a second run applies nothing", async () => {
    const { name, url, client } = await freshDatabase();
    try {
      const guard = ["--expect-db", name, "--expect-host", "127.0.0.1"];
      const plan = await cli(url, [...guard, "--dry-run"]);
      assert.match(plan.stdout, /would apply \[0000_scratch_core\.sql/);
      assert.doesNotMatch(plan.stdout, /tenant_rls/);
      assert.equal(await exists(client, LEDGER), false, "dry run leaves the database untouched");

      const first = await cli(url, guard);
      const applied = first.stdout.split("\n").filter(line => line.startsWith("applied "));
      const registry = applied.indexOf("applied 0707_module_registry.sql");
      const points = applied.indexOf("applied loyalty/0001_points.sql");
      const earned = applied.indexOf("applied loyalty/0002_earned_orders.sql");
      const reversals = applied.indexOf("applied loyalty/0003_reversals.sql");
      assert.ok(registry >= 0 && registry < points && points < earned && earned < reversals);
      assert.equal(await exists(client, "base.cm__mod_loyalty_earned_orders"), true);
      assert.deepEqual((await client.query(`
        select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'base' and (c.relrowsecurity or c.relforcerowsecurity
          or exists (select from pg_policy p where p.polrelid = c.oid))
        order by c.relname
      `)).rows, [
        { relname: "cm__abandoned_checkout_ops" },
        { relname: "cm__back_in_stock_subscriptions" },
        { relname: "cm__backup_schedules" },
        { relname: "cm__backup_snapshots" },
        { relname: "cm__bulk_operations" },
        { relname: "cm__cart_transforms" },
        { relname: "cm__cart_validations" },
        { relname: "cm__channel_publications" },
        { relname: "cm__channels" },
        { relname: "cm__custom_reports" },
        { relname: "cm__customer_segments" },
        { relname: "cm__delivery_customizations" },
        { relname: "cm__inventory_shipment_lines" }, { relname: "cm__inventory_shipments" },
        { relname: "cm__market_catalog_exclusions" },
        { relname: "cm__order_payment_schedules" },
        { relname: "cm__order_shipping_lines" },
        { relname: "cm__payment_customizations" },
        { relname: "cm__payment_routing_fallbacks" }, { relname: "cm__payment_routing_rules" },
        { relname: "cm__paypal_connect_states" }, { relname: "cm__post_purchase_offers" }, { relname: "cm__privacy_settings" },
        { relname: "cm__return_dispositions" },
        { relname: "cm__reverse_deliveries" },
        { relname: "cm__reverse_delivery_lines" },
        { relname: "cm__saved_searches" },
        { relname: "cm__shipping_accounts" }, { relname: "cm__shipping_label_ledger" },
        { relname: "cm__staged_uploads" },
        { relname: "cm__store_credit_holds" },
        { relname: "cm__stripe_connect_states" },
        { relname: "cm__subscription_cycle_batches" },
        { relname: "cm__tax_overrides" },
        { relname: "cm__taxonomy_attributes" },
        { relname: "cm__translations" },
      ]);
      assert.equal(await shopCount(client), 0, "no demo shop without --seed");
      assert.doesNotMatch(first.stdout, /seed/i);
      const second = await cli(url, guard);
      assert.doesNotMatch(second.stdout, /applied /, "a second run applies nothing");
      assert.equal(await shopCount(client), 0);
      const core = loadMigrations(dbDir({ extra: { "9999_core_probe.sql": "select 1;" } }));
      const modules = loadCommerceMigrations().filter(migration => migration.name.includes("/"));
      const upgrade = await migrate(client, [...core, ...modules]);
      assert.deepEqual(upgrade.applied, ["9999_core_probe.sql"]);
    } finally { await client.end(); }
  });

  // The full catalog is supplied as a recorded snapshot for an offline run.
  test("--seed seeds the demo shop", async (ctx) => {
    if (!process.env.MOCKSHOP_SNAPSHOT) return ctx.skip("Set MOCKSHOP_SNAPSHOT to the recorded catalog snapshot");
    const { name, url, client } = await freshDatabase();
    try {
      await cli(url, ["--expect-db", name, "--expect-host", "127.0.0.1", "--seed"]);
      assert.equal(await shopCount(client), 1, "--seed loaded the demo shop");
    } finally { await client.end(); }
  });

  test("R7: a pooled connection string is refused before any connection, dry run included (the advisory lock is per session)", async () => {
    // .invalid never resolves, so a connection attempt would fail with a different error: the refusal must come first.
    const url = "postgres://u:p@ep-cool-name-123456-pooler.invalid.invalid/neondb";
    for (const extra of [[], ["--dry-run"]]) {
      await assert.rejects(cli(url, ["--expect-db", "neondb", "--expect-host", "ep-cool-name-123456", ...extra]), /pooled connection/i);
    }
  });

  test("--no-seed from the old runbook is an error, not a quiet pass", async () => {
    const { name, url, client } = await freshDatabase();
    try { await assert.rejects(cli(url, ["--expect-db", name, "--expect-host", "127.0.0.1", "--no-seed"]), /--no-seed/); } finally { await client.end(); }
  });
});

describe("upgrading the integration database", () => {
  // Replay every migration from the 0700 series onward over the earlier integration schema.
  const lane = loadMigrations(REAL).map(m => m.name).filter(name => Number(name.slice(0, 4)) >= 700);

  test("0803 closes the five policy gaps left after upgrading from tenant activation at 0721", async () => {
    const { client } = await freshDatabase();
    try {
      const migrations = loadCommerceMigrations();
      const through = (version: string) => migrations.filter(m => m.name.startsWith("loyalty/") || m.name.slice(0, 4) <= version);
      await migrate(client, through("0721"));
      await client.query(readFileSync(new URL("activation/tenant_rls.sql", REAL), "utf8"));
      assert.deepEqual(policyGaps(await inventory(client)), []);

      await migrate(client, through("0802"));
      const missing = [
        "cm__edit_tax_transfers", "cm__money_commands", "cm__money_flags",
        "cm__order_edit_tax_payments", "cm__order_money_entries",
      ];
      assert.deepEqual(policyGaps(await inventory(client), { allowLegacyExpression: true }), missing.map(name => `${name}: needs one forced RLS policy`));

      await migrate(client, through("0803"));
      const upgraded = await inventory(client);
      assert.deepEqual(policyGaps(upgraded, { allowLegacyExpression: true }), []);
      await client.query(readFileSync(new URL("0803_legacy_money_rls.sql", REAL), "utf8"));
      assert.deepEqual(await inventory(client), upgraded);

      // Upgrading through 0944 replaces all pre-0944 raw current_setting policies with (SELECT base.archway_org_id()).
      await migrate(client, through("0944"));
      assert.deepEqual(policyGaps(await inventory(client)), []);
    } finally { await client.end(); }
  });

  test("a database migrated through the integration's files takes the lane's files on top, in order", async () => {
    const { client } = await freshDatabase();
    try {
      await migrate(client, loadMigrations(dbDir({ without: lane })));
      const plan = await migrate(client, loadMigrations(REAL), { dryRun: true });
      assert.deepEqual(plan.pending, lane);
      assert.deepEqual((await migrate(client, loadMigrations(REAL))).applied, lane);
      assert.deepEqual((await migrate(client, loadMigrations(REAL))).applied, []);
    } finally { await client.end(); }
  });
});

test("an m1/v1 ledger accepts the reviewed replay fixes and still refuses other edits", { skip: hasGitCommit("422252ed4") ? false : "pre-squash commit 422252ed4 not present in this checkout" }, async () => {
  const { client } = await freshDatabase();
  try {
    const base = "422252ed4:db";
    const names = execFileSync("git", ["-C", ROOT, "ls-tree", "--name-only", base], { encoding: "utf8" })
      .trimEnd().split("\n").filter((name) => name.endsWith(".sql"));
    const oldDir = mkdtempSync(join(tmpdir(), "m1-db-"));
    dirs.push(oldDir);
    for (const name of names) {
      writeFileSync(join(oldDir, name), execFileSync("git", ["-C", ROOT, "show", `${base}/${name}`]));
    }
    const initial = loadMigrations(pathToFileURL(`${oldDir}/`));
    await migrate(client, initial);
    const before = await ledger(client);

    const name = "0001_core.sql";
    const revised = readFileSync(new URL(name, REAL), "utf8");
    const tampered = dbDir({ extra: { [name]: revised + "\n" } });
    await assert.rejects(migrate(client, loadMigrations(tampered)), MigrationError);
    assert.deepEqual(await ledger(client), before);

    const current = loadMigrations(REAL);
    const stdMigrations = ["0480_ucp_platforms.sql", "0481_apps.sql", "0490_settings_set1.sql", "0500_custom_data_settings.sql"].map((name) => {
      const original = before.find((row) => row.name === name);
      const revised = current.find((m) => m.name === name);
      assert.ok(original, `${name} is in the original ledger`);
      assert.ok(revised, `${name} is in the current checkout`);
      assert.notEqual(original.checksum, revised.checksum, `${name} exercises a replay pin`);
      return original;
    });
    const report = await migrate(client, current);
    assert.deepEqual(report.upToDate, initial.map((m) => m.name));
    assert.deepEqual(report.applied, current.map((m) => m.name).filter((n) => !names.includes(n)));
    assert.deepEqual((await ledger(client)).filter((row) => names.includes(row.name)), before);

    // A fresh STD1 database recorded this revision of 0092 before the function replay fix.
    await client.query(`update ${LEDGER} set checksum = $1 where name = '0092_order_timeline.sql'`,
      ["ab164878d70ae8392e3e72eb3a7491fd7f9738dc1a4a93ad820ce600b39ba8b2"]);
    const beforeStd2 = await ledger(client);
    assert.deepEqual((await migrate(client, current)).applied, []);
    assert.deepEqual(await ledger(client), beforeStd2);

    for (const { name, checksum } of stdMigrations) {
      await client.query(`update ${LEDGER} set checksum = $1 where name = $2`, ["0".repeat(64), name]);
      await assert.rejects(migrate(client, current), (error: Error) => error instanceof MigrationError
        && error.message.startsWith(`${name} was applied with a different content`));
      await client.query(`update ${LEDGER} set checksum = $1 where name = $2`, [checksum, name]);
    }
  } finally { await client.end(); }
});

test("0811 applies over the 0623 a database recorded, and replaying 0623 keeps 0811's subject functions", async () => {
  const { client } = await freshDatabase();
  try {
    const upTo = (cutoff: string) => loadCommerceMigrations().filter(m => m.name.includes("/") || m.name < cutoff);
    await migrate(client, upTo("0811_"));
    await client.query(`update ${LEDGER} set checksum = '1bc84b676c9c2e5a0a03c5c198e465556833160f0e1f8f34ab382dcd329c1d8f' where name = '0623_subject_customer_ids.sql'`);
    const scanner = async () => (await client.query(`select to_regprocedure('base.cm_subject_scan(uuid, text, jsonb, timestamptz, boolean)') is not null as scan,
      pg_get_functiondef('base.cm_outbox_subjects()'::regprocedure) ~ 'cm_subject_scan' as outbox, pg_get_functiondef('base.cm_gov_request_subjects()'::regprocedure) ~ 'cm_subject_scan' as requests`)).rows[0];
    assert.deepEqual(await scanner(), { scan: false, outbox: false, requests: false });
    assert.deepEqual((await migrate(client, upTo("0812_"))).applied, ["0811_subject_trigger_fastpath.sql"]);
    assert.deepEqual(await scanner(), { scan: true, outbox: true, requests: true });
    await runMigrationFile(client, readFileSync(new URL("0623_subject_customer_ids.sql", REAL), "utf8"));
    assert.deepEqual(await scanner(), { scan: true, outbox: true, requests: true });
  } finally { await client.end(); }
});

test("0861 upgrades the original 0811 ledger and replays preserve the new record lookup", async () => {
  const { client } = await freshDatabase();
  try {
    const name = "0811_subject_trigger_fastpath.sql";
    const original = "588b67bab48d4ebbf231c1dbfbf4331150f2e48832bb9d79b05a2e37569d4faa";
    const migrations = loadCommerceMigrations().filter(m => m.name.includes("/") || m.name < "0862_");
    const definition = async () => (await client.query<{ sql: string }>(`
      select pg_get_functiondef('base.cm_subject_scan(uuid, text, jsonb, timestamptz, boolean)'::regprocedure) as sql`)).rows[0].sql;
    await migrate(client, migrations.filter(m => !m.name.startsWith("0861_")));
    const before = await definition();
    await client.query(`update ${LEDGER} set checksum = $1 where name = $2`, [original, name]);
    const edited = migrations.map(m => m.name === name ? { ...m, sql: m.sql + "\n", checksum: createHash("sha256").update(m.sql + "\n").digest("hex") } : m);
    await assert.rejects(migrate(client, edited), (error: Error) => error instanceof MigrationError
      && error.message.startsWith(`${name} was applied with a different content`));
    assert.deepEqual((await migrate(client, migrations)).applied, ["0861_subject_record_probes.sql"]);
    assert.equal((await ledger(client)).find(row => row.name === name).checksum, original);
    const after = await definition();
    assert.notEqual(before, after);
    for (const file of ["0623_subject_customer_ids.sql", name, "0861_subject_record_probes.sql"]) {
      await runMigrationFile(client, readFileSync(new URL(file, REAL), "utf8"));
      assert.equal(await definition(), after);
    }
  } finally { await client.end(); }
});

test("0877 upgrades the original 0811/0861 ledger and replays preserve the fast-path subject and mail functions", async () => {
  const { client } = await freshDatabase();
  try {
    const f0811 = "0811_subject_trigger_fastpath.sql";
    const f0861 = "0861_subject_record_probes.sql";
    const prev0811 = "ec11bcef2650f64cf66057041b90c27542b60a6fa8d452a414d6341275912330";
    const orig0861 = "a63642a210c5102403acbe4922eb907c3487b8e9e4b68209bedb718a381cfbba";
    const migrations = loadCommerceMigrations().filter(m => m.name.includes("/") || m.name < "0878_");
    const defs = async () => (await client.query<{ scan: string; emails: string; mail: string }>(`
      select pg_get_functiondef('base.cm_subject_scan(uuid, text, jsonb, timestamptz, boolean)'::regprocedure) as scan,
        pg_get_functiondef('base.cm_json_emails(jsonb)'::regprocedure) as emails,
        pg_get_functiondef('base.cm_queue_staff_order_mail()'::regprocedure) as mail`)).rows[0];
    await migrate(client, migrations.filter(m => !m.name.startsWith("0877_")));
    const before = await defs();
    await client.query(`update ${LEDGER} set checksum = $1 where name = $2`, [prev0811, f0811]);
    await client.query(`update ${LEDGER} set checksum = $1 where name = $2`, [orig0861, f0861]);
    assert.deepEqual((await migrate(client, migrations)).applied, ["0877_outbox_subject_scan_fastpath.sql"]);
    const rows = await ledger(client);
    assert.equal(rows.find(row => row.name === f0811).checksum, prev0811);
    assert.equal(rows.find(row => row.name === f0861).checksum, orig0861);
    const after = await defs();
    assert.notEqual(before.scan, after.scan);
    assert.notEqual(before.emails, after.emails);
    assert.notEqual(before.mail, after.mail);
    for (const file of ["0090_notifications.sql", "0623_subject_customer_ids.sql", f0811, f0861, "0877_outbox_subject_scan_fastpath.sql"]) {
      await runMigrationFile(client, readFileSync(new URL(file, REAL), "utf8"));
      assert.deepEqual(await defs(), after);
    }
  } finally { await client.end(); }
});

test("0841 upgrades the original 0624 sale trigger and replaying 0624 preserves the payment guard", async () => {
  const { client } = await freshDatabase();
  try {
    const upTo = (cutoff: string) => loadCommerceMigrations().filter(m => m.name.includes("/") || m.name < cutoff);
    const saleTrigger = async () => (await client.query(`
      select tgfoid::regprocedure::text as fn, pg_get_triggerdef(oid) as definition
      from pg_trigger where tgrelid = 'base.cm__payment_transactions'::regclass and tgname = 'cm__sale_payment_immutable'
    `)).rows[0];
    await migrate(client, upTo("0841_"));
    assert.equal((await saleTrigger()).fn, "base.refuse_column_change()");
    await client.query(`update ${LEDGER} set checksum = 'a5d2c31d2692f3ff61c5626847f0e215fe60a8c676e05d8ad7dd6efcade1a4b5' where name = '0624_stripe_sale_identity.sql'`);
    assert.deepEqual((await migrate(client, upTo("0842_"))).applied, ["0841_payment_immutability_and_constraints_cutover.sql"]);
    const upgraded = await saleTrigger();
    assert.equal(upgraded.fn, "base.cm__guard_sale_payment()");
    await runMigrationFile(client, readFileSync(new URL("0624_stripe_sale_identity.sql", REAL), "utf8"));
    assert.deepEqual(await saleTrigger(), upgraded);
  } finally { await client.end(); }
});

describe("0841 replay after gateway expansion", () => {
  const cutover = "0841_payment_immutability_and_constraints_cutover.sql";
  const replay = (client: pg.Client) => runMigrationFile(client, readFileSync(new URL(cutover, REAL), "utf8"));
  const successors = [
    "cm_payment_txn_provider_domain_w2", "cm_required_checkout_session_id_w2", "cm_required_amount_total_minor_w2",
    "cm_required_object_id_w2", "cm_required_dispute_id_w2", "cm_required_payment_method_id_w2",
    "cm_required_customer_id_w2", "cm_required_payment_intent_id_w2", "cm_required_minor_w2",
  ];
  const predecessors = successors.map(name => name.replace(/_w2$/, ""));
  const routed = [
    "checkouts", "orders", "payment_transactions", "refunds", "disputes", "return_settlements", "draft_orders",
    "payment_attempts", "refund_plans", "subscription_cycle_charges", "subscription_billing_attempts",
    "customer_payment_methods", "agent_payment_attempts",
  ];

  async function catalog(client: pg.Client) {
    const checks = (await client.query(`
      select conrelid::regclass::text as relation, conname, convalidated, pg_get_constraintdef(oid) as definition
      from pg_constraint where connamespace = 'base'::regnamespace and contype = 'c' order by relation, conname`)).rows;
    const validated = new Map(checks.map(c => [c.conname, c.convalidated]));
    for (const name of predecessors) assert.equal(validated.has(name), false, name);
    for (const name of ["cm_payment_account_provider_domain", ...successors, ...routed.map(t => `cm_${t}_complete_w2`)]) {
      assert.equal(validated.get(name), true, name);
    }
    const functions = (await client.query(`
      select pg_get_functiondef(oid) as definition from pg_proc
      where pronamespace = 'base'::regnamespace and prokind in ('f', 'p', 'w') order by definition`)).rows;
    return { ...await shape(client), checks, functions };
  }

  test("gateway checks survive replay across the 0865 provider domain expansion", async () => {
    const { client } = await freshDatabase();
    try {
      const migrations = loadMigrations(REAL);
      const wave2 = migrations.find(m => m.name === "0851_payment_gateways_wave2_domain.sql")!;
      // Frozen 0851 checks the exact five-provider definition. Replay it before 0865 replaces that check.
      await migrate(client, migrations.filter(m => m.name < "0865_"));
      const previous = await catalog(client);
      await runMigrationFile(client, wave2.sql);
      assert.deepEqual(await catalog(client), previous);
      await migrate(client, migrations);
      const before = await catalog(client);
      for (const file of migrations) {
        if (file.name === "0854_landed_cost_constraints.sql") {
          await assert.rejects(runMigrationFile(client, file.sql), /Unexpected definition for .*cm_checkout_total_check/);
        } else if (file === wave2) {
          await assert.rejects(runMigrationFile(client, file.sql), /Unexpected definition for .*cm_payment_account_provider_domain/);
        } else {
          await runMigrationFile(client, file.sql);
        }
      }
      assert.deepEqual(await catalog(client), before);
    } finally { await client.end(); }
  });

  test("the original checksum admits 0851 and 0852 without rerunning 0841 and a manual replay preserves the schema", async () => {
    const { client } = await freshDatabase();
    try {
      const migrations = loadMigrations(REAL).filter(m => m.name < "0853_");
      await migrate(client, migrations.filter(m => m.name < "0851_"));
      const previous = await client.query(`select conname from pg_constraint where connamespace = 'base'::regnamespace
        and convalidated and conname = any($1)`, [predecessors]);
      assert.deepEqual(previous.rows.map(row => row.conname).sort(), [...predecessors].sort());
      const original = "395a7779f1c3121bed820a7f21826799dc03da29bda0f3396910cf698f800b19";
      await client.query(`update ${LEDGER} set checksum = $1 where name = $2`, [original, cutover]);
      assert.deepEqual((await migrate(client, migrations)).applied, [
        "0851_payment_gateways_wave2_domain.sql", "0852_payment_gateways_wave2_sale_identity.sql",
      ]);
      assert.equal((await ledger(client)).find(row => row.name === cutover).checksum, original);
      const before = await catalog(client);
      await replay(client);
      assert.deepEqual(await catalog(client), before);
    } finally { await client.end(); }
  });

  test("NMI, Authorize.Net and PayPal rows survive replay and the runner refuses unapproved edits to 0841", async () => {
    const { client } = await freshDatabase();
    try {
      const migrations = loadMigrations(REAL);
      await migrate(client, migrations);
      for (const provider of ["nmi", "authorizenet", "paypal"]) {
        const org = randomUUID(), account = randomUUID(), merchant = randomUUID(), order = randomUUID(), customer = randomUUID();
        const route = [org, provider, account, merchant];
        await client.query("insert into base.orgs (id, name) values ($1, $2)", [org, provider]);
        await client.query(`insert into base.cm__shops (org_id, name, currency, storefront_token_sha256)
          values ($1, $2, 'USD', $2)`, [org, provider]);
        await client.query(`insert into base.cm__payment_accounts (org_id, payment_provider, id, merchant_ref, live)
          values ($1, $2, $3, 'test', false)`, [org, provider, account]);
        await client.query(`insert into base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id, external_ref)
          values ($1, $2, $3, $4, 'test')`, route);
        await client.query(`insert into base.cm__orders
          (org_id, payment_provider, provider_account_id, merchant_account_id, id, legacy_id, number, currency, subtotal_minor,
           total_minor, captured_minor, provider_amount_total_minor, financial_status, provider_payment_id, placed_at)
          values ($1, $2, $3, $4, $5, 1, 1, 'USD', 100, 100, 100, 100, 'paid', 'sale', now())`, [...route, order]);
        const sale = (payment: string, session: string) => client.query(`insert into base.cm__payment_transactions
          (org_id, provider, provider_account_id, merchant_account_id, order_id, id, kind, status, amount_minor, currency,
           provider_object_id, provider_payment_id, provider_session_id, provider_event_id)
          values ($1, $2, $3, $4, $5, gen_random_uuid(), 'sale', 'succeeded', 100, 'USD', $6, $6, $7, gen_random_uuid())`,
        [...route, order, payment, session]);
        await sale("sale", "session");
        await assert.rejects(sale("sale", "other"), { code: "23505", constraint: "cm__provider_sale_payment_once_w2" });
        await assert.rejects(sale("other", "session"), { code: "23505", constraint: "cm__provider_sale_session_once_w2" });
        await client.query(`insert into base.cm__refund_plans
          (org_id, payment_provider, provider_account_id, merchant_account_id, order_id, request_id, committed_minor, provider_minor, result)
          values ($1, $2, $3, $4, $5, gen_random_uuid(), 50, 50, '{}')`, [...route, order]);
        await client.query(`insert into base.cm__customers (org_id, id, legacy_id, email)
          values ($1, $2, 1, 'buyer@example.test')`, [org, customer]);
        await client.query(`insert into base.cm__customer_payment_methods
          (org_id, payment_provider, provider_account_id, merchant_account_id, customer_id, id, brand, last4, exp_month,
           exp_year, provider_payment_method_id, provider_customer_id, created_at, updated_at)
          values ($1, $2, $3, $4, $5, gen_random_uuid(), 'visa', '4242', 12, 2030, 'method', 'customer', now(), now())`,
        [...route, customer]);
      }
      await replay(client);
      const wave5 = migrations.filter(m => m.name.startsWith("0865_") || m.name.startsWith("0866_"));
      assert.deepEqual(wave5.map(m => m.name), ["0865_paypal_complete_payments.sql", "0866_checkout_tipping.sql"]);
      const before = await catalog(client);
      const tipChecks = async () => (await client.query(`
        select oid, conname, convalidated from pg_constraint
        where connamespace = 'base'::regnamespace and conname in ('cm_checkout_total_check', 'cm_order_total_check')
        order by conname`)).rows;
      const originalChecks = await tipChecks();
      assert.equal(originalChecks.length, 2);
      assert.ok(originalChecks.every(check => check.convalidated));
      for (let pass = 0; pass < 2; pass++) {
        for (const file of wave5) await runMigrationFile(client, file.sql);
        assert.deepEqual(await tipChecks(), originalChecks);
        assert.deepEqual(await catalog(client), before);
      }
      for (const table of ["orders", "payment_transactions", "refund_plans", "customer_payment_methods"]) {
        const column = table === "payment_transactions" ? "provider" : "payment_provider";
        const { rows } = await client.query(`select ${column} as provider from base.cm__${table} order by 1`);
        assert.deepEqual(rows, [{ provider: "authorizenet" }, { provider: "nmi" }, { provider: "paypal" }], table);
      }
      const edited = readFileSync(new URL(cutover, REAL), "utf8") + "\n";
      const tampered = loadMigrations(dbDir({ extra: { [cutover]: edited } }));
      await assert.rejects(migrate(client, tampered), (error: Error) => error instanceof MigrationError
        && error.message.startsWith(`${cutover} was applied with a different content`));
    } finally { await client.end(); }
  });
});

test("0806 upgrades published versions under forced RLS and preserves revoked lookup access", async () => {
  const { client } = await freshDatabase();
  try {
    // db/ files before the cutoff, plus every installed module's (named `<module>/NNNN_*`): later db/ migrations never land on the first pass.
    const upTo = (cutoff: string) => loadCommerceMigrations().filter(m => m.name.includes("/") || m.name < cutoff);
    await migrate(client, upTo("0806_"));
    await client.query(readFileSync(new URL("activation/tenant_rls.sql", REAL), "utf8"));
    await client.query(`
      update ${LEDGER} set checksum = 'c2e03b4b70bdec47e3a5d91cf17cba22fbdda8ed98a0f0fd6adfa06296e6465d'
        where name = '0801_catalog_versions.sql';
      revoke execute on function base.cm_preorg_storefront_token_catalog(text,text) from public;
      insert into base.cm__catalog_versions(org_id,version) values (gen_random_uuid(),42), (gen_random_uuid(),0)`);
    const access = async () => (await client.query(`
      select relforcerowsecurity, relrowsecurity, proacl::text from pg_class, pg_proc
      where pg_class.oid='base.cm__catalog_versions'::regclass
        and pg_proc.oid='base.cm_preorg_storefront_token_catalog(text,text)'::regprocedure`)).rows[0];
    const before = await access();
    assert.ok(before.relforcerowsecurity && before.relrowsecurity);
    assert.deepEqual((await migrate(client, upTo("0807_"))).applied, ["0806_catalog_version_domains.sql"]);
    assert.deepEqual(await access(), before);
    const { rows } = await client.query(`
      select version::int, catalog_v::int, inventory_v::int, content_v::int, shop_pricing_v::int,
        writer = catalog_writer and writer = inventory_writer and writer = content_writer and writer = shop_pricing_writer as writers
      from base.cm__catalog_versions order by version`);
    assert.deepEqual(rows, [
      { version: 0, catalog_v: 1, inventory_v: 1, content_v: 1, shop_pricing_v: 1, writers: true },
      { version: 42, catalog_v: 42, inventory_v: 42, content_v: 42, shop_pricing_v: 42, writers: true },
    ]);
  } finally { await client.end(); }
});
