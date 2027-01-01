import { execFileSync } from "node:child_process";
import { createHash, hash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { addSpanTokens, type BlockedTokenHit, type BlockedTokenJob, blockedTokenHit, type CleanCache, forEachSpan, newCleanCache } from "./oss-hygiene-worker.ts";

export type { BlockedTokenHit } from "./oss-hygiene-worker.ts";

// graphql and smol-toml load only when a schema or a Cargo.toml is read, so a run served from the cache does not pay for them.
const require = createRequire(import.meta.url);
let graphql: typeof import("graphql") | undefined;
let toml: typeof import("smol-toml") | undefined;

export type HygieneRule = "tgz" | "missing-license" | "coupling-string" | "local-path" | "schema-description" | "oracle-leak" | "internal-tag";

export type RepoFile = {
  path: string;
  text?: string;
};

export type AllowLists = {
  tgz: Map<string, string>;
  missingLicense: Map<string, string>;
  couplingStrings: Map<string, string>;
  localPaths: Map<string, string>;
};

export type HygieneViolation = {
  rule: HygieneRule;
  path: string;
  detail: string;
};

export type CheckOptions = {
  skipSelf?: boolean;
  /** SHA-256 hex digests of lowercase identifiers that must not appear. Defaults to BLOCKED_PRIVATE_TOKEN_HASHES. */
  blockedTokenHashes?: ReadonlySet<string>;
  /** Blocked-token results already computed for these paths (by scanBlockedTokens), so the check does not scan them again. */
  blockedTokenScan?: ReadonlyMap<string, BlockedTokenHit | null>;
};

const DEFAULT_ALLOW_DIR = fileURLToPath(new URL("./oss-hygiene/", import.meta.url));
const SELF_FILES = new Set(["scripts/oss-hygiene.ts", "scripts/oss-hygiene.test.ts"]);
const FORBIDDEN_SCHEMA_JSON_PATHS = new Map<string, string>([
  ["src/admin-graphql/admin.schema.json", "Shopify Admin introspection JSON belongs in private archway-commerce-oracle; keep only src/admin-graphql/schema.graphql here"],
  ["src/storefront.schema.json", "Storefront introspection JSON belongs in private archway-commerce-oracle; keep only zero-prose src/storefront.schema.graphql here"],
  ["src/customer/customer-account.schema.json", "Customer Account introspection JSON belongs in private archway-commerce-oracle; keep only zero-prose src/customer/customer-account.schema.graphql here"],
]);
export const ZERO_PROSE_SDL_PATHS: ReadonlySet<string> = new Set([
  "src/admin-graphql/schema.graphql",
  "src/storefront.schema.graphql",
  "src/customer/customer-account.schema.graphql",
]);
const ARCHIVED_ORACLE_PATHS = new Set([
  "src/events/shopify/samples.json",
  "scripts/shopify-webhooks/extract-samples.mjs",
  "scripts/data/cloudinary-images.json",
  "scripts/upload-images-cloudinary.ts",
  "scripts/shopify-events/capture.ts",
  "scripts/shopify-events/seed.ts",
  "scripts/shopify-events/export-images.ts",
  "scripts/shopify-events/schema-additions.ts",
  "scripts/shopify-events/schema-diff.ts",
  "scripts/shopify-events/lib/shopify.ts",
]);
// The same capture tools under another extension.
const ARCHIVED_ORACLE_PATTERNS = [
  /^scripts\/shopify-webhooks\/extract-samples\./,
  /^scripts\/shopify-events\/(?:capture|seed|export-images|schema-additions|schema-diff|lib\/shopify)\./,
];
// Lowercase: matched without regard to case in every tracked file except applied migrations.
const PUBLIC_ORACLE_MARKERS = ["cdn.shopify.com", "mock-shop-production-media", "jsmith.myshopify.com"] as const;
// SHA-256 digests of private identifiers, sorted by digest. Never write down here, in a test or in a commit message what one stands for.
export const BLOCKED_PRIVATE_TOKEN_HASHES: ReadonlySet<string> = new Set([
  "01e245471452021ae60f5dc618a315cd0a01a722a0df2a430c71291789130566",
  "13f5ed71e95a9be2026be2b00a9c8bd05a730eac40368c4c95ee1435be60a40b",
  "2eb86407927d945e4bfed7170fdf00c028c96a7779096334106463318f07c238",
  "5538289a8a138340b668738aa7a20096ffbbe3e8aa09e561a5c2bda72cd0860c",
  "600196eac7076b11c15e4d30852f399021b270dea0956afca9692e3be219e3e3",
  "93adad4b026985dd0a4f7aaf18bfa7d243543ee8a23ed31ad3735fdbbd28a9f9",
  "a1a844a297f1c5311a35df54676fc7371ca259d3d9494b21392d70a9b03f9969",
  "ae77a83e34322fb7eb6e9ace06c5a4208626621bb1f4b6e66fc30bc8c82a0077",
  "b198e3093d910dddf5fae2fbad9cf1d4d418735656709072f859c34bed3f638e",
  "b97077ddb3f2f99c0aca70f2600227ebf7a1be11f7035e3befddb6c121b5dda4",
  "fa856ce6e08ca717e6dcddcc7f26ae2c4af723850eed63a67769ef8303ae4c42",
]);
// Files that must name one of the public markers above to detect or reject it. Each entry allows only the marker it lists.
const ORACLE_IDENTIFIER_EXCEPTIONS: ReadonlyMap<string, (typeof PUBLIC_ORACLE_MARKERS)[number]> = new Map([
  ["scripts/conformance-provenance.ts", "mock-shop-production-media"],
  ["scripts/lib/images.test.ts", "cdn.shopify.com"],
  ["src/admin/sanitize-page.test.ts", "cdn.shopify.com"],
  ["src/importer/shopify-profile.test.ts", "cdn.shopify.com"],
  ["src/catalog/shopify-images.ts", "cdn.shopify.com"],
]);
const RECORDED_RESPONSE_MARKER = '"requestedQueryCost"';
const COUPLING_STRINGS = ["@archway-ai/shell", "BASE_API_URL"] as const;
const LOCAL_PATH_PREFIXES = ["/srv/archway/", "/Users/"] as const;
const APPLIED_MIGRATION = /^db\/|(^|\/)migrations\/[^/]+\.sql$/;
const INTERNAL_TAGS: ReadonlyArray<readonly [string, RegExp]> = [
  ["CODEXREV", /CODEXREV/],
  ["SECFIX", /SECFIX/],
  ["DELTASEC", /DELTASEC/],
  ["OPSPARITY", /OPSPARITY/],
  ["BRANDTHEME", /BRANDTHEME/],
  ["gate #<n>", /\b[Gg]ate #\d/],
  ["local-lanes/", /local-lanes\//],
  ["SHOPIFY-REFERENCE", /\bSHOPIFY-REFERENCE\b/],
  ["REFERENCE.md section", /REFERENCE\.md section\b/],
  ["lane <TAG>", /\b[Ll]ane [A-Z][A-Z0-9]+\b/],
  ["SETD", /\bSETD(?:\d|\b)/],
  ["SETX", /\bSETX\b/],
  ["PRE5", /\bPRE5\b/],
  ["AUX2", /\bAUX2\b/],
  ["community.shopify.com", /community\.shopify\.com/],
  ["ADMIN-FIDELITY.md", /ADMIN-FIDELITY\.md/],
  ["MQ7<letter>", /\bMQ7[A-Z]/],
  ["LESSONS 13", /\bLESSONS 13\b/],
  ["PIXELFIX", /PIXELFIX/],
  ["PIXELS<n>", /\bPIXELS\d/],
  ["ERASEFIX", /ERASEFIX/],
  ["LIQUIDFIX", /LIQUIDFIX/],
  ["LIQUIDEMAIL", /LIQUIDEMAIL/],
  ["GATE<n>", /\bGATE\d/],
  ["Opus gate", /\b[Oo]pus gates?\b/],
  ["Fable", /\bFable\b/],
  ["decision <n>", /(?<![\w/])[Dd]ecision \d/],
  ["archway-commerce-api-m1.vercel.app", /archway-commerce-api-m1\.vercel\.app/i],
  ["Archway-AI/archway-shop", /Archway-AI\/archway-shop/i],
  ["doppler run", /\bdoppler\s+run\b/i],
];
const PUBLIC_DOC_FILE = /\.md$|^\.github\/|^deploy\/|^conformance\/|^apps\/|^packages\/|^docker-compose|^\.env\.example$/;
const PUBLIC_DOC_INTERNAL_TAGS: ReadonlyArray<readonly [string, RegExp]> = [
  ["Codex review tag", /\bCodex\b/i],
];
const ALL_PUBLIC_DOC_INTERNAL_TAGS: ReadonlyArray<readonly [string, RegExp]> = [
  ...INTERNAL_TAGS,
  ...PUBLIC_DOC_INTERNAL_TAGS,
];
function combineTagPatterns(patterns: ReadonlyArray<readonly [string, RegExp]>): RegExp {
  return new RegExp(
    patterns.map(([, re]) => (re.ignoreCase ? `(?i:${re.source})` : `(?:${re.source})`)).join("|"),
  );
}
const ANY_INTERNAL_TAG = combineTagPatterns(INTERNAL_TAGS);
const ANY_PUBLIC_DOC_INTERNAL_TAG = combineTagPatterns(ALL_PUBLIC_DOC_INTERNAL_TAGS);
const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".wasm",
  ".tgz",
  ".gz",
  ".zip",
  ".pdf",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

/** True for the capture tools and recorded samples that were moved to the private oracle checkout. */
export function isArchivedOraclePath(filePath: string): boolean {
  return ARCHIVED_ORACLE_PATHS.has(filePath) || ARCHIVED_ORACLE_PATTERNS.some((pattern) => pattern.test(filePath));
}

function isBinaryPath(filePath: string): boolean {
  const dot = filePath.lastIndexOf(".");
  if (dot < 0) return false;
  return BINARY_EXTENSIONS.has(filePath.slice(dot).toLowerCase());
}

const hasNullByte = (buf: Buffer): boolean => buf.subarray(0, 8192).includes(0);

export function emptyAllowLists(): AllowLists {
  return {
    tgz: new Map(),
    missingLicense: new Map(),
    couplingStrings: new Map(),
    localPaths: new Map(),
  };
}

export function parseAllowList(content: string, sourceName: string): Map<string, string> {
  const entries = new Map<string, string>();
  const lines = content.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index].trim();
    if (!raw || raw.startsWith("#")) continue;
    const hash = raw.indexOf("#");
    if (hash < 0) {
      throw new Error(`${sourceName}:${index + 1}: entry must include "# <reason>"`);
    }
    const filePath = raw.slice(0, hash).trim();
    const reason = raw.slice(hash + 1).trim();
    if (!filePath) {
      throw new Error(`${sourceName}:${index + 1}: missing file path before "#"`);
    }
    if (!reason) {
      throw new Error(`${sourceName}:${index + 1}: missing reason after "#" for ${filePath}`);
    }
    if (entries.has(filePath)) {
      throw new Error(`${sourceName}:${index + 1}: duplicate allow-list entry for ${filePath}`);
    }
    entries.set(filePath, reason);
  }
  return entries;
}

export function loadAllowLists(dir = DEFAULT_ALLOW_DIR): AllowLists {
  const load = (name: string): Map<string, string> => {
    const fullPath = join(dir, name);
    return parseAllowList(readFileSync(fullPath, "utf8"), name);
  };
  return {
    tgz: load("allow-tgz.txt"),
    missingLicense: load("allow-missing-license.txt"),
    couplingStrings: load("allow-coupling-strings.txt"),
    localPaths: load("allow-local-paths.txt"),
  };
}

function trackedPaths(rootDir: string): string[] {
  const raw = execFileSync("git", ["ls-files", "-z"], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  return raw.split("\0").filter((entry) => entry.length > 0);
}

const repoFile = (path: string, buf: Buffer | null): RepoFile =>
  buf === null || hasNullByte(buf) ? { path } : { path, text: buf.toString("utf8") };

export function readTrackedFiles(rootDir: string): RepoFile[] {
  return trackedPaths(rootDir).map((relPath) => {
    const absPath = join(rootDir, relPath);
    return repoFile(relPath, isBinaryPath(relPath) || !existsSync(absPath) ? null : readFileSync(absPath));
  });
}

/** readTrackedFiles with up to `concurrency` reads in flight. Same files, same order. */
export async function readTrackedFilesConcurrently(rootDir: string, concurrency = 64): Promise<RepoFile[]> {
  const paths = trackedPaths(rootDir);
  const files = new Array<RepoFile>(paths.length);
  let next = 0;
  const reader = async (): Promise<void> => {
    while (next < paths.length) {
      const index = next++;
      const relPath = paths[index];
      let buf: Buffer | null = null;
      if (!isBinaryPath(relPath)) {
        try {
          buf = await readFile(join(rootDir, relPath));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      files[index] = repoFile(relPath, buf);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, paths.length) }, reader));
  return files;
}

function checkManifestLicense(filePath: string, text: string): string | null {
  const name = basename(filePath);
  if (name === "package.json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      return `invalid JSON: ${(error as Error).message}`;
    }
    if (!isRecord(parsed) || !hasNonEmptyString(parsed.license)) {
      return 'package.json is missing a non-empty "license" field';
    }
    return null;
  }
  if (name === "Cargo.toml") {
    let parsed: unknown;
    try {
      parsed = (toml ??= require("smol-toml") as typeof import("smol-toml")).parse(text);
    } catch (error) {
      return `invalid TOML: ${(error as Error).message}`;
    }
    if (!isRecord(parsed)) {
      return "Cargo.toml did not parse to a table";
    }
    const pkg = parsed.package;
    if (isRecord(pkg)) {
      const lic = pkg.license;
      if (hasNonEmptyString(lic) || (isRecord(lic) && lic.workspace === true)) {
        return null;
      }
      return "Cargo.toml [package] is missing a non-empty license field";
    }
    const workspace = parsed.workspace;
    if (isRecord(workspace) && isRecord(workspace.package) && hasNonEmptyString(workspace.package.license)) {
      return null;
    }
    return "Cargo.toml is missing a license field";
  }
  return null;
}

function internalTags(text: string, filePath: string): string[] {
  const isPublicDoc = PUBLIC_DOC_FILE.test(filePath);
  const anyPattern = isPublicDoc ? ANY_PUBLIC_DOC_INTERNAL_TAG : ANY_INTERNAL_TAG;
  if (!anyPattern.test(text)) return [];
  const lines = text.split("\n");
  const patterns = isPublicDoc ? ALL_PUBLIC_DOC_INTERNAL_TAGS : INTERNAL_TAGS;
  return patterns.flatMap(([name, pattern]) => {
    if (!pattern.test(text)) return [];
    const line = lines.findIndex((l) => pattern.test(l));
    return line < 0 ? [] : [`${name} (line ${line + 1})`];
  });
}

const tokenHashes = new Map<string, string>();

/** The lowercase SHA-256 hex digest of the lowercased token, remembered for the life of the process. */
export function hashIdentifierToken(token: string): string {
  const key = token.toLowerCase();
  let digest = tokenHashes.get(key);
  if (digest === undefined) {
    digest = hash("sha256", key, "hex");
    tokenHashes.set(key, digest);
  }
  return digest;
}

/**
 * The lowercase candidate identifiers in `text`: each compound span, its dot labels and pairs of them, and each run of up to four of its parts.
 * A name run together with other lowercase letters or digits ("mynamehere") is not split out of them.
 */
export function extractIdentifierTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const add = (token: string) => tokens.add(token);
  forEachSpan(text, (span) => addSpanTokens(span, add));
  return tokens;
}

const scansBlockedTokens = (file: RepoFile): file is Required<RepoFile> => file.text !== undefined && !APPLIED_MIGRATION.test(file.path);

const PARALLEL_SCAN_MIN_BYTES = 4 * 1024 * 1024;

/**
 * The blocked-token result for every file checkOssHygiene scans for them, computed on worker threads when there is enough text.
 * Pass it to checkOssHygiene as `blockedTokenScan`; the violations are the same as without it.
 */
export async function scanBlockedTokens(
  files: readonly RepoFile[],
  blocked: ReadonlySet<string> = BLOCKED_PRIVATE_TOKEN_HASHES,
  { workers = Math.min(6, Math.max(1, availableParallelism() - 1)), minParallelBytes = PARALLEL_SCAN_MIN_BYTES } = {},
): Promise<Map<string, BlockedTokenHit | null>> {
  const scanned = files.filter(scansBlockedTokens);
  const bytes = scanned.reduce((sum, f) => sum + f.text.length, 0);
  if (workers <= 1 || bytes < minParallelBytes) {
    const clean = newCleanCache();
    return new Map(scanned.map((f) => [f.path, blockedTokenHit(f.text, blocked, clean)]));
  }
  const shards = Array.from({ length: workers }, () => ({ bytes: 0, files: [] as [string, string][] }));
  for (const f of [...scanned].sort((a, b) => b.text.length - a.text.length)) {
    const shard = shards.reduce((min, s) => (s.bytes < min.bytes ? s : min));
    shard.bytes += f.text.length;
    shard.files.push([f.path, f.text]);
  }
  const results = await Promise.all(shards.map((shard) => new Promise<[string, BlockedTokenHit | null][]>((resolve, reject) => {
    const job: BlockedTokenJob = { files: shard.files, blocked: [...blocked] };
    const worker = new Worker(new URL("./oss-hygiene-worker.ts", import.meta.url), { workerData: { blockedTokenScan: job } });
    let result: [string, BlockedTokenHit | null][] | null = null;
    worker.once("message", (message: [string, BlockedTokenHit | null][]) => { result = message; });
    worker.once("error", reject);
    worker.once("exit", (code) => (result !== null && code === 0 ? resolve(result) : reject(new Error(`blocked-token scan worker exited with code ${code} and no result`))));
  })));
  return new Map(results.flat());
}

export function findSchemaDescriptions(node: unknown, path = "$"): string[] {
  const hits: string[] = [];
  const walk = (value: unknown, currentPath: string): void => {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        walk(value[i], `${currentPath}[${i}]`);
      }
      return;
    }
    if (!isRecord(value)) return;
    for (const [key, entry] of Object.entries(value)) {
      const nextPath = `${currentPath}.${key}`;
      if (key === "description") {
        if (entry !== null && entry !== undefined && entry !== "") {
          hits.push(nextPath);
        }
      } else {
        walk(entry, nextPath);
      }
    }
  };
  walk(node, path);
  return hits;
}

export function findSdlProse(sdl: string): string[] {
  graphql ??= require("graphql") as typeof import("graphql");
  const { parse: parseGraphql, visit } = graphql;
  let doc;
  try {
    doc = parseGraphql(sdl);
  } catch (error) {
    return [`invalid GraphQL SDL: ${(error as Error).message}`];
  }
  const hits: string[] = [];
  visit(doc, {
    enter(node) {
      if ("description" in node && node.description && node.description.value.trim().length > 0) {
        const name = "name" in node && node.name && "value" in node.name ? node.name.value : node.kind;
        hits.push(`${node.kind}:${name}`);
      }
      if (node.kind === "Directive" && node.name.value === "deprecated" && (node.arguments?.length ?? 0) > 0) {
        hits.push("@deprecated(reason:)");
      }
    },
  });
  return hits;
}

/**
 * What the checks learn from one file's text, before allow-lists, skipSelf or other files apply. It depends only on the path and the text, so a
 * cache can keep it per file.
 */
export type FileFacts = {
  /** The file was read as text (not binary, not missing, no NUL byte in its first 8 KiB). */
  text: boolean;
  manifest?: string;
  sdl?: string[];
  recorded?: true;
  blocked?: BlockedTokenHit;
  coupling?: string[];
  localPaths?: string[];
  markers?: string[];
  tags?: string[];
};

/** The facts of `file`. `blocked` is its blocked-token result when already known; otherwise the text is scanned here. */
export function fileFacts(file: RepoFile, blockedTokenHashes: ReadonlySet<string>, clean: CleanCache, blocked?: BlockedTokenHit | null): FileFacts {
  if (file.text === undefined) return { text: false };
  const { path, text } = file;
  const facts: FileFacts = { text: true };
  const name = basename(path);
  if (name === "package.json" || name === "Cargo.toml") {
    const problem = checkManifestLicense(path, text);
    if (problem) facts.manifest = problem;
  }
  if (ZERO_PROSE_SDL_PATHS.has(path)) {
    const problems = findSdlProse(text);
    if (problems.length > 0) facts.sdl = problems;
  }
  if (path.startsWith("conformance/") && path.endsWith(".json") && text.includes(RECORDED_RESPONSE_MARKER)) facts.recorded = true;
  if (scansBlockedTokens(file)) {
    const hit = blocked === undefined ? blockedTokenHit(text, blockedTokenHashes, clean) : blocked;
    if (hit) facts.blocked = hit;
  }
  const coupling = COUPLING_STRINGS.filter((token) => text.includes(token));
  if (coupling.length > 0) facts.coupling = coupling;
  const localPaths = LOCAL_PATH_PREFIXES.filter((prefix) => text.includes(prefix));
  if (localPaths.length > 0) facts.localPaths = localPaths;
  if (!APPLIED_MIGRATION.test(path)) {
    const lowerText = text.toLowerCase();
    const markers = PUBLIC_ORACLE_MARKERS.filter((marker) => lowerText.includes(marker));
    if (markers.length > 0) facts.markers = markers;
    const tags = internalTags(text, path);
    if (tags.length > 0) facts.tags = tags;
  }
  return facts;
}

/**
 * The violations of the files with these facts, in file order. `carriedWhole(path)` says whether an applied migration carries that file's whole
 * text, which excuses its internal tags; it is asked only for files that have some.
 */
export function violationsFromFacts(
  files: ReadonlyArray<readonly [string, FileFacts]>,
  allowlists: AllowLists,
  skipSelf: boolean,
  carriedWhole: (path: string) => boolean,
): HygieneViolation[] {
  const violations: HygieneViolation[] = [];
  for (const [path, facts] of files) {
    if (path.toLowerCase().endsWith(".tgz") && !allowlists.tgz.has(path)) {
      violations.push({ rule: "tgz", path, detail: "tracked tarball (*.tgz) is not allowed" });
    }
    if (isArchivedOraclePath(path)) {
      violations.push({ rule: "oracle-leak", path, detail: "archived assets and capture scripts belong in the private oracle checkout" });
    }
    if (!facts.text) continue;

    if (facts.manifest && !allowlists.missingLicense.has(path)) {
      violations.push({ rule: "missing-license", path, detail: facts.manifest });
    }
    const forbiddenSchemaReason = FORBIDDEN_SCHEMA_JSON_PATHS.get(path);
    if (forbiddenSchemaReason) {
      violations.push({ rule: "oracle-leak", path, detail: forbiddenSchemaReason });
    }
    if (facts.sdl) {
      const preview = facts.sdl.slice(0, 5).join(", ");
      const more = facts.sdl.length > 5 ? ` (+${facts.sdl.length - 5} more)` : "";
      violations.push({
        rule: "schema-description",
        path,
        detail: `contains ${facts.sdl.length} description or deprecation reason string(s): ${preview}${more}`,
      });
    }
    if (facts.recorded) {
      violations.push({
        rule: "oracle-leak",
        path,
        detail: `contains recorded Shopify oracle marker ${RECORDED_RESPONSE_MARKER}; store recorded oracle captures in archway-commerce-oracle`,
      });
    }
    // Runs before the skipSelf exit: this script and its test must not name a private identifier either.
    if (facts.blocked) {
      // The detail names the line and the digest, not the identifier, because CI logs can be public.
      violations.push({
        rule: "oracle-leak",
        path,
        detail: `contains blocked private identifier(s), first on line ${facts.blocked.line}: sha256 ${facts.blocked.digests.join(", ")}`,
      });
    }

    if (skipSelf && SELF_FILES.has(path)) continue;

    if (facts.coupling && !allowlists.couplingStrings.has(path)) {
      violations.push({ rule: "coupling-string", path, detail: `contains forbidden coupling string(s): ${facts.coupling.join(", ")}` });
    }
    if (facts.localPaths && !allowlists.localPaths.has(path)) {
      violations.push({ rule: "local-path", path, detail: `contains hardcoded local path prefix(es): ${facts.localPaths.join(", ")}` });
    }
    const exception = ORACLE_IDENTIFIER_EXCEPTIONS.get(path);
    const markers = facts.markers?.filter((marker) => marker !== exception) ?? [];
    if (markers.length > 0) {
      violations.push({ rule: "oracle-leak", path, detail: `contains Shopify oracle marker(s): ${markers.join(", ")}` });
    }
    // A file whose whole text an applied migration carries (scripts/sql/tax-chain-visibility.sql in db/0724) must stay byte-identical to it.
    if (facts.tags && !carriedWhole(path)) {
      violations.push({
        rule: "internal-tag",
        path,
        detail: `names internal review or lane tags: ${facts.tags.join(", ")}; say what the code does instead`,
      });
    }
  }
  return violations;
}

export function checkOssHygiene(
  files: readonly RepoFile[],
  allowlists: AllowLists,
  options: CheckOptions = {},
): HygieneViolation[] {
  const blockedTokenHashes = options.blockedTokenHashes ?? BLOCKED_PRIVATE_TOKEN_HASHES;
  const scan = options.blockedTokenScan;
  const clean = newCleanCache();
  const migrationTexts = files.filter((f) => APPLIED_MIGRATION.test(f.path) && f.text !== undefined).map((f) => f.text as string);
  const texts = new Map(files.map((f) => [f.path, f.text]));
  const facts = files.map((f) => [f.path, fileFacts(f, blockedTokenHashes, clean, scan?.has(f.path) ? scan.get(f.path) ?? null : undefined)] as const);
  return violationsFromFacts(facts, allowlists, options.skipSelf === true, (path) => {
    const text = texts.get(path) as string;
    return migrationTexts.some((m) => m.includes(text));
  });
}

export function findStaleAllowEntries(
  files: readonly RepoFile[],
  allowlists: AllowLists,
  options: CheckOptions = {},
): Array<{ rule: HygieneRule; path: string }> {
  const rawViolations = checkOssHygiene(files, emptyAllowLists(), options);
  const actualByRule: Record<HygieneRule, Set<string>> = {
    tgz: new Set(),
    "missing-license": new Set(),
    "coupling-string": new Set(),
    "local-path": new Set(),
    "schema-description": new Set(),
    "oracle-leak": new Set(),
    "internal-tag": new Set(),
  };
  for (const v of rawViolations) {
    actualByRule[v.rule].add(v.path);
  }

  const pairs: Array<[HygieneRule, Map<string, string>]> = [
    ["tgz", allowlists.tgz],
    ["missing-license", allowlists.missingLicense],
    ["coupling-string", allowlists.couplingStrings],
    ["local-path", allowlists.localPaths],
  ];

  const stale: Array<{ rule: HygieneRule; path: string }> = [];
  for (const [rule, map] of pairs) {
    for (const filePath of map.keys()) {
      if (!actualByRule[rule].has(filePath)) {
        stale.push({ rule, path: filePath });
      }
    }
  }
  return stale;
}


export const CACHE_PATH = "node_modules/.cache/archway-oss-hygiene.json";
/** A file changed this close to the start of a run may have changed while it was read (some file systems keep mtimes to the second). */
export const MTIME_SLACK_MS = 2000;

type CachedFacts = [size: number, mtimeMs: number, ctimeMs: number, facts: FileFacts];
type CacheFile = { key: string; files: Record<string, CachedFacts> };

/** What every file's facts depend on besides its own bytes: this script, the worker, the blocklist, the allow-lists, the parsers and Node. */
function cacheKey(root: string, blocked: ReadonlySet<string>, allowDir: string): string {
  const digest = createHash("sha256").update(`${process.version}\0${[...blocked].sort().join(",")}\0`);
  const inputs = [
    fileURLToPath(import.meta.url),
    fileURLToPath(new URL("./oss-hygiene-worker.ts", import.meta.url)),
    ...["allow-tgz.txt", "allow-missing-license.txt", "allow-coupling-strings.txt", "allow-local-paths.txt"].map((name) => join(allowDir, name)),
    join(root, "pnpm-lock.yaml"),
  ];
  for (const path of inputs) {
    let bytes: Buffer | null = null;
    try { bytes = readFileSync(path); } catch { /* a missing file is part of the key */ }
    digest.update(`${path}\0${bytes === null ? -1 : bytes.length}\0`);
    if (bytes) digest.update(bytes);
  }
  return digest.digest("hex");
}

function readCache(path: string, key: string): Record<string, CachedFacts> {
  try {
    const cache = JSON.parse(readFileSync(path, "utf8")) as CacheFile;
    if (cache.key === key && typeof cache.files === "object" && cache.files !== null) return cache.files;
  } catch { /* no cache or an unreadable one: scan everything */ }
  return {};
}

function writeCache(path: string, cache: CacheFile): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.${process.pid}`, JSON.stringify(cache));
    renameSync(`${path}.${process.pid}`, path);
  } catch { /* the cache only saves time */ }
}

export type RunOptions = {
  /** Ignore the cache when reading (it is still written). */
  noCache?: boolean;
  blockedTokenHashes?: ReadonlySet<string>;
  allowDir?: string;
  /** Where the cache lives, relative to `root`. */
  cachePath?: string;
  workers?: number;
  now?: () => number;
};

/**
 * The tracked files of `root` checked as checkOssHygiene checks them with skipSelf, reading only files whose size, mtime or ctime differs from the
 * cache. A file modified within MTIME_SLACK_MS of the start is never cached.
 */
export async function checkRepository(root: string, options: RunOptions = {}): Promise<{ violations: HygieneViolation[]; read: number }> {
  const blocked = options.blockedTokenHashes ?? BLOCKED_PRIVATE_TOKEN_HASHES;
  const allowDir = options.allowDir ?? DEFAULT_ALLOW_DIR;
  const cachePath = join(root, options.cachePath ?? CACHE_PATH);
  const started = (options.now ?? Date.now)();
  const allowLists = loadAllowLists(allowDir);
  const key = cacheKey(root, blocked, allowDir);
  const cached = options.noCache ? {} : readCache(cachePath, key);
  const paths = trackedPaths(root);

  const facts = new Array<FileFacts>(paths.length);
  const stats = new Array<{ size: number; mtimeMs: number; ctimeMs: number } | null>(paths.length).fill(null);
  const misses: { index: number; file: RepoFile }[] = [];
  let next = 0;
  const reader = async (): Promise<void> => {
    while (next < paths.length) {
      const index = next++;
      const path = paths[index];
      if (isBinaryPath(path)) { facts[index] = { text: false }; continue; }
      let st;
      try {
        st = await stat(join(root, path));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        facts[index] = { text: false };
        continue;
      }
      stats[index] = { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
      const hit = Object.hasOwn(cached, path) ? cached[path] : undefined;
      if (hit && hit[0] === st.size && hit[1] === st.mtimeMs && hit[2] === st.ctimeMs) { facts[index] = hit[3]; continue; }
      misses.push({ index, file: repoFile(path, await readFile(join(root, path))) });
    }
  };
  await Promise.all(Array.from({ length: Math.min(64, paths.length) }, reader));

  const missFiles = misses.map((m) => m.file);
  const scan = await scanBlockedTokens(missFiles, blocked, options.workers === undefined ? {} : { workers: options.workers });
  const clean = newCleanCache();
  for (const { index, file } of misses) facts[index] = fileFacts(file, blocked, clean, scan.has(file.path) ? scan.get(file.path) ?? null : undefined);

  // Internal tags are excused in a file an applied migration carries whole; only files with tags need the texts.
  const texts = new Map(missFiles.map((f) => [f.path, f.text]));
  const textOf = (path: string) => texts.has(path) ? texts.get(path) : readFileSync(join(root, path), "utf8");
  let migrationTexts: string[] | undefined;
  const carriedWhole = (path: string) => {
    migrationTexts ??= paths.filter((p, i) => APPLIED_MIGRATION.test(p) && facts[i].text).map((p) => textOf(p) as string);
    const text = textOf(path) as string;
    return migrationTexts.some((m) => m.includes(text));
  };
  const violations = violationsFromFacts(paths.map((p, i) => [p, facts[i]] as const), allowLists, true, carriedWhole);

  const files: Record<string, CachedFacts> = {};
  paths.forEach((path, i) => {
    const st = stats[i];
    if (st && Math.max(st.mtimeMs, st.ctimeMs) < started - MTIME_SLACK_MS) files[path] = [st.size, st.mtimeMs, st.ctimeMs, facts[i]];
  });
  writeCache(cachePath, { key, files });
  return { violations, read: misses.length };
}

/**
 * The command line: the exit code. --no-cache reads every file; --workers=N caps the blocked-token
 * scan threads (run-guardrails leaves the cores to the TypeScript checker that runs beside it).
 */
export async function main(argv: readonly string[]): Promise<number> {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const workersArg = argv.find((arg) => arg.startsWith("--workers="));
  const workers = workersArg === undefined ? undefined : Number(workersArg.slice("--workers=".length));
  if (workers !== undefined && !(Number.isInteger(workers) && workers >= 1)) {
    console.error(`oss-hygiene: ${workersArg} must be a positive integer`);
    return 2;
  }
  const { violations } = await checkRepository(root, { noCache: argv.includes("--no-cache"), workers });
  for (const v of violations) console.error(`[${v.rule}] ${v.path}: ${v.detail}`);
  console.log(`oss-hygiene: ${violations.length} violation(s)`);
  return violations.length > 0 ? 1 : 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
