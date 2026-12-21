import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { checkShards, concurrency, parseShard, shardFiles, splitArgs, testWeight, timingWeights } from "./test-run.ts";

function runRestricted(t: TestContext, source: string) {
  const dir = mkdtempSync(join(tmpdir(), "restricted-runner-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = join(dir, "reporter-fixture.mjs");
  writeFileSync(fixture, source);
  return spawnSync(process.execPath, ["scripts/test-restricted-role.ts", "--out", join(dir, "results.jsonl"), fixture], {
    cwd: new URL("../../", import.meta.url), encoding: "utf8",
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, DATABASE_URL: process.env.DATABASE_URL ?? "unused" },
  });
}

test("the restricted runner counts a standalone failure alongside a failing suite's test", (t) => {
  const result = runRestricted(t, `
    import { describe, test } from "node:test";
    test("standalone", () => { throw new Error("first"); });
    describe("suite", () => test("nested", () => { throw new Error("second"); }));
  `);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /restricted role: 2 tests, 2 failed, in 1 of 1 files/);
  assert.match(result.stdout, /- standalone/);
  assert.match(result.stdout, /- nested/);
});

test("the restricted runner counts a suite whose body throws as a failure", (t) => {
  const result = runRestricted(t, `
    import { describe } from "node:test";
    describe("broken body", () => { throw new Error("body"); });
  `);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /restricted role: 1 tests, 1 failed, in 1 of 1 files/);
  assert.match(result.stdout, /- broken body/);
});

test("the restricted runner counts a suite whose after hook throws as a failure", (t) => {
  const result = runRestricted(t, `
    import { after, describe, test } from "node:test";
    describe("broken hook", () => {
      after(() => { throw new Error("hook"); });
      test("fine", () => {});
    });
  `);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /restricted role: 2 tests, 1 failed, in 1 of 1 files/);
  assert.match(result.stdout, /- broken hook/);
});

test("concurrency defaults to three and TEST_CONCURRENCY can override it", () => {
  assert.equal(concurrency({}), 3);
  assert.equal(concurrency({ TEST_CONCURRENCY: "5" }), 5);
  assert.equal(concurrency({ TEST_CONCURRENCY: "" }), 3);
  for (const bad of ["0", "-1", "2.5", "many"]) assert.throws(() => concurrency({ TEST_CONCURRENCY: bad }), /TEST_CONCURRENCY/);
});

test("flags go to node, everything else is a file or glob", () => {
  assert.deepEqual(splitArgs(["--test-skip-pattern=x", "src/a.test.ts", "--test-only"]), { flags: ["--test-skip-pattern=x", "--test-only"], patterns: ["src/a.test.ts"] });
});

test("a separate flag value stays with the flag, including when no globs are given", () => {
  const flags = ["--test-name-pattern", "refund order", "--test-concurrency", "2", "--test-only"];
  assert.deepEqual(splitArgs(flags), { flags, patterns: [] });
  assert.deepEqual(splitArgs([...flags, "src/a.test.ts"]), { flags, patterns: ["src/a.test.ts"] });
});

test("the runner consumes --shard without changing the Node flags or file patterns", () => {
  for (const shardArgs of [["--shard", "2/4"], ["--shard=2/4"]]) {
    assert.deepEqual(splitArgs(["--test-concurrency", "2", ...shardArgs, "src/ops/*.test.ts"]), {
      flags: ["--test-concurrency", "2"], patterns: ["src/ops/*.test.ts"], shard: { index: 2, total: 4 },
    });
  }
  assert.deepEqual(splitArgs(["--", "--shard"]), { flags: [], patterns: ["--shard"] });
  for (const bad of ["", "0/4", "5/4", "1/0", "1.5/4", "-1/4", "1/9007199254740992", "1/4/2"]) {
    assert.throws(() => splitArgs(["--shard", bad]), /--shard/);
  }
  assert.throws(() => splitArgs(["--shard"]), /--shard/);
  assert.throws(() => splitArgs(["--shard=1/4", "--shard=2/4"]), /--shard/);
  assert.throws(() => splitArgs(["--test-shard", "1/2", "--shard=2/4"]), /--test-shard/);
});

test("shards start with the heaviest files and fill the lightest shard first", () => {
  const files = [
    { path: "a", weight: 2 }, { path: "b", weight: 3 }, { path: "c", weight: 9 },
    { path: "d", weight: 5 }, { path: "e", weight: 2 },
  ];
  const shards = ["1/2", "2/2"].map(parseShard);
  assert.deepEqual(shards.map((shard) => shardFiles(files, shard)), [["c", "e"], ["d", "b", "a"]]);
  assert.deepEqual(checkShards(files, shards), [2, 3]);
  assert.deepEqual(shardFiles(files, parseShard("6/9007199254740991")), []);
});

test("equal weights use sorted file order and cover each file once", () => {
  const files = ["a", "b", "c", "d", "e", "f", "g", "h", "i"].map((path) => ({ path, weight: 1 }));
  const shards = ["1/4", "2/4", "3/4", "4/4"].map(parseShard);
  assert.deepEqual(shards.map((shard) => shardFiles(files, shard)), [["a", "e", "i"], ["b", "f"], ["c", "g"], ["d", "h"]]);
  assert.deepEqual(checkShards(files, shards), [3, 2, 2, 2]);
  assert.throws(() => checkShards(files, shards.slice(1)), /shard count/);
  assert.throws(() => checkShards(files, [...shards.slice(1), shards[1]]), /more than one shard/);
  assert.throws(() => checkShards(files.slice(0, 3), shards), /no test files/);
});

test("a timing refresh requires one valid duration per current file across all reports", () => {
  const files = ["a", "b", "c"];
  const reports = [{ a: 18_250.3, c: 4_000 }, { b: 31_800 }];
  assert.deepEqual(timingWeights(files, reports), { a: 18, b: 32 });
  assert.deepEqual(timingWeights(files, reports.toReversed()), { a: 18, b: 32 });
  assert.throws(() => timingWeights(files, [...reports, { c: 0 }]), /duplicate/);
  assert.throws(() => timingWeights(files, [...reports, { deleted: 35_000 }]), /unexpected/);
  assert.throws(() => timingWeights([...files, "new"], reports), /missing/);
  for (const a of [-1, NaN, Infinity, "100", null]) {
    assert.throws(() => timingWeights(["a"], [{ a }]), /invalid/);
  }
});

test("measured weights guide assignment but only discovered files determine membership", () => {
  const measured = { a: 50, deleted: 100 };
  const files = ["a", "b", "c", "new"].map(path => ({ path, weight: testWeight(path, 8192, measured) }));
  const shards = ["1/2", "2/2"].map(parseShard);
  assert.deepEqual(shards.map(shard => shardFiles(files, shard)), [["a"], ["b", "c", "new"]]);
  assert.deepEqual(checkShards(files, shards), [1, 3]);
  assert.ok(testWeight("empty", 0, measured) > 0);
  assert.ok(testWeight("new", 16_384, measured) > testWeight("new", 1024, measured));
});

test("an alphabetically late slow file can start in the first eight slots", () => {
  const files = [
    { path: "a", weight: 29 },
    ...Array.from({ length: 18 }, (_, i) => ({ path: `b${i}`, weight: 4 })),
    { path: "z", weight: 30 },
  ];
  const shards = ["1/2", "2/2"].map(parseShard);
  const [first, second] = shards.map(shard => shardFiles(files, shard).sort());
  assert.ok(first.includes("z") && first.indexOf("z") < 8);
  assert.ok(second.includes("a"));
  assert.deepEqual(checkShards(files, shards), [first.length, second.length]);
});

test("both late files start in the first wave even after the small files are assigned", () => {
  const files = [
    ...Array.from({ length: 16 }, (_, i) => ({ path: `a${String(i).padStart(2, "0")}`, weight: i % 4 + 1 })),
    { path: "y", weight: 9 }, { path: "z", weight: 8 },
  ];
  const shards = ["1/2", "2/2"].map(parseShard);
  const groups = shards.map(shard => shardFiles(files, shard).sort());
  assert.deepEqual(groups.flat().sort(), files.map(file => file.path));
  for (const path of ["y", "z"]) {
    assert.ok(groups.some(group => group.slice(0, 8).includes(path)), path);
  }
});
