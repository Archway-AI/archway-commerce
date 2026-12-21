import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { describe, test } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkMigrationSql, scanMigrationsDir } from "./check-migration-safety.ts";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

describe("check-migration-safety", () => {
  test("passes on all migrations above the historical watermark in db/", () => {
    const findings = scanMigrationsDir(join(REPO_ROOT, "db"));
    assert.deepEqual(findings, []);
  });

  test("single file audits catch the missing PUBLIC revoke in 0844 and accept 0849 and 0862", () => {
    function audit(file: string) {
      const sql = readFileSync(join(REPO_ROOT, "db", file), "utf8");
      return checkMigrationSql(file, sql).filter(f => f.rule === "security-definer-public-revoke");
    }
    const findings = audit("0844_shop_myshopify_domain.sql");
    assert.equal(findings.length, 1);
    assert.match(findings[0]!.message, /base\.cm_preorg_domain_owner/);
    assert.match(findings[0]!.message, /db\/0849_console_store_bindings\.sql/);
    assert.match(findings[0]!.message, /db\/activation\/grant_app_role\.sql/);
    assert.deepEqual(audit("0849_console_store_bindings.sql"), []);
    assert.deepEqual(audit("0862_stripe_connect_standard.sql"), []);
  });

  test("only a matching PUBLIC revoke or a current exception covers a definer in a DO block", () => {
    const sql = `SET lock_timeout = '5s';
      DO $do$ BEGIN
        CREATE FUNCTION base.lookup(text) RETURNS text SECURITY DEFINER LANGUAGE sql AS $fn$
          SELECT 'REVOKE ALL ON FUNCTION base.lookup(text) FROM PUBLIC';
        $fn$;
        -- REVOKE EXECUTE ON FUNCTION base.lookup(text) FROM PUBLIC;
        REVOKE ALL ON FUNCTION base.lookup_more(text) FROM PUBLIC;
        REVOKE EXECUTE ON FUNCTION base.lookup(text) FROM another_role;
      END $do$;`;
    const audit = (source: string) => checkMigrationSql("db/0857_lookup.sql", source, "2026-12-16").map(f => f.rule);
    assert.deepEqual(audit(sql), ["security-definer-public-revoke"]);
    assert.deepEqual(audit(sql.replace("another_role", "PUBLIC")), []);
    assert.deepEqual(audit(sql + " DO $$ BEGIN REVOKE EXECUTE ON FUNCTION base.lookup(text) FROM PUBLIC; END $$;"), []);
    const allowed = sql.replace("CREATE", "-- guardrail-allow(migration-safety): local fixture expires=2027-01-01 approved=reviewer\nCREATE");
    assert.deepEqual(audit(allowed), []);
    assert.deepEqual(audit(allowed.replace("2027", "2025")), ["exception-format", "security-definer-public-revoke"]);
  });

  test("the default scan starts revoke checks after 0856 and a full audit includes older files", t => {
    const dir = mkdtempDisposableSync(join(tmpdir(), "migration-safety-"));
    t.after(() => dir.remove());
    for (const number of ["0856", "0857"]) {
      writeFileSync(join(dir.path, number + "_lookup.sql"), `SET lock_timeout = '5s';
        CREATE FUNCTION base.lookup_${number}() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$;`);
    }
    assert.deepEqual(scanMigrationsDir(dir.path).map(f => f.file), ["db/0857_lookup.sql"]);
    assert.deepEqual(scanMigrationsDir(dir.path, { after: -1 }).map(f => f.file), ["db/0856_lookup.sql", "db/0857_lookup.sql"]);
  });

  test("both activation lists must include each preorg lookup even after a PUBLIC revoke", t => {
    const dir = mkdtempDisposableSync(join(tmpdir(), "migration-safety-"));
    t.after(() => dir.remove());
    const activation = join(dir.path, "activation");
    mkdirSync(activation);
    const lookup = "base.cm_preorg_new_lookup(text)";
    writeFileSync(join(dir.path, "0857_new_lookup.sql"), `SET lock_timeout = '5s';
      CREATE FUNCTION ${lookup} RETURNS text LANGUAGE sql SECURITY DEFINER AS $$ SELECT $1 $$;
      REVOKE ALL ON FUNCTION ${lookup} FROM PUBLIC;`);
    const lists = ["grant_app_role.sql", "revoke_public_lookups.sql"];
    for (const missing of lists) {
      for (const path of lists) writeFileSync(join(activation, path), path === missing ? `-- ${lookup}` : lookup);
      const findings = scanMigrationsDir(dir.path);
      assert.deepEqual(findings.map(f => f.rule), ["preorg-activation-parity"]);
      assert.match(findings[0]!.message, /base\.cm_preorg_new_lookup/);
      assert.ok(findings[0]!.message.includes(missing));
    }
  });

  test("fails on a real past mistake: index built without CONCURRENTLY or lock_timeout", () => {
    // Reproduces the unguarded pre-fix version of db/0797_app_refresh_tokens.sql.
    const unsafeSql = `
      ALTER TABLE base.cm__app_tokens
        ADD COLUMN IF NOT EXISTS refresh_token_sha256 text;
      CREATE UNIQUE INDEX IF NOT EXISTS cm__app_tokens_refresh_ux
        ON base.cm__app_tokens (org_id, installation_id)
        WHERE refresh_token_sha256 IS NOT NULL AND revoked_at IS NULL;
    `;
    const findings = checkMigrationSql("db/0801_example.sql", unsafeSql, "2026-12-16");
    assert.ok(findings.some((f) => f.rule === "lock-timeout"), "expected lock-timeout finding");
    assert.ok(findings.some((f) => f.rule === "concurrent-index"), "expected concurrent-index finding");
  });

  test("fails on a real past mistake: multi-clause ALTER TABLE ADD CONSTRAINT and inline ADD COLUMN CHECK", () => {
    // Reproduces the unguarded pre-fix version of db/0799 (multi-clause DROP+ADD) and db/0794 (inline ADD COLUMN CHECK).
    const multiClauseSql = `
      BEGIN;
      SET LOCAL lock_timeout = '5s';
      ALTER TABLE base.cm__metafields
        DROP CONSTRAINT cm__metafields_owner_type_check,
        ADD CONSTRAINT cm__metafields_owner_v2 CHECK (owner_type IN ('PRODUCT', 'ORDER'));
      COMMIT;
    `;
    const multiFindings = checkMigrationSql("db/0802_example.sql", multiClauseSql, "2026-12-16");
    assert.equal(multiFindings.length, 1);
    assert.equal(multiFindings[0]!.rule, "not-valid-constraint");
    assert.match(multiFindings[0]!.message, /db\/0799_cart_order_metafields\.sql/);

    const inlineCheckSql = `
      BEGIN;
      SET LOCAL lock_timeout = '5s';
      ALTER TABLE base.cm__orders
        ADD COLUMN IF NOT EXISTS checkout_experiments jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(checkout_experiments) = 'object');
      COMMIT;
    `;
    const inlineFindings = checkMigrationSql("db/0802b_example.sql", inlineCheckSql, "2026-12-16");
    assert.equal(inlineFindings.length, 1);
    assert.equal(inlineFindings[0]!.rule, "not-valid-constraint");
    assert.match(inlineFindings[0]!.message, /db\/0794_checkout_experiments\.sql/);
  });

  test("allows direct indexes and constraints on tables created in the same migration", () => {
    const newTableSql = `
      BEGIN;
      SET LOCAL lock_timeout = '5s';
      CREATE TABLE IF NOT EXISTS base.cm__new_widget (
        id uuid PRIMARY KEY,
        status text NOT NULL
      );
      CREATE INDEX IF NOT EXISTS cm__new_widget_status_idx ON base.cm__new_widget (status);
      ALTER TABLE base.cm__new_widget ADD CONSTRAINT cm__new_widget_status_chk CHECK (status IN ('a', 'b'));
      COMMIT;
    `;
    assert.deepEqual(checkMigrationSql("db/0803_new_table.sql", newTableSql, "2026-12-16"), []);
  });

  test("honors an unexpired inline exception and rejects expired or malformed ones", () => {
    const validException = `
      BEGIN;
      SET LOCAL lock_timeout = '5s';
      -- guardrail-allow(migration-safety): tiny config table with <50 rows expires=2027-06-01 approved=mike
      ALTER TABLE base.cm__shops ADD CONSTRAINT cm__shops_mode_chk CHECK (mode IN ('a', 'b'));
      COMMIT;
    `;
    assert.deepEqual(checkMigrationSql("db/0804_allow.sql", validException, "2026-12-16"), []);

    const expiredException = validException.replace("expires=2027-06-01", "expires=2026-01-01");
    const expiredFindings = checkMigrationSql("db/0804_allow.sql", expiredException, "2026-12-16");
    assert.ok(expiredFindings.some((f) => f.rule === "exception-format"));
    assert.ok(expiredFindings.some((f) => f.rule === "not-valid-constraint"));
  });
});

describe("expand-contract", () => {
  const file = "db/0812_rolling.sql";
  const today = "2026-12-16";
  const prefix = "SET LOCAL lock_timeout = '5s';\n";
  const inspect = (sql: string) => checkMigrationSql(file, prefix + sql, today);
  const rules = (sql: string) => inspect(sql).map(f => f.rule);
  const alter = 'ALTER TABLE IF EXISTS ONLY "base"."orders" ';
  const allow = "-- guardrail-allow(migration-safety): old writers drained expires=2027-01-01 approved=tester";

  test("enforces the new rules above 0811 without moving the lock safety watermark", () => {
    assert.deepEqual(checkMigrationSql("db/0811_cutover.sql", prefix + "DROP TABLE old;"), []);
    assert.deepEqual(rules("DROP TABLE old;"), ["expand-contract-destructive-ddl"]);
    assert.deepEqual(checkMigrationSql("db/0811_cutover.sql", "DROP TABLE old;").map(f => f.rule), ["lock-timeout"]);
  });

  test("rejects table and column removals and renames, including multi-action ALTER", () => {
    for (const sql of [
      "DROP TABLE IF EXISTS base.orders CASCADE;",
      "CREATE TABLE tmp (id int); DROP TABLE tmp, base.orders;",
      "DROP TABLE base.orders; CREATE TABLE base.orders (id int);",
      "CREATE TABLE IF NOT EXISTS base.orders (id int); ALTER TABLE orders DROP COLUMN old;",
      alter + 'DROP COLUMN IF EXISTS "old";',
      alter + "ADD COLUMN a text, DROP b;",
      alter + "RENAME TO sales;",
      alter + "RENAME COLUMN x TO y;",
      alter + "RENAME x TO y;",
    ]) assert.deepEqual(rules(sql), ["expand-contract-destructive-ddl"], sql);
    assert.deepEqual(rules(alter + "DROP CONSTRAINT IF EXISTS chk, ALTER COLUMN x DROP NOT NULL;"), []);
    assert.deepEqual(rules(alter + "RENAME CONSTRAINT x TO y;"), []);
  });

  test("rejects changes of column type, including SET DATA TYPE", () => {
    assert.deepEqual(rules(alter + 'ALTER COLUMN "x" TYPE text USING x::text, ALTER y SET DATA TYPE numeric(8, 2);'),
      ["expand-contract-column-type", "expand-contract-column-type"]);
    assert.deepEqual(rules(alter + "ALTER COLUMN x SET DEFAULT 5;"), []);
    assert.deepEqual(rules(alter + 'ALTER COLUMN "order total" TYPE text, ALTER "item ""name""" SET NOT NULL;'),
      ["expand-contract-column-type", "expand-contract-not-null"]);
    assert.deepEqual(rules(alter + 'ALTER COLUMN "begin drop" TYPE text;'), ["expand-contract-column-type"]);
    assert.deepEqual(rules(alter + 'ALTER COLUMN "order total" DROP DEFAULT;'), ["expand-contract-destructive-ddl"]);
    assert.deepEqual(rules(alter + 'ADD CONSTRAINT ck CHECK ("order total" IS NOT NULL) NOT VALID;' +
      alter + 'VALIDATE CONSTRAINT ck;' + alter + 'ALTER COLUMN "order total" SET NOT NULL;'), []);
  });

  test("rejects removing defaults and disabling triggers on existing tables", () => {
    assert.deepEqual(rules(alter + 'ADD y int, ALTER COLUMN "x" DROP DEFAULT, ALTER z DROP DEFAULT;'),
      ["expand-contract-destructive-ddl", "expand-contract-destructive-ddl"]);
    for (const target of ['"sync"', "ALL", "USER"]) {
      assert.deepEqual(rules(alter + `DISABLE TRIGGER ${target};`), ["expand-contract-single-version"]);
    }
    assert.deepEqual(rules(alter + "ENABLE TRIGGER ALL;"), []);
    assert.deepEqual(rules("CREATE TABLE orders (x int DEFAULT 1); " + alter + "ALTER x DROP DEFAULT, DISABLE TRIGGER ALL;"), []);
  });

  test("rejects destructive object drops and truncation during rolling upgrades", () => {
    for (const sql of [
      "DROP FUNCTION IF EXISTS base.reprice(uuid, integer);",
      "DROP VIEW base.sales;",
      "DROP MATERIALIZED VIEW base.sales;",
      "DROP POLICY tenant_org ON base.cm__orders;",
      "ALTER TABLE base.cm__orders DISABLE ROW LEVEL SECURITY;",
      "CREATE TABLE orders (id int); ALTER TABLE orders DISABLE ROW LEVEL SECURITY;",
      "DROP TYPE base.status CASCADE;",
      "DROP SCHEMA IF EXISTS archive CASCADE;",
      "DROP SEQUENCE base.counter;",
      "TRUNCATE orders;",
      "TRUNCATE TABLE ONLY base.orders RESTART IDENTITY CASCADE;",
    ]) {
      assert.deepEqual(rules(sql), ["expand-contract-destructive-ddl"], sql);
      assert.deepEqual(rules(allow + "\n" + sql), [], sql);
    }
    assert.deepEqual(rules("CREATE TRIGGER audit BEFORE TRUNCATE ON orders EXECUTE FUNCTION log_truncate();"), []);
  });

  test("checks lock and rolling upgrade safety at the DDL line inside DO blocks", () => {
    assert.deepEqual(rules("DO $$ BEGIN ALTER TABLE base.cm__orders DROP COLUMN legacy; END $$;"),
      ["expand-contract-destructive-ddl"]);
    assert.deepEqual(rules("DO $$ BEGIN ALTER TABLE base.cm__orders ADD CONSTRAINT fk FOREIGN KEY (org_id) REFERENCES base.orgs(id); END $$;"),
      ["not-valid-constraint"]);
    const sql = `DO LANGUAGE plpgsql $body_1$
      BEGIN
        IF true THEN
          DROP POLICY tenant_org ON base.cm__orders;
          CREATE INDEX ix ON base.cm__orders (org_id);
          SET LOCAL lock_timeout = '11s';
        END IF;
      END $body_1$;
      DROP TABLE orders;`;
    assert.deepEqual(inspect(sql).sort((a, b) => a.line - b.line).map(f => [f.line, f.rule]), [
      [5, "expand-contract-destructive-ddl"], [6, "concurrent-index"], [7, "lock-timeout"], [10, "expand-contract-destructive-ddl"],
    ]);
    assert.deepEqual(checkMigrationSql(file, "DO $$ BEGIN SET LOCAL lock_timeout = '5s'; END $$;"), []);
    assert.deepEqual(rules("DO LANGUAGE 'plpgsql' $$ BEGIN DROP POLICY p ON orders; END $$;"),
      ["expand-contract-destructive-ddl"]);
    for (const timeout of ["$$12s$$", "E'12s'"]) {
      assert.deepEqual(rules(`DO $m$ BEGIN SET LOCAL lock_timeout = ${timeout}; END $m$;`), ["lock-timeout"]);
    }
  });

  test("DO respects inline approvals, skips quoted dynamic SQL and still checks the next statement", () => {
    const sql = `DO $m$
      BEGIN
        EXECUTE format('ALTER TABLE %I ADD CONSTRAINT fk CHECK (x > 1); DROP TABLE x;', tbl);
        EXECUTE format($fmt$CREATE INDEX ix ON orders (x);$fmt$);
        ${allow}
        ALTER TABLE orders DROP COLUMN old;
        CREATE INDEX ix ON orders (x); ${allow}
        CREATE INDEX iy ON orders (y);
        ALTER TABLE orders DROP COLUMN other;
      END $m$;`;
    assert.deepEqual(inspect(sql).map(f => [f.line, f.rule]), [[10, "expand-contract-destructive-ddl"], [9, "concurrent-index"]]);
    assert.ok(rules(sql.replaceAll("2027", "2025")).includes("exception-format"));
  });

  test("stored routine bodies cannot contribute DDL or annotations, or hide the next statement", () => {
    assert.deepEqual(rules(`CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $$
      BEGIN /* DROP TABLE x; */ RETURN 1; END; $$;
      CREATE OR REPLACE PROCEDURE p() LANGUAGE plpgsql AS $p$
      BEGIN ALTER TABLE orders DROP COLUMN legacy; END; $p$;`), []);
    for (const tag of ["$$", "$body_1$"]) {
      const findings = inspect(`CREATE FUNCTION f() RETURNS text LANGUAGE plpgsql AS ${tag}
        BEGIN
          -- it's a string; NO MIXED WRITERS
          RETURN 'go; DROP TABLE orders; /*';
        END;
        ${tag};
        DROP TABLE orders;`);
      assert.deepEqual(findings.map(f => [f.line, f.rule]), [[8, "expand-contract-destructive-ddl"]]);
    }
    assert.deepEqual(rules("SELECT $$it's a test; /*$$; DROP TABLE orders;"), ["expand-contract-destructive-ddl"]);
    assert.deepEqual(rules("SELECT 'a;b', \"a;b\"; DROP TABLE orders;"), ["expand-contract-destructive-ddl"]);
  });

  test("a no-transaction marker must be a standalone comment outside a quoted body", () => {
    const index = "CREATE INDEX CONCURRENTLY ix ON orders (x);";
    const marker = "-- migrate: no-transaction";
    assert.deepEqual(rules(`SELECT $$\n${marker}\n$$;\n${index}`), ["concurrent-index"]);
    assert.deepEqual(rules(`SELECT 1; ${marker}\n${index}`), ["concurrent-index"]);
    assert.deepEqual(checkMigrationSql(file, `/*\n${marker}\n*/\n${prefix}${index}`, today).map(f => f.rule), ["concurrent-index"]);
    assert.deepEqual(rules(`/* ${marker} */\n${index}`), ["concurrent-index"]);
    assert.deepEqual(checkMigrationSql(file, marker + "\n" + prefix + index, today), []);
  });

  test("escape strings preserve statement boundaries and cannot forge an exception", () => {
    assert.deepEqual(rules(String.raw`SELECT E'\''; DROP TABLE orders;`), ["expand-contract-destructive-ddl"]);
    assert.deepEqual(rules(String.raw`SELECT e'it\'s; DROP TABLE orders; -- NO MIXED WRITERS';`), []);
    assert.deepEqual(rules(String.raw`SELECT E'\' ${allow}';
      DROP TABLE orders;`), ["expand-contract-destructive-ddl"]);
    assert.deepEqual(rules(alter + String.raw`ADD x text DEFAULT E'\', DROP y;', DROP z;`), ["expand-contract-destructive-ddl"]);
  });

  test("SET NOT NULL explains prior validation and compatibility with old writers", () => {
    const [finding] = inspect(alter + "ALTER x SET NOT NULL;");
    assert.match(finding!.message, /prior release.*timed inline exception/i);
    assert.match(finding!.message, /old writers must already supply non-null values/i);
  });

  test("checks defaults per column and rejects volatile calls inside expressions", () => {
    for (const definition of [
      "COLUMN x text NOT NULL",
      "COLUMN IF NOT EXISTS x text DEFAULT NULL NOT NULL",
      "x float DEFAULT (random() * 10) NOT NULL",
      "COLUMN t timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()",
      "COLUMN id uuid DEFAULT gen_random_uuid() NOT NULL",
      "COLUMN name text NOT NULL, ADD COLUMN other text NOT NULL DEFAULT 'ok'",
    ]) assert.deepEqual(rules(alter + "ADD " + definition + ";"), ["expand-contract-not-null"], definition);
    assert.deepEqual(rules(alter + `
      ADD x int,
      ADD y numeric(8,2) NOT NULL DEFAULT 0,
      ADD COLUMN t timestamptz DEFAULT now() NOT NULL,
      ADD COLUMN z text NOT NULL DEFAULT 'random(), NOT NULL',
      ADD COLUMN other text DEFAULT 'not null';`), []);
  });

  test("counts a guarded literal EXECUTE validation only in a migration DO block", () => {
    const add = "ALTER TABLE base.orders ADD CONSTRAINT ck CHECK (x > 0) NOT VALID;\n";
    const literal = "'ALTER TABLE base.orders VALIDATE CONSTRAINT ck'";
    const block = (action: string) => `DO $$ BEGIN IF needed THEN ${action}; END IF; END $$;`;
    assert.deepEqual(rules(add + block(`EXECUTE ${literal}`)), []);
    for (const other of [
      block(`RAISE NOTICE ${literal}`),
      block(`EXECUTE ${literal} || suffix`),
      block(`EXECUTE ${literal.replace("orders", "payments")}`),
      `CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$ BEGIN EXECUTE ${literal}; END $$;`,
    ]) assert.deepEqual(rules(add + other), ["not-valid-constraint"]);
  });

  test("accepts only a matching, already validated IS NOT NULL check on the same table and column", () => {
    const add = alter + 'ADD CONSTRAINT "ck" CHECK ("x" IS NOT NULL) NOT VALID;\n';
    const validate = "ALTER TABLE base.orders VALIDATE CONSTRAINT ck;\n";
    const enforce = "ALTER TABLE orders ALTER COLUMN x SET NOT NULL;";
    assert.deepEqual(rules(add + validate + enforce), []);
    for (const sql of [
      enforce,
      add + validate + enforce.replace("COLUMN x", "y"),
      add + validate + enforce.replace("COLUMN x", 'COLUMN "X"'),
      add + validate + enforce.replace("orders", "payments"),
      add + validate.replace("ck", "other") + enforce,
      add + enforce + validate,
      validate + add + enforce,
      add.replace("NOT VALID", "") + validate + enforce,
      add.replace("IS NOT NULL", "IS NOT NULL OR true") + validate + enforce,
      add + validate + alter + "DROP CONSTRAINT ck;\n" + enforce,
    ]) assert.ok(rules(sql).includes("expand-contract-not-null"), sql);
  });

  test("permits incompatible DDL only on tables created earlier in the same migration", () => {
    assert.deepEqual(rules(`
      CREATE TABLE base.stage (a text, b int);
      ALTER TABLE stage ALTER a TYPE integer, DROP COLUMN b, ADD c text NOT NULL;
      DROP TRIGGER IF EXISTS tr ON base.stage;
      DROP TABLE stage;
      DROP TABLE IF EXISTS pg_temp.stage;
      CREATE TEMP TABLE stage (x text);
      DROP TABLE stage;
      CREATE UNLOGGED TABLE counters (x text);
      DROP TABLE counters;`), []);
  });

  test("detects dropped triggers and explicit cutover comments, ignoring ordinary comments and SQL strings", () => {
    for (const sql of [
      "DROP TRIGGER IF EXISTS tr ON base.orders;",
      "DROP TRIGGER tr ON base.orders CASCADE;",
      "-- SINGLE-VERSION CUTOVER REQUIRED (NO MIXED WRITERS)",
      "/* no mixed writers */",
    ]) assert.deepEqual(rules(sql), ["expand-contract-single-version"], sql);
    assert.deepEqual(rules(`-- DROP TRIGGER tr ON orders;
      /* ALTER TABLE orders RENAME TO old; */
      SELECT '-- NO MIXED WRITERS', 'DROP TABLE orders', 'ALTER TABLE orders DROP COLUMN x';`), []);
  });

  test("checks approval and expiry for each rule, including cutover annotations", () => {
    for (const sql of ["DROP TABLE orders;", alter + "ALTER x TYPE int;", alter + "ALTER x SET NOT NULL;", "-- NO MIXED WRITERS"]) {
      assert.deepEqual(rules(allow + "\n" + sql), []);
      assert.deepEqual(rules(sql + " " + allow), []);
      for (const invalid of [allow.replace("2027", "2025"), allow.replace(" approved=tester", "")]) {
        assert.deepEqual(rules(invalid + "\n" + sql), ["exception-format", ...rules(sql)]);
      }
    }
    assert.deepEqual(rules(allow + "\n\nDROP TABLE orders;"), ["expand-contract-destructive-ddl"]);
    assert.deepEqual(rules("DROP TABLE orders; " + allow + "\nDROP TABLE customers;"), ["expand-contract-destructive-ddl"]);
    assert.deepEqual(rules("DROP TABLE orders; SELECT '" + allow + "';"), ["expand-contract-destructive-ddl"]);
  });

  test("historical scans catch the cutover while --expand-contract-all isolates the new rules", () => {
    for (const flag of ["--expand-contract-all", "--after=0"]) {
      const result = spawnSync(process.execPath, ["scripts/check-migration-safety.ts", flag], { cwd: REPO_ROOT, encoding: "utf8" });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /0808_shop_counters\.sql:11 \[expand-contract-single-version\]/);
      assert.equal(result.stderr.includes("[lock-timeout]"), flag === "--after=0");
    }
  });

  test("explicit CLI audit catches the real 0808 cutover on line 11", () => {
    const result = spawnSync(process.execPath, ["scripts/check-migration-safety.ts", "--expand-contract", "db/0808_shop_counters.sql"],
      { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /0808_shop_counters\.sql:11 \[expand-contract-single-version\]/);
    assert.match(result.stderr, /1 violation\(s\)/);
  });

  test("the explicit audit of 0835 through 0848 finds only the missing PUBLIC revoke", () => {
    const files = readdirSync(join(REPO_ROOT, "db")).filter(name => /^08(3[5-9]|4[0-8])_.*\.sql$/.test(name)).sort();
    assert.equal(files.length, 14, files.join(", "));
    const result = spawnSync(process.execPath, ["scripts/check-migration-safety.ts", "--expand-contract", ...files.map(name => join("db", name))],
      { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /0844_shop_myshopify_domain\.sql:\d+ \[security-definer-public-revoke\]/);
    assert.match(result.stderr, /1 violation\(s\)/);
  });
});
