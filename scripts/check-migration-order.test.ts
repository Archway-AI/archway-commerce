import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadMigrations } from "./lib/migrate.ts";

test("each db/*.sql migration has a unique number", () => {
  const seen = new Map<string, string>();
  for (const { name } of loadMigrations(new URL("../db/", import.meta.url))) {
    const number = name.slice(0, 4);
    assert.ok(!seen.has(number), `${name} shares migration number ${number} with ${seen.get(number)}`);
    seen.set(number, name);
  }
});

test("new migrations sort above the highest number on the given base ref", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "migration-order-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd });
  const commit = (message: string) => git("-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", message);
  git("init", "-q");
  mkdirSync(join(cwd, "db"));
  const write = (name: string) => writeFileSync(join(cwd, "db", name), "select 1;\n");
  write("0300_orders.sql");
  write("0500_catalog.sql");
  git("add", "db");
  commit("base");
  git("tag", "base");

  const cli = fileURLToPath(new URL("./check-migration-order.ts", import.meta.url));
  const check = (ref: string) => spawnSync(process.execPath, [cli, ref], { cwd, encoding: "utf8" });
  write("0510_tax.sql");
  const passing = check("base");
  assert.equal(passing.status, 0, passing.stderr);
  assert.notEqual(check("missing-ref").status, 0);

  write("0510_shipping.sql");
  const duplicate = check("base");
  assert.equal(duplicate.status, 1, duplicate.stderr);
  assert.match(duplicate.stderr, /0510_shipping\.sql.*0510_tax\.sql/);
  rmSync(join(cwd, "db", "0510_shipping.sql"));

  write("0310_returns.sql");
  git("add", "db/0310_returns.sql");
  commit("add a migration below the base");
  write("0500_zones.sql");
  const failing = check("base");
  assert.equal(failing.status, 1, failing.stderr);
  for (const name of ["0310_returns.sql", "0500_zones.sql", "0500_catalog.sql"]) {
    assert.ok(failing.stderr.includes(name), failing.stderr);
  }
  assert.doesNotMatch(failing.stderr, /0300_orders|0510_tax/);
});
