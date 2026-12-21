// The release gate for public exports. It squashes one commit into a disposable single-commit repository and checks what a reader of that
// repository could see. It reads commits only: uncommitted changes are not checked. Offline.
// Usage: node scripts/check-cleanroom-export.ts [--ref <commit>] [--require-gitleaks]
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { checkOssHygiene, findSdlProse, isArchivedOraclePath, loadAllowLists, readTrackedFiles, ZERO_PROSE_SDL_PATHS } from "./oss-hygiene.ts";

type Check = { status: "passed" | "failed" | "skipped"; details: string[] };

// The gift card fixtures that conformance/cart/build-gift-card-fixtures.py writes (group G8 in conformance/PROVENANCE.md). Every other file in
// conformance/fixtures/ is a recording or is derived from one (G9 to G11).
const GENERATED_STOREFRONT_FIXTURES = new Set([
  "Cart--2ae19a5263",
  "CartCreate--3dc36b2026",
  "CartCreate--8b42c9b010",
  "CartGiftCardCodesAdd--ef27580117",
  "CartGiftCardCodesRemove--cb66ed5cba",
  "CartGiftCardCodesUpdate--0ba493d352",
  "CartGiftCardCodesUpdate--2fc4725078",
].map((name) => `conformance/fixtures/${name}.json`));

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function resolveCommit(repoDir: string, ref: string): string {
  return git(repoDir, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`);
}

/** Writes the tree of `commit` to `exportDir` as a new repository with one commit. */
export function exportSquashedRepo(repoDir: string, commit: string, exportDir: string): void {
  mkdirSync(exportDir);
  const archive = `${exportDir}.tar`;
  git(repoDir, "archive", "--format=tar", "-o", archive, commit);
  execFileSync("tar", ["-xf", archive, "-C", exportDir]);
  rmSync(archive);
  git(exportDir, "init", "--quiet", "--template=");
  // --force keeps files that are tracked in the source although .gitignore names them.
  git(exportDir, "-c", "core.autocrlf=false", "add", "--all", "--force");
  git(exportDir, "-c", "user.name=cleanroom", "-c", "user.email=cleanroom@example.com", "-c", "commit.gpgsign=false",
    "commit", "--quiet", "-m", "Clean-room export");
}

/** Every path reachable from any ref, plus the tracked paths: rev-list names a blob once even when two paths share it. */
export function listObjectPaths(repoDir: string): string[] {
  const objects = git(repoDir, "-c", "core.quotePath=false", "rev-list", "--objects", "--all").split("\n");
  const reachable = objects.map((line) => line.slice(line.indexOf(" ") + 1 || line.length));
  const tracked = git(repoDir, "ls-files", "-z").split("\0");
  return [...new Set([...reachable, ...tracked])].filter((path) => path.length > 0).sort();
}

/** The paths that may only exist in the private oracle: introspection JSON, archived capture tools and recorded fixtures (G9 to G14). */
export function findForbiddenPaths(paths: readonly string[]): string[] {
  return paths.filter((path) =>
    path.endsWith(".schema.json")
    || isArchivedOraclePath(path)
    || path.startsWith("conformance/events/fixtures/")
    || path === "conformance/events/seed-images.json"
    || (path.startsWith("conformance/fixtures/") && !GENERATED_STOREFRONT_FIXTURES.has(path)));
}

function check(run: () => string[]): Check {
  try {
    const details = run();
    return { status: details.length === 0 ? "passed" : "failed", details };
  } catch (error) {
    return { status: "failed", details: [(error as Error).message] };
  }
}

// PROVENANCE.md records the commit that added each file, so this check needs the source history (or, when the source is itself a
// squashed export, the PROVENANCE.md in its root commit). A clone that borrows the source's objects runs
// the script as it is at `commit`, whatever the working tree holds.
function checkProvenance(repoDir: string, commit: string, cloneDir: string): string[] {
  git(repoDir, "clone", "--quiet", "--shared", "--no-checkout", "--template=", repoDir, cloneDir);
  git(cloneDir, "checkout", "--quiet", "--detach", commit);
  const run = spawnSync(process.execPath, ["scripts/conformance-provenance.ts", "--check"], { cwd: cloneDir, encoding: "utf8" });
  if (run.error) throw run.error;
  return run.status === 0 ? [] : [run.stderr.trim() || `exit status ${run.status}`];
}

function checkSecrets(exportDir: string, required: boolean): Check {
  // gitleaks reports on stdout and stderr. Both go to stderr here, so stdout holds only the JSON summary.
  // The explicit --config outranks a GITLEAKS_CONFIG in the caller's environment.
  const args = ["git", "--config", join(exportDir, ".gitleaks.toml"), "--no-banner", "--redact", exportDir];
  const run = spawnSync("gitleaks", args, { stdio: ["ignore", 2, 2] });
  if (run.error) {
    const missing = (run.error as NodeJS.ErrnoException).code === "ENOENT";
    return { status: missing && !required ? "skipped" : "failed", details: [missing ? "gitleaks is not on PATH" : run.error.message] };
  }
  return run.status === 0 ? { status: "passed", details: [] } : { status: "failed", details: [`gitleaks exit status ${run.status}`] };
}

export function checkCleanroomExport(repoDir: string, ref: string, requireGitleaks: boolean) {
  const commit = resolveCommit(repoDir, ref);
  const workDir = mkdtempSync(join(tmpdir(), "cleanroom-export-"));
  try {
    const exportDir = join(workDir, "export");
    exportSquashedRepo(repoDir, commit, exportDir);
    const checks: Record<string, Check> = {
      ossHygiene: check(() =>
        checkOssHygiene(readTrackedFiles(exportDir), loadAllowLists(join(exportDir, "scripts/oss-hygiene")), { skipSelf: true })
          .map((v) => `[${v.rule}] ${v.path}: ${v.detail}`)),
      sdlProse: check(() =>
        [...ZERO_PROSE_SDL_PATHS].flatMap((path) => findSdlProse(readFileSync(join(exportDir, path), "utf8")).map((hit) => `${path}: ${hit}`))),
      forbiddenPaths: check(() => findForbiddenPaths(listObjectPaths(exportDir))),
      provenance: check(() => checkProvenance(repoDir, commit, join(workDir, "provenance"))),
      gitleaks: checkSecrets(exportDir, requireGitleaks),
    };
    return { ok: Object.values(checks).every((c) => c.status !== "failed"), ref, commit, checks };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options: { ref: { type: "string", default: "HEAD" }, "require-gitleaks": { type: "boolean", default: false } },
  });
  const summary = checkCleanroomExport(fileURLToPath(new URL("../", import.meta.url)), values.ref, values["require-gitleaks"]);
  console.log(JSON.stringify(summary, null, 2));
  process.exitCode = summary.ok ? 0 : 1;
}
