// pnpm verify fast: needs no database
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkE2eDatabaseUrl } from "../../apps/admin/scripts/e2e-database-guard.mjs";
import { checkTarget, databaseName, dropDatabases, leftoverPrefixes } from "./db-lifecycle.ts";
import { FAMILIES } from "./ui-family.ts";

const SERVER = "postgres://postgres:dev@127.0.0.1:5432/commerce_t_anything";

test("names are commerce_t_verify_<suite>_<runid>[_<part>]", () => {
  assert.equal(databaseName("money", "abc12345"), "commerce_t_verify_money_abc12345");
  assert.equal(databaseName("stripe-sandbox", "abc12345"), "commerce_t_verify_stripe_sandbox_abc12345");
  assert.equal(databaseName("ui", "abc12345", "set2"), "commerce_t_verify_ui_abc12345_set2");
});

test("every name the CLI makes passes the admin e2e database guard unchanged (the VAL2 clash)", () => {
  const names = [
    ...["fast", "money", "contract", "db", "stripe-sandbox"].map((s) => databaseName(s, "abc12345")),
    databaseName("contract", "abc12345", "events"), databaseName("db", "abc12345", "ledger"),
    ...FAMILIES.map((f) => databaseName("ui", "abc12345", f.name)),
  ];
  for (const name of names) {
    const url = `postgres://postgres:dev@127.0.0.1:5432/${name}`;
    assert.deepEqual(checkE2eDatabaseUrl(url), { ok: true, name });
    assert.deepEqual(checkTarget(SERVER, name), { ok: true, url });
  }
});

test("refuses a remote host, a name outside commerce_t_, a name over 63 characters, and no DATABASE_URL", () => {
  const refused = (base: string | undefined, name: string, reason: RegExp) => {
    const result = checkTarget(base, name);
    assert.equal(result.ok, false, name);
    assert.match(!result.ok ? result.reason : "", reason);
    assert.ok(!(!result.ok && result.reason.includes("dev@")), "the reason never holds the URL");
  };
  refused("postgres://postgres:dev@db.example.com:5432/x", "commerce_t_verify_db_abc12345", /host is db\.example\.com/);
  refused("postgres://postgres:dev@10.0.0.5/x", "commerce_t_verify_db_abc12345", /host/);
  refused(SERVER, "commerce", /does not start with commerce_t_/);
  refused(SERVER, "commerce_setx", /does not start with commerce_t_/); // the guard's legacy names are not enough here
  refused(SERVER, "postgres", /does not start with commerce_t_/);
  refused(SERVER, `commerce_t_${"x".repeat(60)}`, /longer than 63/);
  refused(SERVER, "commerce_t_Upper", /e2e-database-guard\.mjs refuses it/);
  refused("postgres://postgres:dev@127.0.0.1:5432/x?host=db.example.com", "commerce_t_verify_db_abc12345", /sets host/);
  refused(undefined, "commerce_t_verify_db_abc12345", /DATABASE_URL is not set/);
});

test("the leftovers of a run are its own names and its test templates, all under commerce_t_", () => {
  const prefixes = leftoverPrefixes(SERVER, "commerce_t_verify_money_abc12345");
  assert.equal(prefixes[0], "commerce_t_verify_money_abc12345");
  assert.equal(prefixes.length, 2);
  assert.match(prefixes[1], /^commerce_t_verify_[a-z_]*_tpl_[0-9a-f]{10}_$/);
});

test("dropDatabases refuses a prefix outside commerce_t_ before it connects", async () => {
  await assert.rejects(dropDatabases("postgres://u:p@127.0.0.1:1/x", ["commerce"]), /refusing to drop databases named commerce\*/);
});
