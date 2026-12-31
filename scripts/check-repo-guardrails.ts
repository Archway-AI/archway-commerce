// Enforces repository-wide backend code guardrails that prevent recurring agent mistakes.
//
// Inline exception (on the offending line or immediately preceding line):
//   // guardrail-allow(raw-request-origin): <reason> expires=YYYY-MM-DD approved=<name>
import { parse, type parseExpression } from "@babel/parser";
import { globSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { scanEnvClassification, type EnvFinding } from "../src/shop/env-classification.ts";
import { sourceFilesAt } from "../src/shop/files.ts";
import { SHOP_ENV, DEPLOYMENT_ENV } from "../src/shop/settings.ts";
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

function walkTs(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      files.push(...walkTs(full));
    } else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) {
      files.push(full);
    }
  }
  return files;
}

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

// Zero-false-negative prefilter before invoking @babel/parser on a test file:
// A file can only import/export/require a *.test* module if an import/from/require (or unicode-escaped
// require identifier) is followed by a string or template literal containing `.test` or a backslash escape
// (e.g. `\u002e`, `\x2e`, `\.`, line continuations).
const MAY_HAVE_TEST_IMPORT =
  /(?:(?:^|[^\w$])(?:from|import|require)\b|\\u(?:[0-9a-fA-F]{4}|\{[0-9a-fA-F]+\})[\w$]*)(?:[\s(]|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*(?:"[^"\\\r\n]*(?:\.test|\\)|'[^'\\\r\n]*(?:\.test|\\)|`[^`\\]*(?:\.test|\\))/;

function checkTestImports(file: string, source: string): GuardrailFinding[] {
  if (!MAY_HAVE_TEST_IMPORT.test(source)) return [];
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

export function scanRepoSrc(repoRoot: string, opts: { todayIso?: string; ceiling?: Readonly<Record<string, number>> } = {}): GuardrailFinding[] {
  const srcDir = join(repoRoot, "src");
  const findings: GuardrailFinding[] = scanEnvClassification(sourceFilesAt(repoRoot, "src", "scripts"), SHOP_ENV, DEPLOYMENT_ENV);
  if (findings.length) return findings;
  for (const full of walkTs(srcDir)) {
    const rel = relative(repoRoot, full);
    findings.push(...scanSourceText(rel, readFileSync(full, "utf8"), opts));
  }
  for (const path of globSync(DEFAULT_PATTERNS, { cwd: repoRoot }).sort()) {
    findings.push(...scanSourceText(path, readFileSync(join(repoRoot, path), "utf8"), opts));
  }
  return findings;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const findings =
    args.length > 0
      ? args.flatMap((file) => scanSourceText(file, readFileSync(file, "utf8"), { ceiling: {} }))
      : scanRepoSrc(repoRoot);
  if (findings.length > 0) {
    for (const f of findings) {
      console.error(`${f.file}:${f.line} [${f.rule}] ${f.message}`);
    }
    console.error(`check-repo-guardrails: ${findings.length} violation(s)`);
    process.exit(1);
  }
  console.log("check-repo-guardrails: 0 violation(s)");
}
