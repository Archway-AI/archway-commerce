import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { makeEvidence, parseFlags, statusOf } from "./evidence.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "conformance-evidence-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

const KEYS = ["commit", "executed", "failed", "passed", "reason", "skipped", "status", "suite", "timestamp"];

function run(script: string, args: string[], oracle: string | undefined) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ARCHWAY_ORACLE_DIR;
  if (oracle !== undefined) env.ARCHWAY_ORACLE_DIR = oracle;
  return spawnSync(process.execPath, [script, ...args], { cwd: root, env, encoding: "utf8", timeout: 60_000 });
}
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));

describe("evidence helpers", () => {
  test("zero executed is SKIPPED, a failure is FAIL, otherwise PASS", () => {
    assert.equal(statusOf({ executed: 0, failed: 0 }), "SKIPPED");
    assert.equal(statusOf({ executed: 4, failed: 0 }), "PASS");
    assert.equal(statusOf({ executed: 4, failed: 1 }), "FAIL");
  });

  test("flags", () => {
    assert.deepEqual(parseFlags(["--require-oracle", "--report", "a.json"]), { requireOracle: true, report: "a.json", json: false });
    assert.deepEqual(parseFlags(["--report=b.json", "--json"]), { requireOracle: false, report: "b.json", json: true });
    assert.throws(() => parseFlags(["--report"]), /--report needs a file path/);
    assert.throws(() => parseFlags(["--report", "--json"]), /--report needs a file path/);
  });

  test("evidence counts and carries the checkout commit or null", () => {
    const ev = makeEvidence("demo", { passed: 3, failed: 1, skipped: 2 });
    assert.equal(ev.executed, 4);
    assert.equal(ev.status, "FAIL");
    assert.equal(ev.skipped, 2);
    assert.ok(ev.commit === null || /^[0-9a-f]{40}$/.test(ev.commit));
    assert.equal(new Date(ev.timestamp).toISOString(), ev.timestamp);
  });
});

const runners = [
  { suite: "storefront", script: "conformance/run.ts", oracleRel: "conformance/fixtures" },
  { suite: "events", script: "conformance/events/run.ts", oracleRel: "conformance/events/fixtures" },
];

for (const { suite, script, oracleRel } of runners) {
  describe(`${script} without external oracle fixtures`, () => {
    const emptyOracle = join(tmp, `${suite}-empty`);
    mkdirSync(join(emptyOracle, oracleRel), { recursive: true });
    const bare = join(tmp, `${suite}-bare`);
    mkdirSync(bare);

    for (const [label, oracle] of [["an empty fixture directory", emptyOracle], ["an oracle checkout with no such directory", bare], ["no ARCHWAY_ORACLE_DIR", undefined]] as const) {
      test(`${label}: SKIPPED, exit 0, never PASS`, () => {
        const report = join(tmp, `${suite}-skip-${label.replace(/\W+/g, "-")}.json`);
        const r = run(script, ["--report", report], oracle);
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, /SKIPPED/);
        assert.doesNotMatch(r.stdout, /^PASS/m);
        const ev = read(report);
        assert.deepEqual(Object.keys(ev).sort(), KEYS);
        assert.equal(ev.suite, suite);
        assert.equal(ev.status, "SKIPPED");
        assert.deepEqual([ev.executed, ev.passed, ev.failed], [0, 0, 0]);
        assert.ok(ev.commit === null || /^[0-9a-f]{40}$/.test(ev.commit));
      });

      test(`${label}: --require-oracle exits non-zero and reports FAIL`, () => {
        const report = join(tmp, `${suite}-required-${label.replace(/\W+/g, "-")}.json`);
        const r = run(script, ["--require-oracle", "--report", report], oracle);
        assert.equal(r.status, 1, r.stdout);
        assert.match(r.stderr, /external oracle fixtures missing/);
        const ev = read(report);
        assert.equal(ev.status, "FAIL");
        assert.equal(ev.executed, 0);
        assert.match(ev.reason, /--require-oracle/);
      });
    }

    test("ARCHWAY_ORACLE_DIR naming a missing directory also fails --require-oracle, without a stack trace", () => {
      const r = run(script, ["--require-oracle"], join(tmp, "does-not-exist"));
      assert.equal(r.status, 1);
      assert.match(r.stderr, /must point to an existing directory/);
      assert.doesNotMatch(r.stderr, /\n\s+at /);
    });

    test("--json prints the evidence as the last line", () => {
      const r = run(script, ["--json"], emptyOracle);
      assert.equal(r.status, 0, r.stderr);
      const ev = JSON.parse(r.stdout.trim().split("\n").at(-1)!);
      assert.equal(ev.status, "SKIPPED");
      assert.deepEqual(Object.keys(ev).sort(), KEYS);
    });
  });
}
