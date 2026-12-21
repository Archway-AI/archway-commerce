// Static analysis of Shopify Liquid. The liquidjs tokenizer splits a file into tags, outputs and text without registering or running any
// tag, so Shopify-only tags such as `{% schema %}`, `{% form %}` and `{% section %}` are read as plain tokens and nothing in the theme executes.
import { TokenKind, Tokenizer } from "liquidjs";
import type { TagToken, TopLevelToken } from "liquidjs";

export type ManualCode =
  | "ajax_cart" | "app_block" | "checkout_liquid" | "complex_filter" | "content_for_header" | "customer_address_form"
  | "dynamic_render" | "form" | "paginate" | "parse_error" | "predictive_search" | "raw_liquid_setting" | "schema_error";

export type ManualItem = { code: ManualCode; path: string; line: number; detail: string };
export type Reference = { kind: "include" | "render" | "section" | "sections"; target: string; line: number };
export type ObjectAccess = { path: string; line: number };
export type MetafieldRef = { owner: string; namespace: string; key: string; line: number };
export type SchemaSetting = { id: string; type: string; label: string | null; line: number };
export type SchemaBlock = { type: string; name: string | null; settings: SchemaSetting[]; line: number };
export type SectionSchema = { name: string | null; line: number; settings: SchemaSetting[]; blocks: SchemaBlock[]; presets: string[] };

export type LiquidAnalysis = {
  path: string;
  schema: SectionSchema | null;
  objects: ObjectAccess[];
  metafields: MetafieldRef[];
  references: Reference[];
  manual: ManualItem[];
};

/** Filters with a direct equivalent in a React storefront (formatting, URLs, string and array helpers). Any other filter needs a person to look. */
export const SIMPLE_FILTERS: ReadonlySet<string> = new Set([
  "abs", "append", "asset_url", "at_least", "at_most", "capitalize", "ceil", "compact", "concat", "date", "default", "divided_by", "downcase",
  "escape", "escape_once", "file_url", "first", "floor", "handle", "handleize", "image_tag", "image_url", "img_url", "join", "json", "last",
  "link_to", "lstrip", "map", "minus", "modulo", "money", "money_with_currency", "money_without_currency", "money_without_trailing_zeros",
  "newline_to_br", "pluralize", "plus", "prepend", "remove", "remove_first", "replace", "replace_first", "reverse", "round", "rstrip", "size",
  "slice", "sort", "sort_natural", "split", "strip", "strip_html", "strip_newlines", "t", "times", "truncate", "truncatewords", "uniq",
  "upcase", "url", "url_decode", "url_encode", "url_escape", "where", "within",
]);
/** A chain this long is logic, not formatting. */
const MAX_SIMPLE_CHAIN = 3;

const ROOTS = "all_products|article|blog|block|cart|collection|collections|customer|localization|page|predictive_search|product|recommendations|request|routes|search|section|settings|shop";
const OBJECT = new RegExp(`(?<![\\w.\\]-])(${ROOTS})((?:\\.[A-Za-z_][\\w-]*)*)`, "g");
const METAFIELD = /(?<![\w.\]-])([a-z_]+)\.metafields\.([A-Za-z_][\w-]*)\.([A-Za-z_][\w-]*)/g;
const MAX_OBJECT_SEGMENTS = 4;
/** Tags whose body is not Liquid to analyse, by their closing tag. A Map, so a tag named after an Object.prototype member never matches. */
const OPAQUE: ReadonlyMap<string, string> = new Map([
  ["comment", "endcomment"], ["doc", "enddoc"], ["javascript", "endjavascript"], ["raw", "endraw"], ["schema", "endschema"], ["stylesheet", "endstylesheet"],
]);

export function lineAt(text: string): (offset: number) => number {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

/** Rewrites `x["key"]` as `x.key`, then blanks remaining string literals so their contents never look like code. */
function normalize(expression: string): string {
  return expression.replace(/\[\s*(['"])([A-Za-z_][\w-]*)\1\s*\]/g, ".$2").replace(/(['"])(?:(?!\1).)*\1/gs, '""');
}

function firstString(args: string): string | null {
  const match = /^\s*(['"])([^'"]*)\1/.exec(args);
  return match ? match[2]! : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

const KEY_VALUE = /"(id|type)"\s*:\s*"((?:[^"\\\r\n]|\\.)*)"/g;

/**
 * One pass over the schema source: the line of the first `"id": "<value>"` and `"type": "<value>"` for each value, so citing every setting
 * and block costs a map lookup instead of a rescan of the schema.
 */
function keyLines(text: string, begin: number, end: number, line: (n: number) => number): (key: "id" | "type", value: string) => number | undefined {
  const first = new Map<string, number>();
  for (const match of text.slice(begin, end).matchAll(KEY_VALUE)) {
    let value: unknown;
    try {
      value = JSON.parse(`"${match[2]!}"`);
    } catch {
      continue;
    }
    const id = `${match[1]}\u0000${value as string}`;
    if (!first.has(id)) first.set(id, line(begin + match.index));
  }
  return (key, value) => first.get(`${key}\u0000${value}`);
}

function parseSchema(path: string, text: string, begin: number, end: number, line: (n: number) => number, manual: ManualItem[]): SectionSchema | null {
  const schemaLine = line(begin);
  let json: unknown;
  try {
    json = JSON.parse(text.slice(begin, end));
  } catch {
    manual.push({ code: "schema_error", path, line: schemaLine, detail: "The {% schema %} block is not valid JSON" });
    return null;
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    manual.push({ code: "schema_error", path, line: schemaLine, detail: "The {% schema %} block is not a JSON object" });
    return null;
  }
  const schema = json as Record<string, unknown>;
  const lineOf = keyLines(text, begin, end, line);
  const settings = (list: unknown): SchemaSetting[] => (Array.isArray(list) ? list : []).flatMap((entry) => {
    const s = entry as Record<string, unknown>;
    const id = str(s?.id);
    const type = str(s?.type);
    if (!id || !type) return [];
    const settingLine = lineOf("id", id) ?? schemaLine;
    if (type === "liquid" || type === "html") {
      manual.push({ code: "raw_liquid_setting", path, line: settingLine, detail: `Setting ${JSON.stringify(id)} holds merchant-entered ${type}` });
    }
    return [{ id, type, label: str(s.label), line: settingLine }];
  });
  const blocks = (Array.isArray(schema.blocks) ? schema.blocks : []).flatMap((entry): SchemaBlock[] => {
    const b = entry as Record<string, unknown>;
    const type = str(b?.type);
    if (!type) return [];
    const blockLine = lineOf("type", type) ?? schemaLine;
    if (type === "@app") manual.push({ code: "app_block", path, line: blockLine, detail: "The section accepts Shopify app blocks (@app)" });
    return [{ type, name: str(b.name), settings: settings(b.settings), line: blockLine }];
  });
  const presets = (Array.isArray(schema.presets) ? schema.presets : []).flatMap((p) => str((p as Record<string, unknown>)?.name) ?? []);
  return { name: str(schema.name), line: schemaLine, settings: settings(schema.settings), blocks, presets };
}

export function analyzeLiquid(path: string, text: string): LiquidAnalysis {
  const line = lineAt(text);
  const result: LiquidAnalysis = { path, schema: null, objects: [], metafields: [], references: [], manual: [] };
  const { manual } = result;
  const seenObjects = new Set<string>();
  const seenMetafields = new Set<string>();

  if (path === "layout/checkout.liquid" || path === "templates/checkout.liquid") {
    manual.push({ code: "checkout_liquid", path, line: 1, detail: "checkout.liquid customisations do not carry over; use the Archway checkout theme" });
  }
  for (const match of text.matchAll(/shopify:\/\/apps\/[^\s"'<>]*/g)) {
    manual.push({ code: "app_block", path, line: line(match.index), detail: `Shopify app reference ${JSON.stringify(match[0])}` });
  }

  const expression = (raw: string, at: number) => {
    const code = normalize(raw);
    for (const match of code.matchAll(OBJECT)) {
      const segments = (match[1]! + match[2]!).split(".").slice(0, MAX_OBJECT_SEGMENTS).join(".");
      if (!seenObjects.has(segments)) {
        seenObjects.add(segments);
        result.objects.push({ path: segments, line: at });
      }
      if (match[1] === "predictive_search" || segments === "routes.predictive_search_url") {
        manual.push({ code: "predictive_search", path, line: at, detail: `Uses ${segments}` });
      }
    }
    for (const match of code.matchAll(METAFIELD)) {
      const id = `${match[1]}.${match[2]}.${match[3]}`;
      if (seenMetafields.has(id)) continue;
      seenMetafields.add(id);
      result.metafields.push({ owner: match[1]!, namespace: match[2]!, key: match[3]!, line: at });
    }
    if (/(?<![\w.])content_for_header\b/.test(code)) {
      manual.push({ code: "content_for_header", path, line: at, detail: "content_for_header injects Shopify's own scripts" });
    }
    const filters = code.split("|").slice(1).map((part) => /^\s*([A-Za-z_][\w]*)/.exec(part)?.[1]).filter((n): n is string => !!n);
    for (const name of filters) {
      if (!SIMPLE_FILTERS.has(name)) manual.push({ code: "complex_filter", path, line: at, detail: `Filter ${JSON.stringify(name)} has no direct storefront equivalent` });
    }
    if (filters.length > MAX_SIMPLE_CHAIN) manual.push({ code: "complex_filter", path, line: at, detail: `A chain of ${filters.length} filters` });
  };

  const tag = (name: string, args: string, at: number) => {
    switch (name) {
      case "render":
      case "include":
      case "section":
      case "sections": {
        const target = firstString(args);
        if (target === null) manual.push({ code: "dynamic_render", path, line: at, detail: `{% ${name} %} with a computed name` });
        else result.references.push({ kind: name, target, line: at });
        expression(args.replace(/^\s*(['"])[^'"]*\1/, ""), at);
        return;
      }
      case "form": {
        const type = firstString(args);
        manual.push(type === "customer_address"
          ? { code: "customer_address_form", path, line: at, detail: "{% form 'customer_address' %} posts to Shopify's customer address endpoint" }
          : { code: "form", path, line: at, detail: `{% form ${JSON.stringify(type ?? args.trim())} %} posts to a Shopify form endpoint` });
        expression(args, at);
        return;
      }
      case "paginate":
        manual.push({ code: "paginate", path, line: at, detail: "{% paginate %} uses Shopify's page-number pagination; Storefront GraphQL pages by cursor" });
        expression(args, at);
        return;
      case "echo":
        expression(args, at);
        return;
      default:
        expression(args, at);
    }
  };

  let tokens: TopLevelToken[];
  try {
    tokens = new Tokenizer(text).readTopLevelTokens();
  } catch (e) {
    manual.push({ code: "parse_error", path, line: 1, detail: `Liquid could not be tokenized: ${(e as Error).message.split("\n")[0]}` });
    return finish(result);
  }

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind === TokenKind.Output) {
      expression((token as TopLevelToken & { content: string }).content, line(token.begin));
      continue;
    }
    if (token.kind !== TokenKind.Tag) continue;
    const t = token as TagToken;
    const closing = OPAQUE.get(t.name);
    if (closing) {
      let j = i + 1;
      while (j < tokens.length && !(tokens[j]!.kind === TokenKind.Tag && (tokens[j] as TagToken).name === closing)) j++;
      if (t.name === "schema") {
        if (j >= tokens.length) manual.push({ code: "schema_error", path, line: line(t.begin), detail: "{% schema %} is never closed" });
        else if (result.schema) manual.push({ code: "schema_error", path, line: line(t.begin), detail: "A second {% schema %} block is ignored" });
        else result.schema = parseSchema(path, text, t.end, tokens[j]!.begin, line, manual);
      }
      i = j;
      continue;
    }
    if (t.name === "liquid") {
      // `{% liquid %}` holds one tag per line, without delimiters.
      const body = t.content.slice("liquid".length);
      const startLine = line(t.begin);
      body.split("\n").forEach((source, n) => {
        const m = /^\s*([a-z_]+)\b(.*)$/.exec(source);
        if (m && !m[1]!.startsWith("end")) tag(m[1]!, m[2]!, startLine + n);
      });
      continue;
    }
    tag(t.name, t.args, line(t.begin));
  }
  return finish(result);
}

/** Shopify's Ajax Cart API endpoints, called from theme JavaScript. Archway carts are Storefront GraphQL `cart*` mutations. */
const AJAX_CART = /(?<![\w-])\/?cart\/(add|change|clear|update)(?:\.js(?:on)?)?(?![\w/-])/g;

export function analyzeScript(path: string, text: string): ManualItem[] {
  const line = lineAt(text);
  const items: ManualItem[] = [];
  for (const match of text.matchAll(AJAX_CART)) {
    items.push({ code: "ajax_cart", path, line: line(match.index), detail: `Calls Shopify's Ajax Cart API ${JSON.stringify(match[0])}` });
  }
  return dedupe(items);
}

function dedupe(items: ManualItem[]): ManualItem[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const id = `${item.code}\u0000${item.line}\u0000${item.detail}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function finish(result: LiquidAnalysis): LiquidAnalysis {
  result.manual = dedupe(result.manual).sort((a, b) => a.line - b.line || cmp(a.code, b.code) || cmp(a.detail, b.detail));
  result.objects.sort((a, b) => cmp(a.path, b.path));
  result.metafields.sort((a, b) => cmp(`${a.owner}.${a.namespace}.${a.key}`, `${b.owner}.${b.namespace}.${b.key}`));
  result.references.sort((a, b) => a.line - b.line || cmp(a.kind, b.kind) || cmp(a.target, b.target));
  return result;
}

export const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
