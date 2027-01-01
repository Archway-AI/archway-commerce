// pnpm verify fast: needs no database
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildConformanceManifest, expectedNonCartFixtureFiles, parseRunnerFlags, type ConformanceManifest } from "./run.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "conformance-manifest-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

function runChild(args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
  });
}

test("expectedNonCartFixtureFiles reflects the 96 non-cart Storefront queries", () => {
  const expected = expectedNonCartFixtureFiles();
  assert.equal(expected.length, 96);
  assert.equal(expected.some((f) => f.startsWith("Cart")), false);
});

test("parseRunnerFlags parses --manifest, --require-complete-corpus, and CONFORMANCE_REQUIRE_COMPLETE=1", () => {
  const a = parseRunnerFlags(["--manifest", "out/m.json", "--require-complete-corpus"], {});
  assert.equal(a.manifest, "out/m.json");
  assert.equal(a.requireCompleteCorpus, true);
  assert.equal(a.requireOracle, true);

  const b = parseRunnerFlags(["--manifest=out/m2.json"], { CONFORMANCE_REQUIRE_COMPLETE: "1" });
  assert.equal(b.manifest, "out/m2.json");
  assert.equal(b.requireCompleteCorpus, true);
  assert.equal(b.requireOracle, true);

  assert.throws(() => parseRunnerFlags(["--manifest"], {}), /--manifest needs a file path/);
  assert.throws(() => parseRunnerFlags(["--manifest="], {}), /--manifest needs a file path/);
  assert.throws(() => parseRunnerFlags(["--manifest=   "], {}), /--manifest needs a file path/);
});

test("buildConformanceManifest produces deterministic counts and sorted fixture lists", () => {
  const m = buildConformanceManifest({
    commit: "3a05f8b124649a40bddc61db9aa004abe5a449dc",
    expectedFixtures: ["b.json", "a.json", "c.json", "d.json"],
    executedFixtures: ["b.json", "a.json", "c.json"],
    exactMatches: 1,
    shapeOnlyFixtures: ["b.json"],
    failedFixtures: ["c.json"],
    policyAllowanceFixtures: ["a.json"],
    oracleMode: "required-complete",
  });
  assert.equal(m.expectedFixtureCount, 4);
  assert.equal(m.executedCount, 3);
  assert.equal(m.exactMatches, 1);
  assert.equal(m.shapeOnly, 1);
  assert.equal(m.failures, 1);
  assert.equal(m.skips, 1);
  assert.equal(m.oracleMode, "required-complete");
  assert.deepEqual(m.missingFixtures, ["d.json"]);
  assert.deepEqual(m.failedFixtures, ["c.json"]);
  assert.deepEqual(m.shapeOnlyFixtures, ["b.json"]);
});

test("conformance/run.ts emits manifest JSON and fails closed under --require-complete-corpus when oracle is partial", async () => {
  const expected = expectedNonCartFixtureFiles();
  const sampleFile = expected.find((f) => f.startsWith("getPage--")) ?? expected[0]!;

  const partialOracle = join(tmp, "partial-oracle");
  const fixturesDir = join(partialOracle, "conformance", "fixtures");
  mkdirSync(fixturesDir, { recursive: true });
  writeFileSync(
    join(fixturesDir, sampleFile),
    JSON.stringify({
      op: "getPage",
      path: "/api/2026-10/graphql.json",
      query: "query getPage { page { id } }",
      variables: {},
      response: { data: { page: { id: "gid://shopify/Page/1" } } },
    }),
  );

  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: { page: { id: "gid://shopify/Page/1" } } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const manifestPath = join(tmp, "partial-manifest.json");
    const reportPath = join(tmp, "partial-report.json");
    const okPartial = await runChild(
      ["conformance/run.ts", "--require-oracle", "--report", reportPath, "--manifest", manifestPath],
      { PATH: process.env.PATH ?? "", ARCHWAY_ORACLE_DIR: partialOracle, CONFORMANCE_URL: baseUrl },
    );
    assert.equal(okPartial.status, 0, okPartial.stderr + okPartial.stdout);
    const partialManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ConformanceManifest;
    assert.equal(partialManifest.expectedFixtureCount, 96);
    assert.equal(partialManifest.executedCount, 1);
    assert.equal(partialManifest.exactMatches, 1);
    assert.equal(partialManifest.shapeOnly, 0);
    assert.equal(partialManifest.failures, 0);
    assert.equal(partialManifest.skips, 95);
    assert.equal(partialManifest.oracleMode, "required");

    const strictManifestPath = join(tmp, "strict-manifest.json");
    const strictReportPath = join(tmp, "strict-report.json");
    const failIncomplete = await runChild(
      ["conformance/run.ts", "--require-complete-corpus", "--report", strictReportPath, "--manifest", strictManifestPath],
      { PATH: process.env.PATH ?? "", ARCHWAY_ORACLE_DIR: partialOracle, CONFORMANCE_URL: baseUrl },
    );
    assert.equal(failIncomplete.status, 1, "incomplete corpus must exit 1 under --require-complete-corpus");
    assert.match(failIncomplete.stderr, /incomplete Storefront oracle corpus: executed 1\/96, missing 95/);
    const strictManifest = JSON.parse(readFileSync(strictManifestPath, "utf8")) as ConformanceManifest;
    assert.equal(strictManifest.oracleMode, "required-complete");
    assert.equal(strictManifest.skips, 95);
    const strictReport = JSON.parse(readFileSync(strictReportPath, "utf8")) as { status: string; reason: string };
    assert.equal(strictReport.status, "FAIL");
    assert.match(strictReport.reason, /incomplete Storefront oracle corpus/);

    const envComplete = await runChild(
      ["conformance/run.ts", "--manifest", strictManifestPath],
      {
        PATH: process.env.PATH ?? "",
        ARCHWAY_ORACLE_DIR: partialOracle,
        CONFORMANCE_URL: baseUrl,
        CONFORMANCE_REQUIRE_COMPLETE: "1",
      },
    );
    assert.equal(envComplete.status, 1, "CONFORMANCE_REQUIRE_COMPLETE=1 must fail on partial corpus");
  } finally {
    await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  }
});
