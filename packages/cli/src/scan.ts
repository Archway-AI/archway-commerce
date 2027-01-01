import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { parse as parseTypeScript } from "@babel/parser";
import type { parseExpression } from "@babel/parser";
import { Kind, parse, Source, visit } from "graphql";
import type { DocumentNode } from "graphql";
import { parse as parseToml } from "smol-toml";

export type AppDocument = { path: string; ast: DocumentNode; dynamic: boolean };
export type RestAdminCall = { path: string; source: string };
export type AppBridgeUsage = { specifier: string; source: string };
export type AppExtension = { path: string; types: string[] };
export type AppScan = {
  requiredScopes: string[];
  optionalScopes: string[];
  /** One entry per subscription topic. `filter` is the optional Shopify webhook filter expression evaluated at delivery time. */
  topics: { topic: string; filter?: string }[];
  documents: AppDocument[];
  diagnostics: string[];
  embedded?: boolean;
  restAdminCalls?: RestAdminCall[];
  appBridgeUses?: AppBridgeUsage[];
  extensions?: AppExtension[];
};

const scopeName = /^[a-z][a-z0-9_]*$/;
// Shopify spells topics `orders/paid` and, for newer ones, `customer.tags_added`.
const webhookName = /^[a-z][a-z0-9_]*(?:[/.][a-z][a-z0-9_]*)+$/;
const ignored = new Set(["node_modules", "dist", "build", "coverage"]);
const restAdminPattern = /\/admin\/api\/[^/?#\s'"`]+\/([^\s?#"'`]+\.json)(?=$|[?#&\s'"`/])/gi;
const supportedRestJson = /^(?:graphql|shop|webhooks(?:\/(?:count|\d+|\$\{\.\.\.\}))?)\.json$/i;
const appBridgePackage = /^@shopify\/app-bridge(?:\/|-|$)/;
const appBridgeScript = /shopifycloud\/app-bridge\.js/i;

function table(value: unknown, name: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name} must be a TOML table`);
  return value as Record<string, unknown>;
}

function names(values: unknown, name: string, pattern: RegExp): string[] {
  if (values === undefined) return [];
  if (!Array.isArray(values) || values.some((entry) => typeof entry !== "string" || !pattern.test(entry))) {
    throw new Error(`${name} must contain valid names`);
  }
  return values;
}

function configFrom(dir: string) {
  let config: unknown;
  try {
    config = parseToml(readFileSync(join(dir, "shopify.app.toml"), "utf8"));
  } catch {
    throw new Error("Could not read shopify.app.toml as TOML");
  }
  const app = table(config, "shopify.app.toml");
  const scopes = table(app.access_scopes, "access_scopes");
  if (scopes.scopes !== undefined && typeof scopes.scopes !== "string") {
    throw new Error("access_scopes.scopes must be a comma-separated string");
  }
  const requiredScopes = names(scopes.scopes?.split(",").map((scope) => scope.trim()).filter(Boolean), "access_scopes.scopes", scopeName);
  const optionalScopes = names(scopes.optional_scopes, "access_scopes.optional_scopes", scopeName);
  const { subscriptions = [] } = table(app.webhooks, "webhooks");
  if (!Array.isArray(subscriptions)) throw new Error("webhooks.subscriptions must be an array of TOML tables");
  const topics = subscriptions.flatMap((entry) => {
    const subscription = table(entry, "webhook subscription");
    if (subscription.filter !== undefined && typeof subscription.filter !== "string") throw new Error("webhooks.subscriptions.filter must be a string");
    const filter = subscription.filter?.trim() || undefined;
    return [
      ...names(subscription.topics, "webhooks.subscriptions.topics", webhookName),
      ...names(subscription.compliance_topics, "webhooks.subscriptions.compliance_topics", webhookName),
    ].map((topic) => ({ topic, ...(filter ? { filter } : {}) }));
  });
  const embedded = app.embedded === true;
  return { requiredScopes, optionalScopes, topics, embedded };
}

function* sourceFiles(dir: string): Generator<string> {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith(".") || ignored.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (entry.isFile() && /\.(?:graphql|gql|[cm]?[jt]sx?)$/.test(entry.name) && !/\.d\.[cm]?ts$/.test(entry.name)) yield path;
  }
}

function scanTypeScript(path: string, code: string, scan: AppScan) {
  const isTs = /\.[cm]?tsx?$/.test(path);
  const plugins: Array<"typescript" | "jsx" | "decorators-legacy"> = [
    ...(isTs ? (["typescript"] as const) : []),
    ...(!isTs || path.endsWith("x") ? (["jsx"] as const) : []),
    "decorators-legacy",
  ];
  let ast: ReturnType<typeof parseTypeScript>;
  try {
    ast = parseTypeScript(code, {
      sourceType: "unambiguous",
      plugins,
      attachComment: false,
    });
  } catch {
    scan.diagnostics.push(`${path}: ${isTs ? "TypeScript" : "JavaScript"} could not be parsed`);
    return;
  }

  const candidate = (text: string, line: number, dynamic = false, tagged = false) => {
    const explicit = tagged || /^\s*#\s*graphql\b/i.test(text);
    const first = text.trimStart().replace(/^(?:\s*#[^\r\n]*(?:\r?\n|$))+/, "").trimStart();
    if (!explicit && !/^(?:(?:query|mutation|subscription|fragment)\b|\{\s*[_a-zA-Z])/.test(first)) return;
    addDocument(scan, `${path}:${line}`, text, dynamic, explicit);
  };

  const recordRestCalls = (text: string, line: number) => {
    for (const match of text.matchAll(restAdminPattern)) {
      if (supportedRestJson.test(match[1]!)) continue;
      const callPath = match[0];
      const list = (scan.restAdminCalls ??= []);
      if (!list.some((item) => item.path === callPath)) list.push({ path: callPath, source: `${path}:${line}` });
    }
    if (appBridgeScript.test(text)) {
      const list = (scan.appBridgeUses ??= []);
      if (!list.some((item) => item.specifier === "shopifycloud/app-bridge.js")) {
        list.push({ specifier: "shopifycloud/app-bridge.js", source: `${path}:${line}` });
      }
    }
  };

  const recordAppBridge = (specifier: string, line: number) => {
    if (!appBridgePackage.test(specifier)) return;
    const list = (scan.appBridgeUses ??= []);
    if (!list.some((item) => item.specifier === specifier)) list.push({ specifier, source: `${path}:${line}` });
  };

  function walk(value: unknown) {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (!value || typeof value !== "object" || !("type" in value)) return;
    const raw = value as { type: string; loc?: { start: { line: number } } | null; source?: { value?: unknown } | null };
    const line = raw.loc?.start.line ?? 1;
    if (
      (raw.type === "ImportDeclaration" || raw.type === "ExportNamedDeclaration" || raw.type === "ExportAllDeclaration")
      && typeof raw.source?.value === "string"
    ) {
      recordAppBridge(raw.source.value, line);
    }
    const node = value as ReturnType<typeof parseExpression>;
    if (
      node.type === "CallExpression"
      && ((node.callee.type === "Identifier" && node.callee.name === "require") || node.callee.type === "Import")
      && node.arguments[0]?.type === "StringLiteral"
    ) {
      recordAppBridge(node.arguments[0].value, line);
    }
    if (node.type === "TaggedTemplateExpression" && node.tag.type === "Identifier" && /^(?:gql|graphql)$/i.test(node.tag.name)) {
      candidate(node.quasi.quasis.map((part) => part.value.cooked ?? part.value.raw).join("\n"), line, node.quasi.expressions.length > 0, true);
      node.quasi.expressions.forEach(walk);
      return;
    }
    if (node.type === "TemplateLiteral") {
      const parts = node.quasis.map((part) => part.value.cooked ?? part.value.raw);
      candidate(parts.join("\n"), line, node.expressions.length > 0);
      recordRestCalls(parts.join("${...}"), line);
    } else if (node.type === "StringLiteral") {
      candidate(node.value, line);
      recordRestCalls(node.value, line);
    }
    Object.values(node).forEach(walk);
  }

  walk(ast.program);
}

function addDocument(scan: AppScan, path: string, text: string, dynamic = false, explicit = true) {
  let ast: DocumentNode;
  try {
    ast = parse(new Source(text, path), { maxTokens: 100_000 });
  } catch {
    if (explicit || dynamic) scan.diagnostics.push(`${path}: GraphQL document could not be parsed`);
    return;
  }
  if (ast.definitions.some((def) => def.kind === Kind.OPERATION_DEFINITION || def.kind === Kind.FRAGMENT_DEFINITION)) {
    scan.documents.push({ path, ast, dynamic });
  }
  visit(ast, {
    Field(field) {
      if (field.name.value !== "webhookSubscriptionCreate") return;
      const topic = field.arguments?.find((arg) => arg.name.value === "topic")?.value;
      if (topic?.kind !== Kind.ENUM) return;
      const input = field.arguments?.find((arg) => arg.name.value === "webhookSubscription")?.value;
      const filter = input?.kind === Kind.OBJECT ? input.fields.find((f) => f.name.value === "filter")?.value : undefined;
      scan.topics.push({ topic: topic.value, ...(filter?.kind === Kind.STRING && filter.value.trim() ? { filter: filter.value.trim() } : {}) });
    },
  });
}

function readExtensionTypes(filePath: string): string[] {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(readFileSync(filePath, "utf8")) as Record<string, unknown>;
  } catch {
    return [];
  }
  const types: string[] = [];
  if (typeof parsed.type === "string" && parsed.type.trim()) types.push(parsed.type.trim());
  if (Array.isArray(parsed.extensions)) {
    for (const item of parsed.extensions) {
      if (item && typeof item === "object" && typeof (item as Record<string, unknown>).type === "string") {
        const t = ((item as Record<string, unknown>).type as string).trim();
        if (t) types.push(t);
      }
    }
  }
  return [...new Set(types)];
}

function scanExtensions(root: string): AppExtension[] {
  const extRoot = join(root, "extensions");
  if (!existsSync(extRoot)) return [];
  const found: AppExtension[] = [];
  function walk(dir: string) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || ignored.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name === "shopify.extension.toml") {
        found.push({ path: relative(root, full).replaceAll("\\", "/"), types: readExtensionTypes(full) });
      }
    }
  }
  walk(extRoot);
  return found;
}

export function scanApp(dir: string): AppScan {
  const scan: AppScan = {
    ...configFrom(dir),
    documents: [],
    diagnostics: [],
    restAdminCalls: [],
    appBridgeUses: [],
    extensions: scanExtensions(dir),
  };
  for (const file of sourceFiles(dir)) {
    const code = readFileSync(file, "utf8");
    const path = relative(dir, file);
    if (/\.(?:graphql|gql)$/.test(file)) addDocument(scan, path, code);
    else scanTypeScript(path, code, scan);
  }
  return scan;
}
