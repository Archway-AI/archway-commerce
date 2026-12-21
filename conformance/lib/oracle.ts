import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Resolves the private companion oracle checkout when ARCHWAY_ORACLE_DIR is explicitly set. */
export function resolveOracleDir(): string | null {
  const raw = process.env.ARCHWAY_ORACLE_DIR?.trim();
  if (!raw) return null;
  const dir = resolve(raw);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`ARCHWAY_ORACLE_DIR must point to an existing directory: ${dir}`);
  }
  return dir;
}

export function oraclePath(relPath: string): string | null {
  const dir = resolveOracleDir();
  if (!dir) return null;
  const full = join(dir, relPath);
  return existsSync(full) ? full : null;
}

export type FixtureEntry = { file: string; fullPath: string };

/** Lists JSON fixtures from oracleRelDir (when ARCHWAY_ORACLE_DIR is set) plus localDir (local wins on duplicates). */
export function listConformanceFixtures(
  localDir: string,
  oracleRelDir: string,
  filter: (name: string) => boolean = () => true,
): FixtureEntry[] {
  const byName = new Map<string, string>();
  const oDir = oraclePath(oracleRelDir);
  if (oDir) {
    for (const file of readdirSync(oDir)) {
      if (file.endsWith(".json") && filter(file)) byName.set(file, join(oDir, file));
    }
  }
  if (existsSync(localDir)) {
    for (const file of readdirSync(localDir)) {
      if (file.endsWith(".json") && filter(file)) byName.set(file, join(localDir, file));
    }
  }
  return [...byName.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([file, fullPath]) => ({ file, fullPath }));
}

export type StorefrontQueryEntry = {
  file: string;
  op: string;
  path: string;
  query: string;
  variables: Record<string, unknown>;
};

const STOREFRONT_QUERIES_PATH = fileURLToPath(new URL("../storefront-queries.json", import.meta.url));
const LOCAL_FIXTURES_DIR = fileURLToPath(new URL("../fixtures", import.meta.url));

/** Loads the MIT-licensed Storefront query corpus (queries + variables only; zero recorded responses). */
export function loadStorefrontQueries(): StorefrontQueryEntry[] {
  const fromCorpus: StorefrontQueryEntry[] = existsSync(STOREFRONT_QUERIES_PATH)
    ? (JSON.parse(readFileSync(STOREFRONT_QUERIES_PATH, "utf8")) as StorefrontQueryEntry[])
    : [];
  const byFile = new Map<string, StorefrontQueryEntry>(fromCorpus.map((q) => [q.file, q]));
  if (existsSync(LOCAL_FIXTURES_DIR)) {
    for (const file of readdirSync(LOCAL_FIXTURES_DIR).filter((f) => f.endsWith(".json")).sort()) {
      if (byFile.has(file)) continue;
      const parsed = JSON.parse(readFileSync(join(LOCAL_FIXTURES_DIR, file), "utf8")) as Partial<StorefrontQueryEntry>;
      if (typeof parsed.op === "string" && typeof parsed.path === "string" && typeof parsed.query === "string") {
        byFile.set(file, {
          file,
          op: parsed.op,
          path: parsed.path,
          query: parsed.query,
          variables: (parsed.variables && typeof parsed.variables === "object" ? parsed.variables : {}) as Record<string, unknown>,
        });
      }
    }
  }
  return [...byFile.values()].sort((a, b) => a.file.localeCompare(b.file));
}

export function storefrontQueryByFile(file: string): StorefrontQueryEntry {
  const hit = loadStorefrontQueries().find((q) => q.file === file);
  if (!hit) throw new Error(`Missing Storefront query entry ${file} in conformance/storefront-queries.json`);
  return hit;
}

export function storefrontQueryByOp(
  op: string,
  match: (variables: Record<string, any>) => boolean = () => true,
): StorefrontQueryEntry {
  const hit = loadStorefrontQueries().find((q) => q.op === op && match(q.variables));
  if (!hit) throw new Error(`Missing Storefront query entry for op ${op}`);
  return hit;
}
