import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cases = fileURLToPath(new URL("./cases", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "conformance-reference-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

function run(args: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: "" };
  delete env.ARCHWAY_ORACLE_DIR;
  return spawnSync(process.execPath, ["conformance/reference/run.ts", ...args], { cwd: root, env, encoding: "utf8", timeout: 60_000 });
}

test("the public reference suite passes with no database and no oracle, and writes its evidence", () => {
  const report = join(tmp, "reference.json");
  const r = run(["--report", report]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const ev = JSON.parse(readFileSync(report, "utf8"));
  assert.equal(ev.suite, "reference");
  assert.equal(ev.status, "PASS");
  assert.ok(ev.executed >= 3);
  assert.equal(ev.passed, ev.executed);
  assert.equal(ev.failed, 0);
  for (const name of ["cart-discount-gift-card-tender", "partial-fulfillment-refund-quantities", "webhook-envelope-hmac"]) assert.match(r.stdout, new RegExp(`PASS  ${name}`));
});

test("a wrong expectation fails the run and names the step and field", () => {
  const dir = join(tmp, "wrong");
  cpSync(cases, dir, { recursive: true });
  const file = join(dir, "cart-discount-gift-card-tender.json");
  writeFileSync(file, readFileSync(file, "utf8").replace('"payableMinor": "3620"', '"payableMinor": "3621"'));
  const report = join(tmp, "wrong.json");
  const r = run(["--cases", dir, "--report", report]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /step 2: \$\.payableMinor: expected "3621", got "3620"/);
  assert.equal(JSON.parse(readFileSync(report, "utf8")).status, "FAIL");
});

test("a tampered HMAC expectation is caught against the real signing code", () => {
  const dir = join(tmp, "hmac");
  cpSync(cases, dir, { recursive: true });
  const file = join(dir, "webhook-envelope-hmac.json");
  writeFileSync(file, readFileSync(file, "utf8").replace('"signature": "046+', '"signature": "146+'));
  const r = run(["--cases", dir]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /FAIL  webhook-envelope-hmac/);
});

test("no cases is SKIPPED, not PASS", () => {
  const dir = join(tmp, "none");
  cpSync(cases, dir, { recursive: true });
  const report = join(tmp, "none.json");
  const r = run(["--cases", dir, "--case", "no-such-case", "--report", report]);
  assert.equal(r.status, 0);
  const ev = JSON.parse(readFileSync(report, "utf8"));
  assert.equal(ev.status, "SKIPPED");
  assert.equal(ev.executed, 0);
});
