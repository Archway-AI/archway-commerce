// pnpm verify fast: needs no database
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { parseCli, resolveDefaultBase, tryResolveDefaultBase } from "./cli.ts";
import type { Context } from "./run.ts";
import { migrationOrder } from "./suites/steps.ts";

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      GIT_AUTHOR_NAME: "Verify Test",
      GIT_AUTHOR_EMAIL: "verify@example.test",
      GIT_COMMITTER_NAME: "Verify Test",
      GIT_COMMITTER_EMAIL: "verify@example.test",
    },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeTempRepo(branch = "feature"): string {
  const dir = mkdtempSync(join(tmpdir(), "verify-base-ref-"));
  dirs.push(dir);
  git(dir, ["init", "-b", branch]);
  writeFileSync(join(dir, "README.md"), "v1\n");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-m", "init"]);
  return dir;
}

function addCommit(dir: string, content: string): void {
  writeFileSync(join(dir, "README.md"), `${content}\n`);
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-m", content]);
}

test("resolveDefaultBase picks the latest reachable v[0-9]* tag excluding HEAD and ignores non-version v* tags", () => {
  const repo = makeTempRepo("dev");
  git(repo, ["tag", "v0.1.0-beta.8"]);
  addCommit(repo, "v2");
  git(repo, ["tag", "v0.1.0-beta.9"]);
  git(repo, ["tag", "vnext"]);
  git(repo, ["tag", "verify-baseline"]);
  addCommit(repo, "v3");
  git(repo, ["tag", "v0.1.0-beta.10"]);

  assert.equal(resolveDefaultBase(repo), "v0.1.0-beta.9");

  addCommit(repo, "v4");
  assert.equal(resolveDefaultBase(repo), "v0.1.0-beta.10");
});

test("resolveDefaultBase falls back to origin/main, then main, without origin/m1/v1", () => {
  const remote = mkdtempSync(join(tmpdir(), "verify-base-remote-"));
  dirs.push(remote);
  git(remote, ["init", "--bare"]);

  const repo = makeTempRepo("main");
  assert.equal(resolveDefaultBase(repo), "main");

  git(repo, ["remote", "add", "origin", remote]);
  git(repo, ["push", "-u", "origin", "main"]);
  git(repo, ["checkout", "-b", "feat/no-tags"]);
  addCommit(repo, "work");
  assert.equal(resolveDefaultBase(repo), "origin/main");
});

test("resolveDefaultBase fails with an actionable message when no tag, origin/main, or main exists", () => {
  const repo = makeTempRepo("trunk");
  assert.throws(
    () => resolveDefaultBase(repo),
    /Cannot resolve a default migration comparison base.*Pass --base <ref>.*VERIFY_BASE.*git fetch --tags origin main/,
  );
  const res = tryResolveDefaultBase(repo);
  assert.equal(res.ok, false);

  const cmd = parseCli(["fast"], {}, repo);
  assert.equal(cmd.kind, "run");
  assert.equal(cmd.baseRef, "");

  const ctx: Context = {
    repo,
    out: "/tmp/out",
    runid: "abc12345",
    suite: "fast",
    env: {},
    port: async () => 5000,
    options: { baseRef: cmd.baseRef, chromium: "/usr/bin/chromium" },
    db: () => ({ name: "commerce_t_verify_fast_abc12345", url: "postgres://127.0.0.1/commerce_t_verify_fast_abc12345" }),
  };
  const step = migrationOrder(ctx);
  assert.equal(step.gate, true);
  assert.match(step.fail ?? "", /Pass --base <ref>/);
});

test("explicit --base, --base-ref, and VERIFY_BASE override auto-resolution even in a repo with no default base", () => {
  const repo = makeTempRepo("trunk");
  const fromFlag = parseCli(["fast", "--base", "HEAD"], {}, repo);
  assert.equal(fromFlag.kind === "run" && fromFlag.baseRef, "HEAD");

  const fromLegacyFlag = parseCli(["fast", "--base-ref", "HEAD"], {}, repo);
  assert.equal(fromLegacyFlag.kind === "run" && fromLegacyFlag.baseRef, "HEAD");

  const fromEnv = parseCli(["fast"], { VERIFY_BASE: "HEAD" }, repo);
  assert.equal(fromEnv.kind === "run" && fromEnv.baseRef, "HEAD");
});
