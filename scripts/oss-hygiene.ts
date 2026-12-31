import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { parse as parseGraphql, visit } from "graphql";
import { parse as parseToml } from "smol-toml";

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

/** Where a file names a blocked private identifier: the digest prefixes found and the first line that has one. */
export type BlockedTokenHit = { digests: string[]; line: number };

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
      parsed = parseToml(text);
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

const COMPOUND_SPAN = /[a-z0-9]+(?:[._-][a-z0-9]+)*/gi;
// A percent escape or a string escape would otherwise join the word after it: "%2Fname" and "\\nname" both hide "name".
const ESCAPE_BEFORE_WORD = /%[0-9a-f]{2}|\\(?:u[0-9a-f]{4}|x[0-9a-f]{2}|[bfnrtv])/gi;
const MAX_TOKEN_PARTS = 4;

function addSpanTokens(span: string, add: (token: string) => void): void {
  const lower = span.toLowerCase();
  add(lower);

  const labels = lower.split(".");
  for (let i = 0; i < labels.length; i++) {
    add(labels[i]);
    if (i + 1 < labels.length) add(`${labels[i]}.${labels[i + 1]}`);
  }

  // Every run of one to four parts, with the separators it was written with: "ops-example-host-01" yields "example-host".
  const parts = lower.split(/([._-])/);
  for (let start = 0; start < parts.length; start += 2) {
    let run = parts[start];
    add(run);
    for (let n = 1; n < MAX_TOKEN_PARTS && start + 2 * n < parts.length; n++) {
      run += parts[start + 2 * n - 1] + parts[start + 2 * n];
      add(run);
    }
  }

  // The same for camel case words: "exampleBrandEmail" yields "examplebrand".
  if (!/[a-z0-9][A-Z]/.test(span)) return;
  for (const part of span.split(/[._-]/)) {
    const words = part.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/);
    for (let start = 0; start < words.length; start++) {
      for (let n = 1; n <= MAX_TOKEN_PARTS && start + n <= words.length; n++) {
        add(words.slice(start, start + n).join("").toLowerCase());
      }
    }
  }
}

/** A character COMPOUND_SPAN can match: a letter, a digit or a separator. Any other character ends every span. */
function isSpanChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 45 || code === 46 || code === 95;
}

/**
 * Calls `visit` with each compound span of `text`, and with each span the text would have if every escape were a space.
 * Every escape starts with a character that ends spans (% or a backslash), so a space in its place changes only the run of span characters after it.
 * Matching that run alone gives the same spans as matching the whole rewritten text, without copying it.
 */
function forEachSpan(text: string, visit: (span: string) => void): void {
  const spans = new RegExp(COMPOUND_SPAN);
  for (let m = spans.exec(text); m !== null; m = spans.exec(text)) visit(m[0]);
  const escapes = new RegExp(ESCAPE_BEFORE_WORD);
  for (let m = escapes.exec(text); m !== null; m = escapes.exec(text)) {
    const start = m.index + m[0].length;
    let end = start;
    while (end < text.length && isSpanChar(text.charCodeAt(end))) end++;
    if (end === start) continue;
    const run = text.slice(start, end);
    spans.lastIndex = 0;
    for (let r = spans.exec(run); r !== null; r = spans.exec(run)) visit(r[0]);
  }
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

/** Spans and tokens already found harmless, carried from file to file. Only valid for one blocklist. */
type CleanCache = { spans: Set<string>; tokens: Set<string> };
const newCleanCache = (): CleanCache => ({ spans: new Set(), tokens: new Set() });

/** Digest prefixes of the blocked tokens in `text`. */
function blockedTokenDigests(text: string, blocked: ReadonlySet<string>, clean: CleanCache): string[] {
  const hits = new Set<string>();
  let found = false;
  const check = (token: string) => {
    if (clean.tokens.has(token)) return;
    // Tokens are lowercase already, so this is hashIdentifierToken without the second lowercasing and the process-wide map.
    const digest = hash("sha256", token, "hex");
    if (blocked.has(digest)) {
      found = true;
      hits.add(digest.slice(0, 12));
    } else {
      clean.tokens.add(token);
    }
  };
  forEachSpan(text, (span) => {
    if (clean.spans.has(span)) return;
    found = false;
    addSpanTokens(span, check);
    if (!found) clean.spans.add(span);
  });
  return [...hits];
}

/** Where `text` names a blocked token, or null when it names none. */
function blockedTokenHit(text: string, blocked: ReadonlySet<string>, clean: CleanCache): BlockedTokenHit | null {
  const digests = blockedTokenDigests(text, blocked, clean);
  if (digests.length === 0) return null;
  const line = text.split("\n").findIndex((l) => blockedTokenDigests(l, blocked, clean).length > 0);
  return { digests, line: line + 1 };
}

const scansBlockedTokens = (file: RepoFile): file is Required<RepoFile> => file.text !== undefined && !APPLIED_MIGRATION.test(file.path);

/** Below this many bytes of text, starting workers costs more than it saves. */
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
  // Largest first onto the lightest shard, so the shards finish together.
  const shards = Array.from({ length: workers }, () => ({ bytes: 0, files: [] as [string, string][] }));
  for (const f of [...scanned].sort((a, b) => b.text.length - a.text.length)) {
    const shard = shards.reduce((min, s) => (s.bytes < min.bytes ? s : min));
    shard.bytes += f.text.length;
    shard.files.push([f.path, f.text]);
  }
  const results = await Promise.all(shards.map((shard) => new Promise<[string, BlockedTokenHit | null][]>((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { blockedTokenScan: { files: shard.files, blocked: [...blocked] } } });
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

export function checkOssHygiene(
  files: readonly RepoFile[],
  allowlists: AllowLists,
  options: CheckOptions = {},
): HygieneViolation[] {
  const skipSelf = options.skipSelf === true;
  const blockedTokenHashes = options.blockedTokenHashes ?? BLOCKED_PRIVATE_TOKEN_HASHES;
  const clean = newCleanCache();
  const violations: HygieneViolation[] = [];
  const migrationTexts = files.filter((f) => APPLIED_MIGRATION.test(f.path) && f.text !== undefined).map((f) => f.text as string);

  for (const file of files) {
    if (file.path.toLowerCase().endsWith(".tgz") && !allowlists.tgz.has(file.path)) {
      violations.push({
        rule: "tgz",
        path: file.path,
        detail: "tracked tarball (*.tgz) is not allowed",
      });
    }

    if (isArchivedOraclePath(file.path)) {
      violations.push({
        rule: "oracle-leak",
        path: file.path,
        detail: "archived assets and capture scripts belong in the private oracle checkout",
      });
    }

    if (file.text === undefined) continue;

    const name = basename(file.path);
    if ((name === "package.json" || name === "Cargo.toml") && !allowlists.missingLicense.has(file.path)) {
      const manifestProblem = checkManifestLicense(file.path, file.text);
      if (manifestProblem) {
        violations.push({
          rule: "missing-license",
          path: file.path,
          detail: manifestProblem,
        });
      }
    }

    const forbiddenSchemaReason = FORBIDDEN_SCHEMA_JSON_PATHS.get(file.path);
    if (forbiddenSchemaReason) {
      violations.push({
        rule: "oracle-leak",
        path: file.path,
        detail: forbiddenSchemaReason,
      });
    }

    if (ZERO_PROSE_SDL_PATHS.has(file.path)) {
      const sdlProblems = findSdlProse(file.text);
      if (sdlProblems.length > 0) {
        const preview = sdlProblems.slice(0, 5).join(", ");
        const more = sdlProblems.length > 5 ? ` (+${sdlProblems.length - 5} more)` : "";
        violations.push({
          rule: "schema-description",
          path: file.path,
          detail: `contains ${sdlProblems.length} description or deprecation reason string(s): ${preview}${more}`,
        });
      }
    }

    if (file.path.startsWith("conformance/") && file.path.endsWith(".json")) {
      if (file.text.includes(RECORDED_RESPONSE_MARKER)) {
        violations.push({
          rule: "oracle-leak",
          path: file.path,
          detail: `contains recorded Shopify oracle marker ${RECORDED_RESPONSE_MARKER}; store recorded oracle captures in archway-commerce-oracle`,
        });
      }
    }

    // Runs before the skipSelf exit: this script and its test must not name a private identifier either.
    if (scansBlockedTokens(file)) {
      const scan = options.blockedTokenScan;
      const hit = scan?.has(file.path) ? scan.get(file.path) ?? null : blockedTokenHit(file.text, blockedTokenHashes, clean);
      if (hit) {
        // The detail names the line and the digest, not the identifier, because CI logs can be public.
        violations.push({
          rule: "oracle-leak",
          path: file.path,
          detail: `contains blocked private identifier(s), first on line ${hit.line}: sha256 ${hit.digests.join(", ")}`,
        });
      }
    }

    if (skipSelf && SELF_FILES.has(file.path)) continue;

    if (!allowlists.couplingStrings.has(file.path)) {
      const hits = COUPLING_STRINGS.filter((token) => file.text?.includes(token));
      if (hits.length > 0) {
        violations.push({
          rule: "coupling-string",
          path: file.path,
          detail: `contains forbidden coupling string(s): ${hits.join(", ")}`,
        });
      }
    }

    if (!allowlists.localPaths.has(file.path)) {
      const hits = LOCAL_PATH_PREFIXES.filter((prefix) => file.text?.includes(prefix));
      if (hits.length > 0) {
        violations.push({
          rule: "local-path",
          path: file.path,
          detail: `contains hardcoded local path prefix(es): ${hits.join(", ")}`,
        });
      }
    }

    if (!APPLIED_MIGRATION.test(file.path)) {
      const text = file.text;
      const lowerText = text.toLowerCase();
      const exception = ORACLE_IDENTIFIER_EXCEPTIONS.get(file.path);
      const markers = PUBLIC_ORACLE_MARKERS.filter((marker) => marker !== exception && lowerText.includes(marker));
      if (markers.length > 0) {
        violations.push({
          rule: "oracle-leak",
          path: file.path,
          detail: `contains Shopify oracle marker(s): ${markers.join(", ")}`,
        });
      }

      const tags = internalTags(text, file.path);
      // A file whose whole text an applied migration carries (scripts/sql/tax-chain-visibility.sql in db/0724) must stay byte-identical to it.
      if (tags.length > 0 && !migrationTexts.some((m) => m.includes(text))) {
        violations.push({
          rule: "internal-tag",
          path: file.path,
          detail: `names internal review or lane tags: ${tags.join(", ")}; say what the code does instead`,
        });
      }
    }
  }

  return violations;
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

const scanJob = isMainThread ? undefined : (workerData as { blockedTokenScan?: { files: [string, string][]; blocked: string[] } } | null)?.blockedTokenScan;
if (scanJob) {
  const blocked = new Set(scanJob.blocked);
  const clean = newCleanCache();
  parentPort?.postMessage(scanJob.files.map(([path, text]) => [path, blockedTokenHit(text, blocked, clean)]));
}

// import.meta.main is also true in a worker started from this file.
if (import.meta.main && isMainThread) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const files = await readTrackedFilesConcurrently(root);
  const allowLists = loadAllowLists();
  // The other rules run here while the workers scan for blocked tokens. A file with a hit means one more pass, in the same order as always.
  const scanning = scanBlockedTokens(files);
  const noHits = new Map(files.map((f) => [f.path, null]));
  let violations = checkOssHygiene(files, allowLists, { skipSelf: true, blockedTokenScan: noHits });
  const scan = await scanning;
  if ([...scan.values()].some((hit) => hit !== null)) violations = checkOssHygiene(files, allowLists, { skipSelf: true, blockedTokenScan: scan });
  for (const v of violations) console.error(`[${v.rule}] ${v.path}: ${v.detail}`);
  console.log(`oss-hygiene: ${violations.length} violation(s)`);
  process.exit(violations.length > 0 ? 1 : 0);
}
