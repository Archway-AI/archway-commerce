// Where oracle fixtures may be written. A raw or anonymized Shopify export must never land in a git work tree, so every oracle command that
// writes asks outsideGit() first and exits 2 when it refuses. The message names the path, never what would have been written.
//   refused: the repository directory itself or anything under it (compared by real path, so a symlink into it is caught);
//            any path with a `.git` entry (file or directory) in itself or a parent, a path inside a `.git` directory, or inside a bare repository
//            (HEAD, objects and refs side by side), found by walking the parents without calling git;
//            any path whose nearest existing parent `git rev-parse` calls a work tree or a git directory;
//            any path for which git gives any other answer than "not a git repository" (git missing, unsafe ownership, ...): it fails closed;
//            a symlink (at the path or at a parent) whose target is in one of those places.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = fileURLToPath(new URL("../../../", import.meta.url));

/** The default home of fixtures: ~/Projects/artifacts/archway-commerce/private-oracle/ when ~/Projects exists, else ~/private-oracle/. */
export function defaultFixtureRoot(home = homedir()): string {
  return existsSync(join(home, "Projects")) ? join(home, "Projects/artifacts/archway-commerce/private-oracle") : join(home, "private-oracle");
}

/**
 * A directory for temporary fixtures that the guard accepts: os.tmpdir() unless it sits under a .git entry or a repository (some hosts have a
 * stray /tmp/.git), else ~/.cache/archway-oracle-tmp. Tests make their scratch directories here.
 */
export function scratchBase(): string {
  for (const dir of [tmpdir(), join(homedir(), ".cache", "archway-oracle-tmp")]) {
    if (outsideGit(join(dir, "probe")).ok) { mkdirSync(dir, { recursive: true }); return dir; }
  }
  throw new Error("no temporary directory outside every git repository");
}

export type PathCheck = { ok: true; path: string } | { ok: false; reason: string };

const under = (child: string, parent: string) => { const r = relative(parent, child); return r === "" || (!r.startsWith("..") && !r.startsWith(sep) && r !== ".."); };

/** The real path of `path`, following symlinks of the path and of its parents; for a path that does not exist yet, its nearest existing parent's real path joined with the rest. */
function realOf(path: string): { real: string; existing: string } {
  let existing = path;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    // A dangling symlink does not "exist", but lstat sees it: refuse to guess where it points.
    try { if (lstatSync(existing).isSymbolicLink()) throw new Error(`${existing} is a symlink to a path that does not exist`); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    rest.unshift(existing.slice(dirname(existing).length + 1));
    const up = dirname(existing);
    if (up === existing) break;
    existing = up;
  }
  const real = realpathSync(existing);
  return { real: join(real, ...rest), existing: real };
}

/** The first `.git` entry, `.git` directory or bare repository at `dir` or above it, without calling git. */
function gitMarker(dir: string): string | undefined {
  for (let d = dir; ; d = dirname(d)) {
    if (basename(d) === ".git") return d;
    if (existsSync(join(d, ".git"))) return join(d, ".git");
    if (existsSync(join(d, "HEAD")) && existsSync(join(d, "objects")) && existsSync(join(d, "refs"))) return d;
    if (dirname(d) === d) return undefined;
  }
}

/** git's own answer for `dir`: inside a work tree or git directory, outside every repository, or an error (which refuses). */
function gitSays(dir: string): "inside" | "outside" | { error: string } {
  // Without the variables that make git answer for another repository, or stop looking before it reaches the one around `dir`.
  const { GIT_DIR: _d, GIT_WORK_TREE: _w, GIT_CEILING_DIRECTORIES: _c, GIT_DISCOVERY_ACROSS_FILESYSTEM: _f, GIT_COMMON_DIR: _m, ...env } = process.env;
  const r = spawnSync("git", ["-C", dir, "rev-parse", "--is-inside-work-tree", "--is-inside-git-dir"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env });
  if (r.error) return { error: (r.error as NodeJS.ErrnoException).code ?? "git did not run" };
  if (r.status === 0) return r.stdout.split("\n").includes("true") ? "inside" : "outside";
  if (/not a git repository/i.test(r.stderr)) return "outside";
  return { error: `git exited ${r.status}` };
}

/** Whether `path` may hold fixtures: not the repository, not under it, not in any git work tree, and no symlink into one. */
/** Whether the disk ignores case (macOS and Windows by default): the repository path in upper case names the same directory. */
const ignoresCase = (repo: string) => { const up = repo.toUpperCase(); return up !== repo && existsSync(up); };

export function outsideGit(path: string, repo = REPO, opts: { caseInsensitive?: boolean } = {}): PathCheck {
  const wanted = resolve(path);
  let real: string, existing: string;
  try { ({ real, existing } = realOf(wanted)); } catch (error) { return { ok: false, reason: `refusing to write to ${wanted}: ${(error as Error).message}` }; }
  const repoReal = realpathSync(repo);
  // On a disk that ignores case, /Users/me/Commerce is /Users/me/commerce: compare in lower case (a git-archive copy has no .git to find).
  const fold = (opts.caseInsensitive ?? ignoresCase(repoReal)) ? (x: string) => x.toLowerCase() : (x: string) => x;
  if (under(fold(wanted), fold(resolve(repo))) || under(fold(real), fold(repoReal))) return { ok: false, reason: `refusing to write to ${wanted}: it is the repository directory or under it (${repoReal})` };
  const marker = gitMarker(real) ?? gitMarker(existing);
  if (marker) return { ok: false, reason: `refusing to write to ${wanted}: it is inside a git work tree or repository (${marker})` };
  const git = gitSays(existing);
  if (git === "inside") return { ok: false, reason: `refusing to write to ${wanted}: ${existing} is inside a git work tree` };
  if (git !== "outside") return { ok: false, reason: `refusing to write to ${wanted}: git could not say whether ${existing} is in a repository (${git.error}), so the guard refuses` };
  return { ok: true, path: wanted };
}
