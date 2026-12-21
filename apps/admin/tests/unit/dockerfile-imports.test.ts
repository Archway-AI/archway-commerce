import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const ADMIN_ROOT = join(REPO_ROOT, "apps/admin");

function toPosix(path: string): string {
  return path.replace(/\\/g, "/");
}

function walkSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walkSourceFiles(full));
    } else if ((entry.endsWith(".ts") || entry.endsWith(".tsx")) && !entry.endsWith(".test.ts") && !entry.endsWith(".test.tsx")) {
      out.push(full);
    }
  }
  return out;
}

function resolveImport(fromFile: string, specifier: string): string {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`Could not resolve import ${specifier} from ${toPosix(relative(REPO_ROOT, fromFile))}`);
}

function relativeImports(filePath: string): string[] {
  const info = ts.preProcessFile(readFileSync(filePath, "utf8"), true, true);
  return info.importedFiles
    .map((entry) => entry.fileName)
    .filter((spec) => spec.startsWith("./") || spec.startsWith("../"))
    .map((spec) => resolveImport(filePath, spec));
}

function parseDockerfileCopies(content: string): Map<string, string[]> {
  const stages = new Map<string, string[]>();
  let stage = "";
  for (const rawLine of content.replace(/\\\r?\n/g, " ").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const fromMatch = /^FROM\s+\S+(?:\s+AS\s+(\S+))?/i.exec(line);
    if (fromMatch) {
      stage = fromMatch[1] ?? "final";
      if (!stages.has(stage)) stages.set(stage, []);
      continue;
    }
    if (!/^COPY\s+/i.test(line)) continue;
    const tokens = line.slice(4).trim().split(/\s+/);
    if (tokens.some((token) => token.startsWith("--from="))) continue;
    const args = tokens.filter((token) => !token.startsWith("--"));
    if (args.length < 2) continue;
    const list = stages.get(stage) ?? [];
    for (const src of args.slice(0, -1)) {
      list.push(src.replace(/^\.\//, ""));
    }
    stages.set(stage, list);
  }
  return stages;
}

function isCopied(entries: readonly string[], relPath: string): boolean {
  return entries.some((entry) => entry === relPath || (entry.endsWith("/") && relPath.startsWith(entry)));
}

function parseDockerWorkflowPaths(content: string): string[] {
  const lines = content.split(/\r?\n/);
  const start = lines.findIndex((line) => /^\s*paths:\s*&docker-inputs\s*$/.test(line));
  if (start === -1) return [];
  const patterns: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const match = /^\s*-\s+(\S+)\s*$/.exec(line);
    if (!match) break;
    if (match[1]) patterns.push(match[1]);
  }
  return patterns;
}

function isWatched(patterns: readonly string[], relPath: string): boolean {
  return patterns.some((pattern) => {
    if (pattern === relPath) return true;
    if (pattern.endsWith("/**")) return relPath.startsWith(pattern.slice(0, -2));
    return false;
  });
}

describe("apps/admin/Dockerfile inputs", () => {
  const stages = parseDockerfileCopies(readFileSync(join(ADMIN_ROOT, "Dockerfile"), "utf8"));
  const workflowPaths = parseDockerWorkflowPaths(readFileSync(join(REPO_ROOT, ".github/workflows/docker.yml"), "utf8"));

  it("copies every file imported from outside apps/admin into the build stage and docker workflow", () => {
    const roots = [...walkSourceFiles(join(ADMIN_ROOT, "src")), join(ADMIN_ROOT, "next.config.ts"), join(ADMIN_ROOT, "postcss.config.mjs")];
    const outside = new Set<string>();
    const queue: string[] = [];

    for (const file of roots) {
      for (const target of relativeImports(file)) {
        const rel = toPosix(relative(REPO_ROOT, target));
        if (!rel.startsWith("apps/admin/") && !outside.has(rel)) {
          outside.add(rel);
          queue.push(target);
        }
      }
    }
    while (queue.length > 0) {
      const current = queue.pop();
      if (!current) continue;
      for (const target of relativeImports(current)) {
        const rel = toPosix(relative(REPO_ROOT, target));
        if (!rel.startsWith("apps/admin/") && !outside.has(rel)) {
          outside.add(rel);
          queue.push(target);
        }
      }
    }

    const buildCopies = stages.get("build") ?? [];
    const sortedOutside = [...outside].sort();
    expect(sortedOutside.length).toBeGreaterThan(0);
    for (const rel of sortedOutside) {
      expect(isCopied(buildCopies, rel), `${rel} must be copied into apps/admin/Dockerfile build stage`).toBe(true);
      expect(isWatched(workflowPaths, rel), `${rel} must be listed in .github/workflows/docker.yml paths`).toBe(true);
    }
  });

  it("copies every local file imported by next.config.ts into the runtime stage and docker workflow", () => {
    const visited = new Set<string>();
    const queue = relativeImports(join(ADMIN_ROOT, "next.config.ts"));
    while (queue.length > 0) {
      const target = queue.pop();
      if (!target) continue;
      const rel = toPosix(relative(REPO_ROOT, target));
      if (visited.has(rel)) continue;
      visited.add(rel);
      queue.push(...relativeImports(target));
    }

    const runtimeCopies = stages.get("final") ?? [];
    const sortedRuntime = [...visited].sort();
    expect(sortedRuntime.length).toBeGreaterThan(0);
    for (const rel of sortedRuntime) {
      expect(isCopied(runtimeCopies, rel), `${rel} must be copied into apps/admin/Dockerfile runtime stage`).toBe(true);
      expect(isWatched(workflowPaths, rel), `${rel} must be listed in .github/workflows/docker.yml paths`).toBe(true);
    }
  });
});
