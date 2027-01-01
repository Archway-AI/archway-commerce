// pnpm verify fast: needs no database
// Where fixtures may be written: never in a git work tree, never in or under the repository, never through a symlink into one.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { defaultFixtureRoot, outsideGit, REPO, scratchBase } from "./paths.ts";

const scratch = mkdtempSync(join(scratchBase(), "oracle-paths-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const CLI = fileURLToPath(new URL("../cli.ts", import.meta.url));

test("a normal temporary directory, existing or not yet, is accepted", () => {
  assert.equal(outsideGit(scratch).ok, true);
  assert.equal(outsideGit(join(scratch, "not", "yet", "there")).ok, true);
});

test("a temporary directory that is a git repository is refused, and so is anything under it", () => {
  const repo = join(scratch, "a-git-repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", repo]);
  for (const path of [repo, join(repo, "out"), join(repo, "deep", "er")]) {
    const r = outsideGit(path);
    assert.equal(r.ok, false, path);
    assert.match(!r.ok ? r.reason : "", /inside a git work tree/);
    assert.ok(!r.ok && r.reason.includes(path), "the message names the path");
  }
});

test("the repository directory itself and a path under it are refused, even where .gitignore would hide them", () => {
  for (const path of [REPO, join(REPO, "fixtures", "private-oracle"), join(REPO, "node_modules", "x")]) {
    const r = outsideGit(path);
    assert.equal(r.ok, false, path);
    assert.match(!r.ok ? r.reason : "", /repository directory or under it/);
  }
});

test("a symlink into the repository, or to a path under a symlinked parent, is refused", () => {
  const link = join(scratch, "link-to-repo");
  symlinkSync(REPO, link);
  assert.equal(outsideGit(link).ok, false);
  assert.equal(outsideGit(join(link, "new-dir")).ok, false);
  const dangling = join(scratch, "dangling");
  symlinkSync(join(scratch, "nowhere"), dangling);
  assert.equal(outsideGit(join(dangling, "x")).ok, false, "a dangling symlink is not followed blindly");
});

test("pnpm verify anonymize exits 2 for an output in a git repository, names the path, and writes nothing", () => {
  const raw = join(scratch, "raw");
  mkdirSync(raw);
  writeFileSync(join(raw, "bulk.jsonl"), `${JSON.stringify({ id: "gid://shopify/Customer/1", email: "secret.person@example.com", firstName: "Secretia" })}\n`);
  const repo = join(scratch, "another-repo");
  execFileSync("git", ["init", "-q", repo]);
  const out = join(repo, "anon");
  const r = spawnSync(process.execPath, [CLI, "anonymize", "--in", raw, "--out", out], { encoding: "utf8" });
  assert.equal(r.status, 2, r.stderr);
  assert.ok(r.stderr.includes(out));
  assert.doesNotMatch(r.stderr + r.stdout, /secret\.person|Secretia/);
  assert.deepEqual(readdirSync(repo).filter((f) => f !== ".git"), []);
  const inside = spawnSync(process.execPath, [CLI, "anonymize", "--in", raw, "--out", join(REPO, "tmp-oracle-out")], { encoding: "utf8" });
  assert.equal(inside.status, 2);
});

// The guard fails closed (PR #91 review P2): a git error other than "not a git repository" refuses, and a .git entry or a bare repository in any
// parent refuses without asking git at all.
const guard = fileURLToPath(new URL("./paths.ts", import.meta.url));
/** outsideGit(path) in a child process with `env` merged into the environment. */
function checkWith(path: string, env: Record<string, string>): { ok: boolean; reason?: string } {
  const code = `import(${JSON.stringify(guard)}).then((m) => console.log(JSON.stringify(m.outsideGit(${JSON.stringify(path)}))))`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", env: { ...process.env, ...env } });
  return JSON.parse(r.stdout.trim().split("\n").at(-1)!);
}

test("inside a real repository the guard refuses even when git itself refuses, is missing, or is told to stop looking", () => {
  const repo = join(scratch, "closed-repo");
  execFileSync("git", ["init", "-q", repo]);
  const target = join(repo, "sub", "out");
  assert.equal(checkWith(target, { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" }).ok, false, "unsafe ownership");
  assert.equal(checkWith(target, { PATH: "/nonexistent" }).ok, false, "git not on PATH");
  assert.equal(checkWith(target, { GIT_CEILING_DIRECTORIES: repo }).ok, false, "GIT_CEILING_DIRECTORIES");
  assert.equal(checkWith(target, { GIT_DIR: join(scratch, "elsewhere") }).ok, false, "GIT_DIR pointing elsewhere");
});

test("a git worktree's .git file, a path inside a .git directory, and a bare repository are refused", () => {
  const tree = join(scratch, "worktree-like");
  mkdirSync(join(tree, "deep"), { recursive: true });
  writeFileSync(join(tree, ".git"), "gitdir: /nowhere/.git/worktrees/x\n");
  assert.equal(outsideGit(join(tree, "deep", "out")).ok, false);
  const repo = join(scratch, "with-dotgit");
  execFileSync("git", ["init", "-q", repo]);
  assert.equal(outsideGit(join(repo, ".git", "objects", "out")).ok, false);
  const bare = join(scratch, "bare.git");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  assert.equal(outsideGit(join(bare, "out")).ok, false);
  assert.equal(outsideGit(join(bare, "refs", "out")).ok, false);
});

test("when git cannot answer, a path outside every repository is refused too (fail closed)", () => {
  const r = checkWith(join(scratch, "plain", "out"), { PATH: "/nonexistent" });
  assert.equal(r.ok, false);
  assert.match(r.reason ?? "", /git could not/);
});

describe("defaultFixtureRoot uses ARCHWAY_ORACLE_DIR or a portable home-directory fallback", () => {
  test("prefers ARCHWAY_ORACLE_DIR and never hardcodes a personal Projects directory", () => {
    const fakeHome = join(scratch, "home-with-projects");
    mkdirSync(join(fakeHome, "Projects"), { recursive: true });
    assert.equal(defaultFixtureRoot(fakeHome, {}), join(fakeHome, "private-oracle"));
    assert.equal(defaultFixtureRoot(fakeHome, { ARCHWAY_ORACLE_DIR: join(scratch, "custom-oracle") }), resolve(scratch, "custom-oracle"));
  });
});

describe("round 4 P3: on a case-insensitive disk (macOS) a case variant of the repository path is the repository", () => {
  test("a path under the repository written in another case is refused when the disk ignores case", () => {
    const variant = join(REPO.replace(/[a-z]/g, (c) => c.toUpperCase()), "fixtures");
    const r = outsideGit(variant, REPO, { caseInsensitive: true });
    assert.equal(r.ok, false);
  });
});
