// pnpm verify fast: needs no database
// Round 2 of the PR #89 review, P3 items.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { liveKeyRefusal, makeRunId } from "./cli.ts";
import { Runner, type Context } from "./run.ts";
import { envFileLiveKeys, liveKeyVariables, redact } from "./safety.ts";
import { db } from "./suites/db.ts";
import { databaseName } from "./db-lifecycle.ts";

const FAKE = "sk_live_FAKE0000000000000000";
const scratch = () => mkdtempSync(join(tmpdir(), "verify-r2-"));
const ctx = (out: string, suite = "db"): Context => ({
  repo: out, out, runid: "abc12345", suite, env: { PATH: process.env.PATH }, port: async () => 1,
  options: { baseRef: "origin/m1/v1", chromium: "/usr/bin/chromium" },
  db: (part) => ({ name: databaseName(suite, "abc12345", part), url: `postgres://u:p@127.0.0.1/${databaseName(suite, "abc12345", part)}` }),
});

test("P3: redaction covers an empty URL user, Basic auth and PGPASSWORD", () => {
  const out = redact("postgres://:pw123456@127.0.0.1/x\nAuthorization: Basic dXNlcjpwYXNzd29yZA==\nPGPASSWORD=s3cretvalue psql");
  for (const secret of ["pw123456", "dXNlcjpwYXNzd29yZA", "s3cretvalue"]) assert.ok(!out.includes(secret), out);
});

test("P3: run ids are 8 random characters with no time prefix (2.8e12 values, not 4096 per second)", () => {
  const ids = new Set(Array.from({ length: 2000 }, () => makeRunId()));
  assert.equal(ids.size, 2000);
  for (const id of ids) assert.match(id, /^[a-z0-9]{8}$/);
});

test("P3: --list says ui needs the network (it runs pnpm install)", () => {
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./cli.ts", import.meta.url)), "--list"], { env: { PATH: process.env.PATH }, encoding: "utf8" });
  assert.match(run.stdout, /^ui\n(?:.*\n){2}  needs: .*the network/m);
});

test("P3: an interrupted run's VERDICT.json records exit code 130", async () => {
  const { buildVerdict } = await import("./cli.ts");
  const input = { suite: "db", runid: "abc12345", startedAt: "s", finishedAt: "f", git: { sha: "x", dirty: false }, node: "26", postgres: null,
    databases: { created: [], dropped: [], kept: false }, steps: [] };
  assert.equal(buildVerdict(input, true).exitCode, 130);
  assert.equal(buildVerdict(input).exitCode, 1);
});

test("P3: a required test folder with no tests fails; an optional one is an optional skip", async () => {
  const { folderPatterns } = await import("./suites/steps.ts");
  const root = scratch();
  mkdirSync(join(root, "src/a"), { recursive: true });
  writeFileSync(join(root, "src/a/x.test.ts"), "");
  mkdirSync(join(root, "src/renamed"), { recursive: true });
  const { patterns, missing } = folderPatterns({ ...ctx(root), repo: root }, ["src/a", "src/renamed", "src/gone"], ["src/maybe"]);
  assert.deepEqual(patterns, ["src/a/**/*.test.ts"]);
  assert.deepEqual(missing.map((s) => [s.name, s.fail ? "fail" : s.skip ? "skip" : "run", s.required]),
    [["src/renamed tests", "fail", true], ["src/gone tests", "fail", true], ["src/maybe tests", "skip", false]]);
});

test("P3: a ui family with no spec files is refused (Playwright given none runs every spec)", async () => {
  const { familySpecs } = await import("./ui-family.ts");
  assert.throws(() => familySpecs({ name: "empty", engine: "e.mjs", config: "c.ts", specs: () => [] }, ["a.spec.ts"]), /has no spec files/);
  assert.deepEqual(familySpecs({ name: "one", engine: "e.mjs", config: "c.ts", specs: (all) => all }, ["a.spec.ts"]), ["a.spec.ts"]);
});
