import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { parse as parseTypeScript } from "@babel/parser";
import type { parseExpression } from "@babel/parser";
import { Kind, parse, Source, visit } from "graphql";
import type { DocumentNode } from "graphql";
import { parse as parseToml } from "smol-toml";

export type AppDocument = { path: string; ast: DocumentNode; dynamic: boolean };
export type AppScan = {
  requiredScopes: string[];
  optionalScopes: string[];
  /** One entry per subscription topic. `filter` is the optional Shopify webhook filter expression evaluated at delivery time. */
  topics: { topic: string; filter?: string }[];
  documents: AppDocument[];
  diagnostics: string[];
};

const scopeName = /^[a-z][a-z0-9_]*$/;
// Shopify spells topics `orders/paid` and, for newer ones, `customer.tags_added`.
const webhookName = /^[a-z][a-z0-9_]*(?:[/.][a-z][a-z0-9_]*)+$/;
const ignored = new Set(["node_modules", "dist", "build", "coverage"]);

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
  return { requiredScopes, optionalScopes, topics };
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

  function walk(value: unknown) {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (!value || typeof value !== "object" || !("type" in value)) return;
    const node = value as ReturnType<typeof parseExpression>;
    if (node.type === "TaggedTemplateExpression" && node.tag.type === "Identifier" && /^(?:gql|graphql)$/i.test(node.tag.name)) {
      candidate(node.quasi.quasis.map((part) => part.value.cooked ?? part.value.raw).join("\n"), node.loc?.start.line ?? 1, node.quasi.expressions.length > 0, true);
      node.quasi.expressions.forEach(walk);
      return;
    }
    if (node.type === "TemplateLiteral") {
      candidate(node.quasis.map((part) => part.value.cooked ?? part.value.raw).join("\n"), node.loc?.start.line ?? 1, node.expressions.length > 0);
    } else if (node.type === "StringLiteral") {
      candidate(node.value, node.loc?.start.line ?? 1);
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

export function scanApp(dir: string): AppScan {
  const scan: AppScan = { ...configFrom(dir), documents: [], diagnostics: [] };
  for (const file of sourceFiles(dir)) {
    const code = readFileSync(file, "utf8");
    const path = relative(dir, file);
    if (/\.(?:graphql|gql)$/.test(file)) addDocument(scan, path, code);
    else scanTypeScript(path, code, scan);
  }
  return scan;
}
