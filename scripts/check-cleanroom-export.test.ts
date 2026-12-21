import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkCleanroomExport, exportSquashedRepo, findForbiddenPaths, listObjectPaths, resolveCommit } from "./check-cleanroom-export.ts";

const RECORDED = "conformance/events/fixtures/001-cart.json";

describe("clean-room export", () => {
  let dir: string;
  let source: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: source, encoding: "utf8" }).trim();
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(source, path)), { recursive: true });
    writeFileSync(join(source, path), text);
  };
  const commit = (message: string) => {
    git("add", "--all", "--force");
    git("-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", message);
  };

  before(() => {
    dir = mkdtempSync(join(tmpdir(), "cleanroom-test-"));
    source = join(dir, "source");
    mkdirSync(source);
    git("init", "--quiet", "--template=");
    write(".gitignore", "ignored.txt\n");
    write("ignored.txt", "tracked although ignored\n");
    write("README.md", "first\n");
    write(RECORDED, "{}\n");
    commit("with a recorded fixture");
    git("rm", "--quiet", RECORDED);
    write("README.md", "second\n");
    commit("without it");
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test("exports the committed tree as one commit, without earlier history or uncommitted changes", () => {
    write("README.md", "uncommitted\n");
    const out = join(dir, "head");
    exportSquashedRepo(source, resolveCommit(source, "HEAD"), out);
    assert.equal(execFileSync("git", ["rev-list", "--all", "--count"], { cwd: out, encoding: "utf8" }).trim(), "1");
    assert.equal(readFileSync(join(out, "README.md"), "utf8"), "second\n");
    const paths = listObjectPaths(out);
    assert.deepEqual(paths, [".gitignore", "README.md", "ignored.txt"]);
    assert.deepEqual(findForbiddenPaths(paths), []);
    assert.equal(existsSync(`${out}.tar`), false);
  });

  test("finds a forbidden file when the exported commit has one", () => {
    const out = join(dir, "previous");
    exportSquashedRepo(source, resolveCommit(source, "HEAD~1"), out);
    assert.deepEqual(findForbiddenPaths(listObjectPaths(out)), [RECORDED]);
  });

  test("refuses a ref that is not a commit", () => {
    assert.throws(() => resolveCommit(source, "no-such-ref"));
    assert.throws(() => resolveCommit(source, "--all"));
  });
});

test("forbids introspection JSON, archived tools and recorded fixtures, and allows the generated and hand-written ones", () => {
  const forbidden = [
    "src/storefront.schema.json",
    "src/events/shopify/samples.json",
    "scripts/shopify-events/capture.mjs",
    "conformance/fixtures/Cart--f51045deb3.json",
    "conformance/fixtures/Product--0123456789.json",
    "conformance/events/fixtures/112-cart-gift-card--shipping-partial.json",
    "conformance/events/seed-images.json",
  ];
  const allowed = [
    "src/storefront.schema.graphql",
    "scripts/shopify-events/seed-engine.ts",
    "conformance/fixtures",
    "conformance/fixtures/Cart--2ae19a5263.json",
    "conformance/events/subscriber-fixtures/orders-create.json",
    "conformance/ucp/fixtures/01-search.json",
  ];
  assert.deepEqual(findForbiddenPaths([...forbidden, ...allowed]), forbidden);
});

describe("a repository that starts as a squashed export", () => {
  const ROOT = fileURLToPath(new URL("../", import.meta.url));
  const SCRIPT = "scripts/conformance-provenance.ts";
  const PROVENANCE = "conformance/PROVENANCE.md";
  let dir: string;
  let repo: string;
  let squashed: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const commit = (...args: string[]) => {
    git("add", "--all", "--force");
    git("-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "change", ...args);
  };
  const read = (path: string) => readFileSync(join(repo, path), "utf8");
  const write = (path: string, text: string) => writeFileSync(join(repo, path), text);
  const regenerate = () => execFileSync(process.execPath, [SCRIPT], { cwd: repo, stdio: "ignore" });
  const provenance = () => checkCleanroomExport(repo, "HEAD", false).checks.provenance!;
  const STALE = /PROVENANCE\.md is stale/;
  /** The script alone, without the other release checks, which are slower. */
  const assertStale = () => {
    const run = spawnSync(process.execPath, [SCRIPT, "--check"], { cwd: repo, encoding: "utf8" });
    assert.equal(run.status, 1);
    assert.match(run.stderr, STALE);
  };
  /** Each test starts from the one squashed commit. */
  const reset = () => { git("reset", "--quiet", "--hard", squashed); };

  before(() => {
    dir = mkdtempSync(join(tmpdir(), "cleanroom-squashed-"));
    repo = join(dir, "repo");
    exportSquashedRepo(ROOT, resolveCommit(ROOT, "HEAD"), repo);
    // The working tree's script, so an uncommitted change to it is what runs here.
    copyFileSync(join(ROOT, SCRIPT), join(repo, SCRIPT));
    commit("--amend", "--allow-empty");
    squashed = git("rev-parse", "HEAD");
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test("passes every check with the pre-squash commits its PROVENANCE.md records", () => {
    assert.equal(git("rev-list", "--count", "HEAD"), "1");
    const sha = /^\| `cases\.json` \| G3 \| ([0-9a-f]{7,40}) /m.exec(read(PROVENANCE))?.[1];
    assert.ok(sha);
    assert.throws(() => execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: repo, stdio: "ignore" }), "the recorded commit is absent");
    const summary = checkCleanroomExport(repo, "HEAD", false);
    assert.equal(summary.ok, true, JSON.stringify(summary.checks, null, 2));
    assert.equal(summary.checks.provenance!.status, "passed");
  });

  test("regenerating writes the same PROVENANCE.md", () => {
    reset();
    const before = read(PROVENANCE);
    regenerate();
    assert.equal(read(PROVENANCE), before);
  });

  test("fails when a second commit adds a file without a row, and passes once the row is written", () => {
    reset();
    write("conformance/added-later.md", "Added after the squash.\n");
    commit();
    const result = provenance();
    assert.equal(result.status, "failed");
    assert.match(result.details.join("\n"), STALE);
    const added = git("log", "-1", "--format=%h");
    regenerate();
    commit();
    assert.match(read(PROVENANCE), new RegExp(`\\| \`added-later\\.md\` \\| G2 \\| ${added} `));
    assert.deepEqual(provenance(), { status: "passed", details: [] });
    // A commit after the root gets no exception, even for a commit this repository lacks.
    write(PROVENANCE, read(PROVENANCE).replace(`| G2 | ${added} `, "| G2 | 0123456789 "));
    commit();
    assertStale();
  });

  test("fails when a second commit removes a file and leaves its row", () => {
    reset();
    git("rm", "--quiet", "conformance/acp/README.md");
    commit();
    assertStale();
  });

  test("fails when a second commit modifies a generated fixture", () => {
    reset();
    const path = "conformance/fixtures/Cart--2ae19a5263.json";
    write(path, `${read(path)}\n`);
    commit();
    const result = provenance();
    assert.equal(result.status, "failed");
    assert.match(result.details.join("\n"), /the generator does not reproduce it/);
  });

  test("fails when a second commit changes a file's markers without updating its row", () => {
    reset();
    write("conformance/acp/README.md", `${read("conformance/acp/README.md")}\nmock.shop\n`);
    commit();
    assertStale();
  });

  test("fails when a second commit rewrites the commit a root file's row records", () => {
    reset();
    write(PROVENANCE, read(PROVENANCE).replace(/^(\| `cases\.json` \| G3 \| )[0-9a-f]+ /m, (_, row: string) => `${row}0123456789 `));
    commit();
    assertStale();
  });

  test("a root commit without a PROVENANCE.md gets no exception", () => {
    reset();
    const recorded = read(PROVENANCE);
    rmSync(join(repo, PROVENANCE));
    commit("--amend");
    write(PROVENANCE, recorded);
    commit();
    assertStale();
  });
});
