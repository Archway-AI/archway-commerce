// Shopify Admin GraphQL `query:` search syntax parser and evaluator.
// Supports: bare terms, "quoted terms", prefix wildcards (foo*), field:value, field:"quoted",
// comparisons (>, >=, <, <=), negation (-field:value, NOT expr), implicit/explicit AND, OR, and parentheses.
import { GraphQLError } from "graphql";
import { legacyIdFromString, parseAdminGid } from "./gids.ts";

export type CompareOp = "=" | ">" | ">=" | "<" | "<=";

export type SearchExpr =
  | { kind: "term"; value: string; prefix: boolean }
  | { kind: "field"; field: string; op: CompareOp; value: string; prefix: boolean }
  | { kind: "not"; expr: SearchExpr }
  | { kind: "and"; left: SearchExpr; right: SearchExpr }
  | { kind: "or"; left: SearchExpr; right: SearchExpr };

const MAX_QUERY_LEN = 1000;
const MAX_TOKENS = 128;

type Token =
  | { kind: "LPAREN" }
  | { kind: "RPAREN" }
  | { kind: "MINUS" }
  | { kind: "AND" }
  | { kind: "OR" }
  | { kind: "NOT" }
  | { kind: "FIELD"; field: string; op: CompareOp; value: string; prefix: boolean }
  | { kind: "TERM"; value: string; prefix: boolean };

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = input.length;

  const readQuoted = (quote: string): { value: string; prefix: boolean } => {
    i++; // opening quote
    let out = "";
    while (i < n && input[i] !== quote) {
      if (input[i] === "\\" && i + 1 < n) {
        out += input[i + 1];
        i += 2;
      } else {
        out += input[i++];
      }
    }
    if (i < n && input[i] === quote) i++;
    let prefix = false;
    if (i < n && input[i] === "*") { prefix = true; i++; }
    return { value: out, prefix };
  };

  const readBare = (): { value: string; prefix: boolean } => {
    let out = "";
    while (i < n && !/[\s()]/.test(input[i])) {
      if (input[i] === "\\" && i + 1 < n) {
        out += input[i + 1];
        i += 2;
      } else {
        out += input[i++];
      }
    }
    let prefix = false;
    if (out.endsWith("*") && out.length > 1) {
      prefix = true;
      out = out.slice(0, -1);
    }
    return { value: out, prefix };
  };

  while (i < n) {
    while (i < n && /\s/.test(input[i])) i++;
    if (i >= n) break;
    if (tokens.length >= MAX_TOKENS) {
      throw new GraphQLError("Search query has too many terms.", { extensions: { code: "BAD_USER_INPUT" } });
    }
    const ch = input[i];
    if (ch === "(") { tokens.push({ kind: "LPAREN" }); i++; continue; }
    if (ch === ")") { tokens.push({ kind: "RPAREN" }); i++; continue; }
    if (ch === "-" && i + 1 < n && !/\s/.test(input[i + 1])) {
      tokens.push({ kind: "MINUS" });
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = readQuoted(ch);
      tokens.push({ kind: "TERM", value: q.value, prefix: q.prefix });
      continue;
    }

    // Check for field:value (identifier followed immediately by ':').
    const fieldMatch = /^([A-Za-z_][A-Za-z0-9_.-]*):/.exec(input.slice(i));
    if (fieldMatch) {
      const field = fieldMatch[1].toLowerCase();
      i += fieldMatch[0].length;
      let op: CompareOp = "=";
      if (input.startsWith(">=", i)) { op = ">="; i += 2; }
      else if (input.startsWith("<=", i)) { op = "<="; i += 2; }
      else if (input[i] === ">") { op = ">"; i += 1; }
      else if (input[i] === "<") { op = "<"; i += 1; }
      let val: { value: string; prefix: boolean };
      if (i < n && (input[i] === '"' || input[i] === "'")) val = readQuoted(input[i]);
      else val = readBare();
      tokens.push({ kind: "FIELD", field, op, value: val.value, prefix: val.prefix });
      continue;
    }

    const bare = readBare();
    if (!bare.prefix && bare.value === "AND") { tokens.push({ kind: "AND" }); continue; }
    if (!bare.prefix && bare.value === "OR") { tokens.push({ kind: "OR" }); continue; }
    if (!bare.prefix && bare.value === "NOT") { tokens.push({ kind: "NOT" }); continue; }
    if (bare.value) tokens.push({ kind: "TERM", value: bare.value, prefix: bare.prefix });
  }
  return tokens;
}

/** Parses a Shopify search query string into an AST, or returns null when empty. */
export function parseSearchQuery(raw: string | null | undefined): SearchExpr | null {
  if (!raw || !raw.trim()) return null;
  if (raw.length > MAX_QUERY_LEN || raw.includes("\0")) {
    throw new GraphQLError(`Search query must be at most ${MAX_QUERY_LEN} characters and contain no NUL.`, {
      extensions: { code: "BAD_USER_INPUT" },
    });
  }
  const tokens = tokenize(raw);
  if (!tokens.length) return null;
  let pos = 0;

  const peek = (): Token | undefined => tokens[pos];
  const next = (): Token | undefined => tokens[pos++];

  const parseOr = (): SearchExpr | null => {
    let left = parseAnd();
    while (left && peek()?.kind === "OR") {
      next();
      const right = parseAnd();
      if (!right) break;
      left = { kind: "or", left, right };
    }
    return left;
  };

  const parseAnd = (): SearchExpr | null => {
    let left = parseNot();
    while (left) {
      const t = peek();
      if (!t || t.kind === "OR" || t.kind === "RPAREN") break;
      if (t.kind === "AND") next();
      const right = parseNot();
      if (!right) break;
      left = { kind: "and", left, right };
    }
    return left;
  };

  const parseNot = (): SearchExpr | null => {
    const t = peek();
    if (t && (t.kind === "NOT" || t.kind === "MINUS")) {
      next();
      const inner = parseNot();
      return inner ? { kind: "not", expr: inner } : null;
    }
    return parsePrimary();
  };

  const parsePrimary = (): SearchExpr | null => {
    const t = peek();
    if (!t) return null;
    if (t.kind === "LPAREN") {
      next();
      const inner = parseOr();
      if (peek()?.kind === "RPAREN") next();
      return inner;
    }
    if (t.kind === "FIELD") {
      next();
      return { kind: "field", field: t.field, op: t.op, value: t.value, prefix: t.prefix };
    }
    if (t.kind === "TERM") {
      next();
      return { kind: "term", value: t.value, prefix: t.prefix };
    }
    // Stray operator/paren: consume and skip so queries degrade gracefully as Shopify does.
    next();
    return null;
  };

  return parseOr();
}

export function evalSearch<T>(
  expr: SearchExpr | null,
  item: T,
  matchField: (item: T, field: string, op: CompareOp, value: string, prefix: boolean) => boolean,
  matchTerm: (item: T, value: string, prefix: boolean) => boolean,
): boolean {
  if (!expr) return true;
  switch (expr.kind) {
    case "term": return matchTerm(item, expr.value, expr.prefix);
    case "field": return matchField(item, expr.field, expr.op, expr.value, expr.prefix);
    case "not": return !evalSearch(expr.expr, item, matchField, matchTerm);
    case "and": return evalSearch(expr.left, item, matchField, matchTerm) && evalSearch(expr.right, item, matchField, matchTerm);
    case "or": return evalSearch(expr.left, item, matchField, matchTerm) || evalSearch(expr.right, item, matchField, matchTerm);
  }
}

export function matchText(haystack: string | null | undefined, needle: string, prefix: boolean, exact = false): boolean {
  if (!haystack) return false;
  const h = haystack.toLowerCase();
  const n = needle.toLowerCase();
  if (prefix) return h.startsWith(n) || h.split(/\s+/).some((w) => w.startsWith(n));
  return exact ? h === n : h.includes(n);
}

export function matchTag(tags: readonly string[], needle: string, prefix: boolean): boolean {
  const n = needle.toLowerCase();
  return tags.some((t) => (prefix ? t.toLowerCase().startsWith(n) : t.toLowerCase() === n));
}

export function matchBool(actual: boolean, raw: string): boolean {
  const v = raw.toLowerCase();
  if (v === "true" || v === "1" || v === "yes") return actual === true;
  if (v === "false" || v === "0" || v === "no") return actual === false;
  return false;
}

export function matchNumber(actual: number | bigint | null | undefined, op: CompareOp, raw: string): boolean {
  if (actual == null) return false;
  const target = Number(raw);
  if (!Number.isFinite(target)) return false;
  const n = Number(actual);
  switch (op) {
    case "=": return n === target;
    case ">": return n > target;
    case ">=": return n >= target;
    case "<": return n < target;
    case "<=": return n <= target;
  }
}

export function matchDate(actual: Date | null | undefined, op: CompareOp, raw: string): boolean {
  if (!actual) return false;
  const bareDay = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  const start = new Date(bareDay ? `${raw}T00:00:00.000Z` : raw);
  const end = new Date(bareDay ? `${raw}T23:59:59.999Z` : raw);
  if (Number.isNaN(start.getTime())) return false;
  const t = actual.getTime();
  switch (op) {
    case "=": return bareDay ? t >= start.getTime() && t <= end.getTime() : t === start.getTime();
    case ">": return t > end.getTime();
    case ">=": return t >= start.getTime();
    case "<": return t < start.getTime();
    case "<=": return t <= end.getTime();
  }
}

/** Search accepts a bare ID or a GID for the resource being filtered. */
export function searchId(raw: string, type: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("gid://")) return trimmed;
  const parsed = parseAdminGid(trimmed);
  return parsed?.type === type ? parsed.id : "";
}

export function matchId(legacyId: bigint | string | null | undefined, uuid: string, raw: string, type: string, op: CompareOp = "="): boolean {
  const suffix = searchId(raw, type);
  if (op !== "=") {
    const target = legacyIdFromString(suffix);
    if (target === null || legacyId == null) return false;
    const actual = BigInt(legacyId);
    switch (op) {
      case ">": return actual > target;
      case ">=": return actual >= target;
      case "<": return actual < target;
      case "<=": return actual <= target;
    }
  }
  return (legacyId != null && String(legacyId) === suffix) || uuid.toLowerCase() === suffix.toLowerCase();
}
