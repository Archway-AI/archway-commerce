import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import { databaseAt, dropStaleTemplates, templateMigrations, templateName } from "./test-templates.ts";

const ROOT = new URL("../../", import.meta.url);
const FIXTURE = "conformance/fixtures/productRecommendations--synthetic.json";

async function templateCheckout(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "commerce-test-checkout-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(fileURLToPath(new URL("node_modules", ROOT)), join(dir, "node_modules"), "dir");
  // The templates load the installed modules' migrations too (scripts/lib/commerce-migrations.ts), so the copy carries the modules.
  for (const path of ["db", "src/db", "src/modules", "examples", "packages/sdk", "scripts/lib", "scripts/seed-mockshop.ts", "conformance/lib/oracle.ts"]) {
    cpSync(new URL(path, ROOT), join(dir, path), { recursive: true });
  }
  mkdirSync(join(dir, "conformance/fixtures"), { recursive: true });
  writeFileSync(join(dir, FIXTURE), JSON.stringify({ variables: { handle: "demo", intent: "RELATED" }, response: { data: { productRecommendations: [] } } }) + "\n");
  const templates = await import(pathToFileURL(join(dir, "scripts/lib/test-templates.ts")).href) as typeof import("./test-templates.ts");
  return { dir, ...templates };
}

test("recommendation fixtures, schema and client changes invalidate the seeded template", async (t) => {
  const copy = await templateCheckout(t);
  const url = "postgres://127.0.0.1/commerce_dev";
  const plain = copy.templateName(url, "plain");
  for (const path of [FIXTURE, "src/db/schema.ts", "src/db/client.ts"]) {
    const before = copy.templateName(url, "seeded");
    writeFileSync(join(copy.dir, path), "\n", { flag: "a" });
    assert.notEqual(copy.templateName(url, "seeded"), before, path);
    assert.equal(copy.templateName(url, "plain"), plain, path);
  }
});

test("startup removes orphan builds while preserving live builds and templates from another checkout", async (t) => {
  const copy = await templateCheckout(t);
  const base = process.env.DATABASE_URL;
  if (!base) throw new Error("Set DATABASE_URL for the template cleanup test");
  const database = `${new URL(base).pathname.slice(1)}_tp${process.pid}`;
  const url = databaseAt(base, database);
  const plain = templateName(url, "plain");
  const otherPlain = copy.templateName(url, "plain");
  assert.notEqual(plain, otherPlain);
  assert.ok(Buffer.byteLength(`${plain}_building`) <= 63);

  const orphan = `${plain}_building`;
  const legacyOrphan = `${database}_tpl_plain_0123456789_building`;
  const liveName = templateName(url, "seeded");
  const live = `${liveName}_building`;
  const foreign = `${otherPlain}_building`;
  const stale = `${plain.slice(0, -10)}0123456789`;
  const names = [plain, orphan, legacyOrphan, live, foreign, stale];
  const admin = new pg.Client({ connectionString: databaseAt(url, "postgres") });
  await admin.connect();
  t.after(async () => {
    for (const name of names) await admin.query(`drop database if exists ${admin.escapeIdentifier(name)} with (force)`);
    await admin.end();
  });
  await admin.query("select pg_advisory_lock(hashtext($1))", [liveName]);
  for (const name of names) await admin.query(`create database ${admin.escapeIdentifier(name)}`);
  assert.deepEqual((await dropStaleTemplates(url)).sort(), [orphan, legacyOrphan, stale].sort());
  const { rows } = await admin.query("select datname from pg_database where datname = any($1) order by datname", [names]);
  assert.deepEqual(rows.map(row => row.datname), [plain, live, foreign].sort());
});

// LEDGERFIX2 4c: the mutation run tests mutated rules from a scratch copy through TEST_MIGRATION_OVERRIDE, never the tracked file.
test("TEST_MIGRATION_OVERRIDE replaces one migration's text for the template and changes its name; an unknown name is refused", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "commerce-override-"));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); delete process.env.TEST_MIGRATION_OVERRIDE; });
  const url = "postgres://u:p@127.0.0.1:5432/commerce_override";
  const name = "0723_order_money_ledger.sql";
  const before = templateName(url, "plain");
  const file = join(dir, name);
  writeFileSync(file, "-- mutated\nselect 1;\n");
  process.env.TEST_MIGRATION_OVERRIDE = `${name}=${file}`;
  const m = templateMigrations().find((x) => x.name === name)!;
  assert.equal(m.sql, "-- mutated\nselect 1;\n");
  assert.notEqual(templateName(url, "plain"), before);
  process.env.TEST_MIGRATION_OVERRIDE = `9999_nothing.sql=${file}`;
  assert.throws(() => templateMigrations(), /names no migration/);
  delete process.env.TEST_MIGRATION_OVERRIDE;
  assert.equal(templateName(url, "plain"), before);
});
