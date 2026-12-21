// pnpm verify fast: needs no database
// Round 2 of the PR #89 review, P2 items: each test was red before its fix (evidence/round2/red.log in the VERIFYCLI1 lane).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, WriteStream } from "node:fs";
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

test("P2-1: a live key in <repo>/.env or apps/admin/.env* is refused by file and NAME, never by value", () => {
  const root = scratch();
  mkdirSync(join(root, "apps/admin"), { recursive: true });
  writeFileSync(join(root, ".env"), `STRIPE_SECRET_KEY=${FAKE}\nARCHWAY_ALLOW_LIVE_STRIPE=1\nOK=sk_test_x\n`);
  writeFileSync(join(root, "apps/admin/.env.local"), `QUOTED="${FAKE}"\n`);
  assert.deepEqual(envFileLiveKeys(root), [{ file: ".env", name: "STRIPE_SECRET_KEY" }, { file: "apps/admin/.env.local", name: "QUOTED" }]);
  const message = liveKeyRefusal({ PATH: "/bin" }, root)!;
  assert.match(message, /\.env: STRIPE_SECRET_KEY/);
  assert.match(message, /apps\/admin\/\.env\.local: QUOTED/);
  assert.ok(!message.includes("FAKE0000"));
  assert.equal(liveKeyRefusal({ PATH: "/bin" }, scratch()), undefined);
});

test("P2-1: a live key anywhere in a value is found, not only at its start", () => {
  assert.deepEqual(liveKeyVariables({ A: ` ${FAKE}`, B: `"${FAKE}"`, C: `x=rk_live_FAKE0000000000000000`, D: "sk_test_x" }), ["A", "B", "C"]);
});

test("P2-1: every step disables live payments, and a variable a step removes stays removed when the child loads a .env", async () => {
  const out = scratch();
  writeFileSync(join(out, ".env"), "ARCHWAY_ALLOW_LIVE_STRIPE=1\nDATABASE_URL_UNPOOLED=postgres://u:p@db.example.com/x\n");
  const runner = new Runner(ctx(out), false);
  const result = await runner.run({
    kind: "run", name: "env", env: { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1", ARCHWAY_ALLOW_LIVE_STRIPE: "1", DATABASE_URL_UNPOOLED: undefined },
    command: [process.execPath, "-e", "process.loadEnvFile('.env'); console.log(JSON.stringify([process.env.ARCHWAY_ALLOW_LIVE_PAYMENTS, process.env.ARCHWAY_ALLOW_LIVE_STRIPE, process.env.DATABASE_URL_UNPOOLED ?? null]))"],
  });
  assert.equal(result.status, "pass");
  assert.match(readFileSync(join(out, result.log!), "utf8"), /\["0","0",""\]/);
});

test("Runner waits for the final log write before checking expected output", async (t) => {
  const write = WriteStream.prototype._write;
  t.mock.method(WriteStream.prototype, "_write", function (this: WriteStream, ...args: Parameters<typeof write>) {
    setImmediate(() => write.apply(this, args));
  });
  const runner = new Runner(ctx(scratch()), false);
  // Without a newline, the runner buffers all output until the child closes.
  const result = await runner.run({
    kind: "run", name: "flush", command: [process.execPath, "-e", "process.stdout.write('done')"], expect: /^done$/,
  });
  assert.equal(result.status, "pass", result.reason);
});

test("P2-1: the db suite gives the migrator an explicit DATABASE_URL_UNPOOLED", async () => {
  for (const step of (await db.plan(ctx(scratch()))).filter((s) => s.name.startsWith("migrator"))) {
    assert.equal(step.env?.DATABASE_URL_UNPOOLED, step.env?.DATABASE_URL);
  }
});

test("P2-2: stopAll returns only when the step's whole process group is gone", async () => {
  const out = scratch();
  const runner = new Runner(ctx(out), false);
  // sh exits on SIGTERM; its child ignores SIGTERM and would outlive it (as a CREATE DATABASE in flight outlived the test runner).
  const grandchild = `process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)`;
  const running = runner.run({ kind: "run", name: "group", command: ["sh", "-c", `echo pgid $$; ${JSON.stringify(process.execPath)} -e "${grandchild}" & wait`] });
  let pgid = 0;
  for (let i = 0; i < 50 && !pgid; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try { pgid = Number(/pgid (\d+)/.exec(readFileSync(join(out, "logs/01-db-group.log"), "utf8"))?.[1] ?? 0); } catch { /* not yet */ }
  }
  assert.ok(pgid > 0);
  await new Promise((r) => setTimeout(r, 300));
  await runner.stopAll(1500);
  const alive = (() => { try { process.kill(-pgid, 0); return true; } catch { return false; } })();
  if (alive) process.kill(-pgid, "SIGKILL");
  assert.equal(alive, false, "a process of the step's group is still running after stopAll");
  await running;
});

test("P2-3: the first migrator check fails on 'up to date: nothing to apply' and passes on an applied file", async () => {
  const first = (await db.plan(ctx(scratch()))).find((s) => s.name === "migrator: first apply to the empty database")!;
  const expect = first.kind === "run" ? first.expect! : /never/;
  assert.equal(expect.test("target ok: database \"x\" on 127.0.0.1\nup to date: nothing to apply\n"), false);
  assert.equal(expect.test("target ok\napplied 0000_scratch_core.sql\napplied loyalty/0001_points.sql\n"), true);
});

