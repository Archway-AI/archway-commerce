// Shopify's webhook `filter` (shopify.dev, "Filter webhook deliveries"): an expression in Shopify's search syntax that is evaluated against the
// rendered payload. It differs from the search of the Admin API in four ways, all kept here:
//   * a field must be named (a bare term matches nothing);
//   * `:` is equality, and it is case sensitive; a trailing `*` is a prefix; `field:*` is "the field is there";
//   * a field the payload does not have makes the condition false (so `-missing:*` is true);
//   * a path through an array of objects matches when any element does, and `tags` is the payload's one comma separated string.
// A filter with a syntax error is refused when the subscription is made; one that names a field no payload has is accepted and never delivers.
import { evalSearch, parseSearchQuery } from "../../admin-graphql/search.ts";
import type { CompareOp, SearchExpr } from "../../admin-graphql/search.ts";

export type ParsedFilter = { expr: SearchExpr; fields: string[] };

const fieldsOf = (expr: SearchExpr): string[] => {
  switch (expr.kind) {
    case "field": return [expr.field];
    case "term": return [];
    case "not": return fieldsOf(expr.expr);
    case "and": case "or": return [...fieldsOf(expr.left), ...fieldsOf(expr.right)];
  }
};

/** The parsed filter, or what is wrong with it. */
export function parseFilter(text: string): { filter: ParsedFilter } | { problem: string } {
  let depth = 0;
  let quoted: string | null = null;
  for (const ch of text) {
    if (quoted) { if (ch === quoted) quoted = null; continue; }
    if (ch === '"' || ch === "'") quoted = ch;
    else if (ch === "(") depth++;
    else if (ch === ")" && --depth < 0) return { problem: "filter has a closing parenthesis with no opening one" };
  }
  if (quoted) return { problem: "filter has a quote that is never closed" };
  if (depth !== 0) return { problem: "filter has an opening parenthesis that is never closed" };
  let expr: SearchExpr | null;
  try { expr = parseSearchQuery(text); } catch (e) { return { problem: (e as Error).message }; }
  if (!expr) return { problem: "filter is empty" };
  return { filter: { expr, fields: [...new Set(fieldsOf(expr))] } };
}

/** Every value a path reaches in a payload: arrays are walked, so `variants.price` collects each variant's price. */
function reach(value: unknown, path: string[]): unknown[] {
  if (Array.isArray(value)) return value.flatMap((v) => reach(v, path));
  if (!path.length) return value === null || value === undefined ? [] : [value];
  if (!value || typeof value !== "object") return [];
  // The parser lowercases field names, so a camelCase key (an Archway-shaped payload) is found by its lowercase spelling when no key matches exactly.
  const object = value as Record<string, unknown>;
  const key = path[0] in object ? path[0] : Object.keys(object).find((k) => k.toLowerCase() === path[0]);
  return key === undefined ? [] : reach(object[key], path.slice(1));
}

const compare = (actual: unknown, op: CompareOp, wanted: string, prefix: boolean): boolean => {
  // An id too large for a double is rendered as raw JSON (catalog.ts exactId); it is compared by its digits.
  if ((JSON as unknown as { isRawJSON(value: unknown): boolean }).isRawJSON(actual)) actual = (actual as { rawJSON: string }).rawJSON;
  if (wanted === "*" && op === "=") return true;
  if (op === "=") {
    const text = typeof actual === "string" ? actual : typeof actual === "number" || typeof actual === "boolean" ? String(actual) : null;
    if (text === null) return false;
    return prefix ? text.startsWith(wanted) : text === wanted;
  }
  const a = typeof actual === "number" ? actual : typeof actual === "string" && actual.trim() !== "" ? Number(actual) : NaN;
  const b = Number(wanted);
  if (Number.isFinite(a) && Number.isFinite(b)) return op === ">" ? a > b : op === ">=" ? a >= b : op === "<" ? a < b : a <= b;
  // Dates and other text compare as text (ISO 8601 sorts the way time does).
  if (typeof actual !== "string") return false;
  return op === ">" ? actual > wanted : op === ">=" ? actual >= wanted : op === "<" ? actual < wanted : actual <= wanted;
};

/** True when the payload passes the filter. */
export function passes(filter: ParsedFilter, payload: unknown): boolean {
  return evalSearch(
    filter.expr, payload,
    (item, field, op, value, prefix) => reach(item, field.split(".")).some((actual) => compare(actual, op, value, prefix)),
    () => false,
  );
}
