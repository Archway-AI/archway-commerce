// Enforces repository-wide backend code guardrails that prevent recurring agent mistakes.
//
// Inline exception (on the offending line or immediately preceding line):
//   // guardrail-allow(raw-request-origin): <reason> expires=YYYY-MM-DD approved=<name>
import { parse, type parseExpression } from "@babel/parser";
import { type Dirent, readdirSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, matchesGlob } from "node:path";
import { fileURLToPath } from "node:url";
import { scanEnvClassification, type EnvFinding } from "../src/shop/env-classification.ts";
import { SHOP_ENV, DEPLOYMENT_ENV } from "../src/shop/env-vars.ts";
import { DEFAULT_PATTERNS } from "./lib/test-run.ts";

export type GuardrailFinding = {
  file: string;
  line: number;
  rule: EnvFinding["rule"] | "raw-request-origin" | "exception-format" | "test-import";
  message: string;
};

// Ceiling map for any pre-existing occurrences (empty: 0 raw new URL(req.url).origin calls remain in src/).
export const RAW_REQUEST_ORIGIN_CEILING: Readonly<Record<string, number>> = {};

const SELF_EXEMPT = new Set(["src/http/request-origin.ts"]);
const RAW_REQ_ORIGIN = /\b(?:new\s+URL|URL\.parse)\(\s*[^)]*\b(?:req|c\.req)\.url\b[^)]*\)\s*\??\.\s*origin\b/g;
const ALLOW_MARKER = /\/\/\s*guardrail-allow\(raw-request-origin\)\s*:\s*(.*)$/i;
const ALLOW_FIELDS = /^(?<reason>.+?)\s+expires=(?<expires>\d{4}-\d{2}-\d{2})\s+approved=(?<approved>[A-Za-z0-9._-]+)\s*$/;

function checkInlineAllow(
  lines: readonly string[],
  lineNumber: number,
  todayIso: string,
  file: string,
  findings: GuardrailFinding[],
): boolean {
  for (const ln of [lineNumber, lineNumber - 1]) {
    if (ln < 1) continue;
    const marker = ALLOW_MARKER.exec(lines[ln - 1] ?? "");
    if (!marker) continue;
    const parsed = ALLOW_FIELDS.exec(marker[1] ?? "");
    if (!parsed?.groups?.reason?.trim()) {
      findings.push({
        file,
        line: ln,
        rule: "exception-format",
        message: "Malformed raw-request-origin exception; use: // guardrail-allow(raw-request-origin): <reason> expires=YYYY-MM-DD approved=<name>",
      });
      return false;
    }
    if (parsed.groups.expires! < todayIso) {
      findings.push({
        file,
        line: ln,
        rule: "exception-format",
        message: `Expired raw-request-origin exception (expires=${parsed.groups.expires}); fix the code or renew with approval.`,
      });
      return false;
    }
    return true;
  }
  return false;
}

// Prefilter before @babel/parser: catches import/export/require (including TS generics and unicode-escaped require) referencing .test or escapes.
// A keyword right after a member-access dot (Buffer.from, module.require) or `@import` (CSS in a string) is not a module reference; a spread
// (...require) is.
const MAY_HAVE_TEST_IMPORT =
  /(?:(?<![\w$])(?<!(?<!\.)\.)(?:from|require)\b|(?<![\w$@])(?<!(?<!\.)\.)import\b|\\u(?:[0-9a-fA-F]{4}|\{[0-9a-fA-F]+\})[\w$]*)(?:[\s(]|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*(?:"[^"\\\r\n]*(?:\.test|\\)|'[^'\\\r\n]*(?:\.test|\\)|`[^`\\]*(?:\.test|\\))/;
const MAY_HAVE_GENERIC_REQUIRE =
  /(?:(?<![\w$])(?<!(?<!\.)\.)require\b|\\u(?:[0-9a-fA-F]{4}|\{[0-9a-fA-F]+\})[\w$]*)(?:[\s]|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*</;

function checkTestImports(file: string, source: string): GuardrailFinding[] {
  if (!MAY_HAVE_TEST_IMPORT.test(source) && !MAY_HAVE_GENERIC_REQUIRE.test(source)) return [];
  const findings: GuardrailFinding[] = [];
  const ast = parse(source, { sourceType: "module", plugins: ["typescript"], createImportExpressions: true });

  function visit(value: unknown): void {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!value || typeof value !== "object" || !("type" in value)) return;
    const node = value as typeof ast.program.body[number] | ReturnType<typeof parseExpression>;
    let target;
    if (node.type === "ImportDeclaration" || node.type === "ExportNamedDeclaration" ||
        node.type === "ExportAllDeclaration" || node.type === "ImportExpression") {
      target = node.source;
    } else if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "require") {
      target = node.arguments[0];
    } else if (node.type === "TSImportEqualsDeclaration" && node.moduleReference.type === "TSExternalModuleReference") {
      target = node.moduleReference.expression;
    }
    const path = target?.type === "StringLiteral" ? target.value
      : target?.type === "TemplateLiteral" && !target.expressions.length ? target.quasis[0]?.value.cooked : null;
    if (path && /\.test(?:\.[jt]s)?(?:[?#]|$)/.test(path)) {
      findings.push({
        file, line: node.loc?.start.line ?? 1, rule: "test-import",
        message: `Importing ${path} can register a suite twice. Move shared fixtures into a test support module.`,
      });
    }
    Object.values(node).forEach(visit);
  }
  visit(ast.program.body);
  return findings;
}

export function scanSourceText(
  relPath: string,
  source: string,
  opts: { todayIso?: string; ceiling?: Readonly<Record<string, number>> } = {},
): GuardrailFinding[] {
  const normalizedPath = relPath.replace(/\\/g, "/");
  if (normalizedPath.endsWith(".test.ts")) return checkTestImports(normalizedPath, source);
  if (SELF_EXEMPT.has(normalizedPath)) return [];
  const todayIso = opts.todayIso ?? new Date().toISOString().slice(0, 10);
  const ceiling = opts.ceiling ?? RAW_REQUEST_ORIGIN_CEILING;
  // Every hit names both: a file with neither has no hit and no exception to check.
  if (!source.includes("origin") || !source.includes(".url")) return [];
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const findings: GuardrailFinding[] = [];
  const hits: GuardrailFinding[] = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    // Ignore pure single-line comments.
    if (/^\s*\/\//.test(line)) continue;
    RAW_REQ_ORIGIN.lastIndex = 0;
    if (!RAW_REQ_ORIGIN.test(line)) continue;
    const lineNumber = idx + 1;
    if (checkInlineAllow(lines, lineNumber, todayIso, normalizedPath, findings)) continue;
    hits.push({
      file: normalizedPath,
      line: lineNumber,
      rule: "raw-request-origin",
      message:
        "Do not read new URL(req.url).origin directly behind TLS or storefront proxies; use checkoutOrigin() (src/checkout/origin.ts) for shop checkout links or requestPublicOrigin() / isAllowedBrowserOrigin() (src/http/request-origin.ts).",
    });
  }

  const maxAllowed = ceiling[normalizedPath] ?? 0;
  if (hits.length > maxAllowed) {
    findings.push(...hits.slice(maxAllowed));
  }
  return findings;
}

type ScanOptions = { todayIso?: string; ceiling?: Readonly<Record<string, number>> };
type SourceFile = { path: string; text: string };

const ENV_ROOTS = ["src", "scripts"];
const TEST_ROOTS = DEFAULT_PATTERNS.map((pattern) => pattern.slice(0, pattern.indexOf("/")));
const bySegments = (a: string, b: string) => {
  const x = a.split("/"), y = b.split("/");
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
  return x.length - y.length;
};
const under = (path: string, roots: readonly string[]) => roots.some((root) => path.startsWith(`${root}/`));
// The environment scan skips these folders; the raw-origin scan covers all of src/, and the test scan follows the glob (no dot folders).
const envSkipped = (path: string) => path.split("/").slice(1, -1).some((seg) => seg === "node_modules" || seg === "target" || seg.startsWith("."))
  || path.split("/").at(-1)!.startsWith(".");

/**
 * Which guardrails read which .ts files: the environment scan (src/ and scripts/), the raw-origin scan (non-test files in src/) and the test-import
 * scan (DEFAULT_PATTERNS). Symlinked folders are followed outside node_modules, the same or more than each scan followed on its own.
 */
function guardrailFiles(repoRoot: string): { env: string[]; origin: string[]; tests: string[]; all: string[] } {
  const found: string[] = [];
  const walk = (rel: string, inNodeModules: boolean) => {
    let entries: Dirent[];
    try { entries = readdirSync(join(repoRoot, rel), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = `${rel}/${entry.name}`;
      let isDir = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        try { isDir = statSync(join(repoRoot, path)).isDirectory(); } catch { continue; }
        if (isDir && inNodeModules) continue;
      }
      if (isDir) walk(path, inNodeModules || entry.name === "node_modules");
      else if (entry.name.endsWith(".ts")) found.push(path);
    }
  };
  for (const root of new Set([...ENV_ROOTS, ...TEST_ROOTS])) walk(root, false);
  found.sort(bySegments);
  const env = found.filter((p) => under(p, ENV_ROOTS) && !envSkipped(p));
  const origin = found.filter((p) => p.startsWith("src/") && !p.endsWith(".test.ts"));
  const tests = found.filter((p) => DEFAULT_PATTERNS.some((pattern) => matchesGlob(p, pattern))).sort();
  return { env, origin, tests, all: [...new Set([...env, ...origin, ...tests])] };
}

function scanFiles(files: ReturnType<typeof guardrailFiles>, text: ReadonlyMap<string, string>, opts: ScanOptions): GuardrailFinding[] {
  const source = (path: string): SourceFile => ({ path, text: text.get(path)! });
  const findings: GuardrailFinding[] = scanEnvClassification(files.env.map(source), SHOP_ENV, DEPLOYMENT_ENV);
  if (findings.length) return findings;
  for (const path of [...files.origin, ...files.tests]) findings.push(...scanSourceText(path, text.get(path)!, opts));
  return findings;
}

export function scanRepoSrc(repoRoot: string, opts: ScanOptions = {}): GuardrailFinding[] {
  const files = guardrailFiles(repoRoot);
  return scanFiles(files, new Map(files.all.map((path) => [path, readFileSync(join(repoRoot, path), "utf8")])), opts);
}

/** scanRepoSrc with each file read once, up to `concurrency` reads in flight. */
async function scanRepoSrcConcurrently(repoRoot: string, opts: ScanOptions = {}, concurrency = 64): Promise<GuardrailFinding[]> {
  const files = guardrailFiles(repoRoot);
  const text = new Map<string, string>();
  let next = 0;
  const reader = async () => {
    while (next < files.all.length) {
      const path = files.all[next++]!;
      text.set(path, await readFile(join(repoRoot, path), "utf8"));
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, files.all.length) }, reader));
  return scanFiles(files, text, opts);
}

async function main(argv: readonly string[]): Promise<number> {
  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const findings =
    argv.length > 0
      ? argv.flatMap((file) => scanSourceText(file, readFileSync(file, "utf8"), { ceiling: {} }))
      : await scanRepoSrcConcurrently(repoRoot);
  if (findings.length > 0) {
    for (const f of findings) console.error(`${f.file}:${f.line} [${f.rule}] ${f.message}`);
    console.error(`check-repo-guardrails: ${findings.length} violation(s)`);
    return 1;
  }
  console.log("check-repo-guardrails: 0 violation(s)");
  return 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
