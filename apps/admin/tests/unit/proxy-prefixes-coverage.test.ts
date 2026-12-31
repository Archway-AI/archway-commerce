import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { ALLOWED_PREFIXES, proxyPathProblem } from "../../src/lib/proxy-prefixes.ts";

const ADMIN_DIR = path.resolve(import.meta.dirname, "../..");
const SRC_DIR = path.join(ADMIN_DIR, "src");
const SAMPLE_UUID = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const SAMPLE_DISPUTE_GID = "gid://shopify/ShopifyPaymentsDispute/12345";
const SAMPLE_CHANNEL_HANDLE = "online_store";

const PROXY_WRAPPERS = new Map<string, { methodMode: "arg1" | "opts"; defaultMethod: string }>([
  ["callAdminApi", { methodMode: "opts", defaultMethod: "GET" }],
  ["settingsWrite", { methodMode: "opts", defaultMethod: "POST" }],
  ["appRequest", { methodMode: "opts", defaultMethod: "GET" }],
  ["saveSettings", { methodMode: "arg1", defaultMethod: "POST" }],
  ["saveSettingsWithAnswer", { methodMode: "arg1", defaultMethod: "POST" }],
  ["saveVersioned", { methodMode: "arg1", defaultMethod: "POST" }],
]);

type DiscoveredCall = {
  file: string;
  line: number;
  method: string;
  path: string;
  segments: string[];
};

function walkSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walkSourceFiles(full));
    } else if (/\.(?:ts|tsx)$/.test(entry) && !/\.test\.(?:ts|tsx)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

function collectStringConstants(sf: ts.SourceFile): Map<string, string> {
  const constants = new Map<string, string>();
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (ts.isStringLiteral(node.initializer) || ts.isNoSubstitutionTemplateLiteral(node.initializer)) {
        constants.set(node.name.text, node.initializer.text);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return constants;
}

function sampleForPlaceholder(prefixBefore: string, exprText: string): string {
  if (/finance\/disputes\/$/.test(prefixBefore)) return SAMPLE_DISPUTE_GID;
  if (/channels\/$/.test(prefixBefore)) return SAMPLE_CHANNEL_HANDLE;
  if (/settings-pages\/$/.test(prefixBefore)) return "email";
  if (/export\.csv$/.test(exprText)) return "orders";
  if (/\baction\b/i.test(exprText) && /locations\/[^/]+\/$/.test(prefixBefore)) return "activate";
  if (/\baction\b/i.test(exprText) && /shipping\/managed\/$/.test(prefixBefore)) return "enable";
  return SAMPLE_UUID;
}

/** Expands an AST expression into zero or more concrete string variants (handling ternaries, templates, `+`, and known consts). */
function resolveExprStrings(expr: ts.Expression, sf: ts.SourceFile, constants: ReadonlyMap<string, string>): string[] {
  if (ts.isParenthesizedExpression(expr)) return resolveExprStrings(expr.expression, sf, constants);
  if (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr) || ts.isNonNullExpression(expr)) {
    return resolveExprStrings(expr.expression, sf, constants);
  }
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return [expr.text];
  if (ts.isIdentifier(expr)) {
    const val = constants.get(expr.text);
    return val !== undefined ? [val] : [];
  }
  if (ts.isConditionalExpression(expr)) {
    return [
      ...resolveExprStrings(expr.whenTrue, sf, constants),
      ...resolveExprStrings(expr.whenFalse, sf, constants),
    ];
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const lefts = resolveExprStrings(expr.left, sf, constants);
    const rights = resolveExprStrings(expr.right, sf, constants);
    if (lefts.length === 0) return [];
    if (rights.length === 0) return lefts.map((l) => `${l}${SAMPLE_UUID}`);
    return lefts.flatMap((l) => rights.map((r) => `${l}${r}`));
  }
  if (ts.isTemplateExpression(expr)) {
    const head = expr.head.text;
    // Skip dynamic templates whose prefix is empty or stops right at "/api/admin" (generic wrappers).
    if (head === "" || head === "/" || head === "/api/admin" || head === "/api/admin/") return [];
    let variants = [head];
    for (const span of expr.templateSpans) {
      const exprText = span.expression.getText(sf);
      const literal = span.literal.text;
      const next: string[] = [];
      for (const acc of variants) {
        // Query-string interpolation: ignore query values.
        if (acc.includes("?")) {
          next.push(acc + literal);
          continue;
        }
        const resolved = resolveExprStrings(span.expression, sf, constants);
        if (resolved.length > 0) {
          for (const piece of resolved) next.push(acc + piece + literal);
        } else {
          next.push(acc + sampleForPlaceholder(acc, exprText) + literal);
        }
      }
      variants = next;
    }
    return variants;
  }
  return [];
}

function extractMethodFromOptions(arg: ts.Expression | undefined, sf: ts.SourceFile, constants: ReadonlyMap<string, string>, fallback: string): string[] {
  if (!arg) return [fallback];
  if (ts.isObjectLiteralExpression(arg)) {
    for (const prop of arg.properties) {
      if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === "method") {
        const vals = resolveExprStrings(prop.initializer, sf, constants)
          .map((m) => m.toUpperCase())
          .filter((m) => ["GET", "POST", "PUT", "PATCH", "DELETE"].includes(m));
        if (vals.length > 0) return vals;
      }
    }
  }
  return [fallback];
}

function parseProxySegments(rawPath: string, requireApiAdminPrefix: boolean): string[] | null {
  let cleaned = rawPath.trim();
  if (requireApiAdminPrefix) {
    if (!cleaned.startsWith("/api/admin/")) return null;
    cleaned = cleaned.slice("/api/admin/".length);
  } else {
    if (cleaned.startsWith("/api/admin/")) cleaned = cleaned.slice("/api/admin/".length);
    else if (cleaned.startsWith("/")) cleaned = cleaned.slice(1);
    else return null;
  }
  const withoutQuery = cleaned.split("?")[0]?.split("#")[0] ?? "";
  const segments = withoutQuery.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  // Ignore unexpanded placeholders in the very first segment (generic route builders).
  if (segments[0] === SAMPLE_UUID) return null;
  return segments;
}

const RELEVANT_FILE = /\/api\/admin\/|\b(?:callAdminApi|settingsWrite|appRequest|saveSettings|saveSettingsWithAnswer|saveVersioned|useSettingsWrite)\b/;

function scanFileForAdminProxyCalls(fullPath: string): DiscoveredCall[] {
  const rel = path.relative(SRC_DIR, fullPath).replace(/\\/g, "/");
  if (rel.startsWith("app/api/") || rel === "lib/proxy-prefixes.ts") return [];

  const text = readFileSync(fullPath, "utf8");
  if (!RELEVANT_FILE.test(text)) return [];
  const sf = ts.createSourceFile(fullPath, text, ts.ScriptTarget.Latest, true, fullPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const constants = collectStringConstants(sf);
  const importsUseSettingsWrite = /\buseSettingsWrite\b/.test(text);
  const found: DiscoveredCall[] = [];
  const seen = new Set<string>();

  function record(node: ts.Node, method: string, segments: string[]) {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const joined = segments.join("/");
    const key = `${line}:${method}:${joined}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ file: rel, line, method, path: `/${joined}`, segments });
  }

  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const calleeName = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : null;

      // 1. Wrapper calls: callAdminApi, settingsWrite, saveSettings*, saveVersioned, appRequest, useSettingsWrite().run
      const wrapperSpec =
        calleeName && PROXY_WRAPPERS.has(calleeName)
          ? PROXY_WRAPPERS.get(calleeName)!
          : importsUseSettingsWrite && calleeName === "run"
            ? { methodMode: "opts" as const, defaultMethod: "POST" }
            : null;

      if (wrapperSpec && node.arguments.length >= 1) {
        const pathArg = node.arguments[0]!;
        const paths = resolveExprStrings(pathArg, sf, constants);
        const methods =
          wrapperSpec.methodMode === "arg1" && node.arguments[1]
            ? resolveExprStrings(node.arguments[1], sf, constants)
                .map((m) => m.toUpperCase())
                .filter((m) => ["GET", "POST", "PUT", "PATCH", "DELETE"].includes(m))
            : extractMethodFromOptions(node.arguments[1], sf, constants, wrapperSpec.defaultMethod);
        const effectiveMethods = methods.length > 0 ? methods : [wrapperSpec.defaultMethod];
        for (const p of paths) {
          const segments = parseProxySegments(p, false);
          if (!segments) continue;
          for (const method of effectiveMethods) record(node, method, segments);
        }
      }

      // 2. Direct fetch("/api/admin/...", opts) or send("/api/admin/...", method | opts)
      if ((calleeName === "fetch" || calleeName === "send" || calleeName === "safeJson") && node.arguments.length >= 1) {
        const paths = resolveExprStrings(node.arguments[0]!, sf, constants);
        let methods = ["GET"];
        if (node.arguments[1]) {
          if (ts.isStringLiteral(node.arguments[1]) || ts.isNoSubstitutionTemplateLiteral(node.arguments[1])) {
            methods = [node.arguments[1].text.toUpperCase()];
          } else {
            methods = extractMethodFromOptions(node.arguments[1], sf, constants, "GET");
          }
        }
        for (const p of paths) {
          const segments = parseProxySegments(p, true);
          if (!segments) continue;
          for (const method of methods) record(node, method, segments);
        }
      }
    }

    // 3. Direct /api/admin/... href or constant string references (e.g. CSV export links)
    if (ts.isJsxAttribute(node) && node.name.getText(sf) === "href" && node.initializer) {
      const expr = ts.isJsxExpression(node.initializer) ? node.initializer.expression : node.initializer;
      if (expr) {
        for (const p of resolveExprStrings(expr as ts.Expression, sf, constants)) {
          const segments = parseProxySegments(p, true);
          if (segments) record(node, "GET", segments);
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return found;
}

describe("admin proxy prefix coverage regression gate", () => {
  it("allows every client-side /api/admin/... call in apps/admin/src for an owner", { timeout: 15_000 }, () => {
    const files = walkSourceFiles(SRC_DIR);
    const calls = files.flatMap(scanFileForAdminProxyCalls);
    expect(calls.length).toBeGreaterThan(80);
    // Sanity check that the scanner actually extracts both direct fetch() calls and wrapper calls.
    expect(calls.some((c) => c.method === "PATCH" && c.path === "/privacy-settings")).toBe(true);
    expect(calls.some((c) => c.method === "GET" && c.path === `/markets/${SAMPLE_UUID}/catalog`)).toBe(true);
    expect(calls.some((c) => c.method === "PUT" && c.path === `/markets/${SAMPLE_UUID}/catalog`)).toBe(true);
    expect(calls.some((c) => c.method === "GET" && c.path === `/markets/${SAMPLE_UUID}/prices`)).toBe(true);
    expect(calls.some((c) => c.method === "PUT" && c.path === `/markets/${SAMPLE_UUID}/prices`)).toBe(true);
    expect(calls.some((c) => c.method === "POST" && c.path === `/markets/${SAMPLE_UUID}/prices/delete`)).toBe(true);

    const failures: string[] = [];
    for (const call of calls) {
      const problem = proxyPathProblem(call.segments, call.method, "owner");
      if (problem) {
        failures.push(`${call.file}:${call.line} -> ${call.method} /api/admin${call.path} (${problem.status}: ${problem.error})`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("allows privacy-settings, functions, bundles, and market catalog/price routes with proper role boundaries", () => {
    expect(ALLOWED_PREFIXES.has("privacy-settings")).toBe(true);
    expect(ALLOWED_PREFIXES.has("functions")).toBe(true);
    expect(ALLOWED_PREFIXES.has("bundles")).toBe(true);

    // privacy-settings & functions are people-only
    for (const prefix of ["privacy-settings", "functions"]) {
      expect(proxyPathProblem([prefix], "GET", "owner")).toBeNull();
      expect(proxyPathProblem([prefix], "PATCH", "owner")).toBeNull();
      expect(proxyPathProblem([prefix], "PATCH", "staff")).toBeNull();
      expect(proxyPathProblem([prefix], "PATCH", "agent")?.status).toBe(403);
    }

    // bundles is allowed through the proxy (engine governs agent writes)
    expect(proxyPathProblem(["bundles"], "GET", "owner")).toBeNull();
    expect(proxyPathProblem(["bundles"], "POST", "owner")).toBeNull();
    expect(proxyPathProblem(["bundles"], "GET", "agent")).toBeNull();

    // market catalog & fixed-price dialog routes
    const marketRoutes: [string, string[]][] = [
      ["GET", ["markets", SAMPLE_UUID, "catalog"]],
      ["PUT", ["markets", SAMPLE_UUID, "catalog"]],
      ["GET", ["markets", SAMPLE_UUID, "prices"]],
      ["PUT", ["markets", SAMPLE_UUID, "prices"]],
      ["POST", ["markets", SAMPLE_UUID, "prices", "delete"]],
    ];
    for (const [method, segs] of marketRoutes) {
      expect(proxyPathProblem(segs, method, "owner"), `${method} ${segs.join("/")}`).toBeNull();
      expect(proxyPathProblem(segs, method, "staff"), `${method} ${segs.join("/")}`).toBeNull();
      expect(proxyPathProblem(segs, method, "agent")?.status, `${method} ${segs.join("/")} agent`).toBe(403);
    }
  });

  it("keeps ALLOWED_PREFIXES free of duplicate entries in source", () => {
    const src = readFileSync(path.join(SRC_DIR, "lib/proxy-prefixes.ts"), "utf8");
    const block = /ALLOWED_PREFIXES[^[]*\[([\s\S]*?)\]/.exec(src)?.[1] ?? "";
    const entries = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
    expect(entries.length).toBeGreaterThan(20);
    expect(new Set(entries).size).toBe(entries.length);
  });
});
