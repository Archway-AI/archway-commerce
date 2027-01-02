import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export type PgToolName = "pg_dump" | "pg_restore";

export type PgToolProbeResult = {
  ok: boolean;
  stdout?: string;
};

export type PgToolProbe = (cmd: string, args: string[]) => PgToolProbeResult;

export type ResolvedPgTool = {
  bin: string;
  versionMajor: number;
  supportsRestrictKey: boolean;
};

export type ResolvePgToolOptions = {
  minMajor?: number;
  probe?: PgToolProbe;
  candidateDirs?: readonly string[];
};

export const REQUIRED_PG_MAJOR = 18;

export const STANDARD_PG18_BIN_DIRS: readonly string[] = [
  "/opt/homebrew/opt/postgresql@18/bin",
  "/usr/local/opt/postgresql@18/bin",
  "/usr/lib/postgresql/18/bin",
  "/usr/pgsql-18/bin",
];

export const defaultPgToolProbe: PgToolProbe = (cmd, args) => {
  if (cmd.startsWith("/") && !existsSync(cmd)) return { ok: false };
  const res = spawnSync(cmd, args, { encoding: "utf8" });
  return { ok: !res.error && res.status === 0, stdout: res.stdout };
};

export function parsePgMajorVersion(output: string | undefined): number {
  if (!output) return 0;
  const clientMatch = /\(PostgreSQL\)\s+(\d+)\b/i.exec(output);
  if (clientMatch) return Number.parseInt(clientMatch[1]!, 10);
  const versionMatch = /\b(\d+)(?:\.\d+|(?:alpha|beta|rc)\d+|devel)\b/i.exec(output);
  return versionMatch ? Number.parseInt(versionMatch[1]!, 10) : 0;
}

export function resolvePgTool(
  tool: PgToolName,
  options: ResolvePgToolOptions = {},
): ResolvedPgTool | null {
  const minMajor = options.minMajor ?? REQUIRED_PG_MAJOR;
  const probe = options.probe ?? defaultPgToolProbe;
  const dirs = options.candidateDirs ?? STANDARD_PG18_BIN_DIRS;

  let firstDirFallback: ResolvedPgTool | null = null;
  let pathFallback: ResolvedPgTool | null = null;

  const candidates = [...dirs.map((dir) => join(dir, tool)), tool];
  for (const candidate of candidates) {
    const res = probe(candidate, ["--version"]);
    if (!res.ok) continue;
    const versionMajor = parsePgMajorVersion(res.stdout);
    const resolved: ResolvedPgTool = {
      bin: candidate,
      versionMajor,
      supportsRestrictKey: versionMajor >= REQUIRED_PG_MAJOR,
    };
    if (versionMajor >= minMajor) return resolved;
    if (candidate === tool) pathFallback = resolved;
    else if (!firstDirFallback) firstDirFallback = resolved;
  }

  return pathFallback ?? firstDirFallback;
}

export function formatPgToolError(
  tool: PgToolName,
  resolved: ResolvedPgTool | null,
  minMajor = REQUIRED_PG_MAJOR,
): string {
  const installHint = `Install postgresql@${minMajor} (for example, brew install postgresql@${minMajor} or apt-get install postgresql-client-${minMajor}) or set PG_CONTAINER to a postgres:${minMajor} Docker container.`;
  if (!resolved) {
    return `PostgreSQL ${minMajor}+ ${tool} is required, but ${tool} was not found in standard PG18 directories (${STANDARD_PG18_BIN_DIRS.join(", ")}) or PATH. ${installHint}`;
  }
  const foundVersion = resolved.versionMajor > 0 ? String(resolved.versionMajor) : "unknown";
  return `PostgreSQL ${minMajor}+ ${tool} is required, but ${resolved.bin} reported major version ${foundVersion} (does not support PostgreSQL ${minMajor} flags such as --restrict-key). ${installHint}`;
}

export function requirePgTool(
  tool: PgToolName,
  options: ResolvePgToolOptions = {},
): ResolvedPgTool {
  const minMajor = options.minMajor ?? REQUIRED_PG_MAJOR;
  const resolved = resolvePgTool(tool, { ...options, minMajor });
  if (!resolved || resolved.versionMajor < minMajor) {
    throw new Error(formatPgToolError(tool, resolved, minMajor));
  }
  return resolved;
}
