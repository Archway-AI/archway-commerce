// The money-arithmetic ratchet (LEDGER-DESIGN section 8). Money arithmetic belongs in src/money/; this check lists every place outside it that
// does arithmetic on an amount, keeps today's list as a committed baseline, and fails when the list grows. Each reader moved onto the money
// module deletes entries; the baseline is empty when the move is done.
//
// What counts as arithmetic on an amount (+ - * / % ** and their compound assignments, in non-test files under src/, outside src/money/):
// - bigint: an operand is a bigint (the type checker decides; bigint is used only for money and a few legacy ids, db/schema.ts).
// - number-amount: an operand is an amount held as a number. That is a name that says minor units (fooMinor, foo_minor, minor, cents), or an
//   amount converted to a number: Number(x), parseInt, parseFloat or Math.round/floor/ceil/trunc/abs of a bigint or of such a name.
//   (A bigint-only check misses both.)
// - to-number: such a conversion on its own, outside arithmetic (const n = Number(o.totalMinor), unit_amount: Number(minor)): the number is
//   where an amount loses exactness, and the arithmetic done with it later no longer looks like an amount. Counted once when it is an
//   operand of arithmetic the number-amount rule already lists. Bigints named as ids or sizes (legacyId, sizeBytes) are not amounts.
// - scale: a power of ten (10 ** digits): minor and major units converted by hand, where the money module's toMinor/fromMinor belong.
// - sql: arithmetic in SQL text (sql`...` templates and string arguments of .query()) where an operand is a _minor column, a camelCase
//   fooMinor name, or an interpolated ${...} whose expression is such a name or a bigint: sql`${orders.capturedMinor} + ${amount}` included.
//   The same SQL rule runs on migrations db/*.sql numbered after the baseline's `dbAfter` (ledger migrations, named *ledger*, are allowed).
// - negate: unary minus on an amount, `-x` where x is a bigint (TypeScript), and `-x_minor` or `x_minor * -1` in SQL. Negating is how a reversal
//   is written, and it is arithmetic: a flipped sign moves money the other way. A constant (-1n) is not an amount.
// String concatenation (an operand that is a string) is not arithmetic.
//
// Usage: node scripts/check-money-arithmetic.ts            exit 0: no change from the baseline; 1: the list grew, or shrank and the
//                                                            baseline must be lowered; 2: the check could not run (refuses, never passes)
//        node scripts/check-money-arithmetic.ts --update   lowers the baseline to what is left; never adds an entry (exit 1 if any is new)
//        node scripts/check-money-arithmetic.ts --init     rewrites the baseline; keeps dbAfter, and refuses (exit 1) when any finding is new
//                                                            to its file (a snippet added, changed or moved in from another file) or any
//                                                            file's count for a rule grew, unless --force; in effect it accepts removals only
//        node scripts/check-money-arithmetic.ts --init --force   the only way to admit new arithmetic; moves dbAfter to the newest migration
//        --no-cache                                       scans the TypeScript even when the cache in node_modules/.cache matches every input
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { SyntaxKind } from "typescript/unstable/ast";
import type { Expression, Node, SourceFile } from "typescript/unstable/ast";
import {
  isAsExpression, isBigIntLiteral, isBinaryExpression, isCallExpression, isElementAccessExpression, isIdentifier, isNonNullExpression, isNoSubstitutionTemplateLiteral, isNumericLiteral,
  isParenthesizedExpression, isPrefixUnaryExpression, isPropertyAccessExpression, isSatisfiesExpression, isStringLiteral, isTaggedTemplateExpression,
  isTemplateExpression,
} from "typescript/unstable/ast/is";
import { API, TypeFlags } from "typescript/unstable/sync";
import type { Type } from "typescript/unstable/sync";

export type Rule = "bigint" | "number-amount" | "to-number" | "scale" | "sql" | "negate";
export type Finding = { file: string; line: number; rule: Rule; snippet: string };
export type Baseline = { dbAfter: string; findings: Record<string, Record<string, number>> };

const ARITHMETIC = new Set<SyntaxKind>([
  SyntaxKind.PlusToken, SyntaxKind.MinusToken, SyntaxKind.AsteriskToken, SyntaxKind.SlashToken, SyntaxKind.PercentToken, SyntaxKind.AsteriskAsteriskToken,
  SyntaxKind.PlusEqualsToken, SyntaxKind.MinusEqualsToken, SyntaxKind.AsteriskEqualsToken, SyntaxKind.SlashEqualsToken, SyntaxKind.PercentEqualsToken,
  SyntaxKind.AsteriskAsteriskEqualsToken,
]);
/** A name that says the value is minor units. */
export const MONEY_NAME = /(?:^|_)minor$|[a-z0-9]Minor$|^cents$|[a-z0-9]Cents$/;
/** A bigint name that says it is not an amount (Shopify legacy ids, sizes): its conversion to a number is not listed. */
const NOT_MONEY_NAME = /(?:^id|[a-z0-9]Id|_id|[a-z0-9]Bytes|_bytes)$/;
const TO_NUMBER = new Set(["Number", "parseInt", "parseFloat", "Math.round", "Math.floor", "Math.ceil", "Math.trunc", "Math.abs"]);
const MATH_TO_NUMBER = new Set(["round", "floor", "ceil", "trunc", "abs"]);
/** Files the check leaves alone, with the reason. */
const ALLOWED = [{ prefix: "src/money/", why: "the money module is where money arithmetic belongs" }];
const ALLOWED_DB = { pattern: /ledger/, why: "ledger SQL (LEDGER-DESIGN section 8)" };

const isTest = (path: string) => path.endsWith(".test.ts") || path.endsWith("test-support.ts");
const collapse = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 200);

function strip(e: Expression): Expression {
  for (;;) {
    if (isParenthesizedExpression(e) || isAsExpression(e) || isSatisfiesExpression(e) || isNonNullExpression(e)) e = e.expression;
    else return e;
  }
}
/** The last name of an identifier, a property access or an element access with a string key. */
function nameOf(e: Expression): string | null {
  const s = strip(e);
  if (isIdentifier(s)) return s.text;
  if (isPropertyAccessExpression(s)) return s.name.text;
  if (isElementAccessExpression(s) && isStringLiteral(s.argumentExpression)) return s.argumentExpression.text;
  return null;
}
const moneyNamed = (e: Expression) => MONEY_NAME.test(nameOf(e) ?? "");

/** Whether `callee` is written as one of TO_NUMBER. Only an identifier or a Math property access can be, so others skip getText. */
function toNumberCallee(callee: Expression, sf: SourceFile): boolean {
  if (isIdentifier(callee) ? !TO_NUMBER.has(callee.text) : !(isPropertyAccessExpression(callee) && MATH_TO_NUMBER.has(callee.name.text))) return false;
  return TO_NUMBER.has(callee.getText(sf));
}

/** Parentheses keep an expression's type, unlike the casts strip() also removes. */
function unparen(e: Expression): Expression {
  while (isParenthesizedExpression(e)) e = e.expression;
  return e;
}
/** An operand whose type is a string whatever surrounds it: arithmetic with it is concatenation. */
const stringOperand = (e: Expression) => { const u = unparen(e); return isStringLiteral(u) || isNoSubstitutionTemplateLiteral(u) || isTemplateExpression(u); };

/** Whether `node` is (inside conversions and parentheses) an operand of arithmetic, which the arithmetic rules judge. */
function inArithmetic(node: Node, sf: SourceFile): boolean {
  let up = node.parent;
  while (up && (isParenthesizedExpression(up) || isAsExpression(up) || isNonNullExpression(up) || (isCallExpression(up) && toNumberCallee(up.expression, sf)))) up = up.parent;
  return !!up && isBinaryExpression(up) && ARITHMETIC.has(up.operatorToken.kind);
}

/** The expressions an operand's verdict depends on: itself and, when it converts something to a number, what it converts. */
function converted(e: Expression, sf: SourceFile): Expression | null {
  const s = strip(e);
  if (isPrefixUnaryExpression(s) && s.operator === SyntaxKind.PlusToken) return s.operand as Expression;
  if (isCallExpression(s) && s.arguments.length && toNumberCallee(s.expression, sf)) return s.arguments[0];
  return null;
}

// ---- SQL text --------------------------------------------------------------------------------------------------------------------------

const SQL_KEYWORDS = new Set(["select", "where", "and", "or", "not", "when", "then", "else", "case", "by", "on", "in", "is", "as", "from", "set", "values",
  "returning", "between", "like", "ilike", "distinct", "return", "if", "into", "using", "join", "having", "with", "all", "any", "array", "check", "default"]);

type Token = { kind: "word" | "num" | "ph" | "op" | "open" | "close" | "other"; text: string; at: number };

function tokenize(sql: string): Token[] {
  const out: Token[] = [];
  const re = /(--[^\n]*|\/\*[\s\S]*?\*\/)|('(?:[^']|'')*')|("(?:[^"]|"")*")|(§\d+§)|([A-Za-z_][\w$]*(?:\.(?:[A-Za-z_][\w$]*|"(?:[^"]|"")*"))*)|(\$\d+|\d+(?:\.\d+)?)|(->>|->|#>>|#>|\|\||::|<=|>=|<>|!=|[-+*/%])|(\()|(\))|(\S)/g;
  for (const m of sql.matchAll(re)) {
    if (m[1] || m[2]) continue; // comments and string literals are not code
    const text = m[0];
    const kind = m[3] || m[5] ? "word" : m[4] ? "ph" : m[6] ? "num" : m[7] ? "op" : m[8] ? "open" : m[9] ? "close" : "other";
    out.push({ kind, text, at: m.index });
  }
  return out;
}

/** The operand that ends at token i (walking left) or starts at token i (walking right): [first, last] token indexes, or null. */
function operand(tokens: Token[], i: number, dir: -1 | 1): [number, number] | null {
  const t = tokens[i];
  if (!t) return null;
  if (dir === -1) {
    let end = i;
    while (end - 1 >= 0 && tokens[end - 1]?.text === "::") end -= 2; // x::bigint
    const last = tokens[end];
    if (!last) return null;
    if (last.kind === "close") {
      let depth = 0, j = end;
      for (; j >= 0; j--) { if (tokens[j].kind === "close") depth++; else if (tokens[j].kind === "open" && --depth === 0) break; }
      if (j < 0) return null;
      if (tokens[j - 1]?.kind === "word" && !SQL_KEYWORDS.has(tokens[j - 1].text.toLowerCase())) j--; // a function call
      return [j, i];
    }
    if (last.kind === "word" && last.text.toLowerCase() === "end") {
      let depth = 0, j = end;
      for (; j >= 0; j--) { const w = tokens[j].text.toLowerCase(); if (w === "end") depth++; else if (w === "case" && --depth === 0) break; }
      return j < 0 ? null : [j, i];
    }
    if ((last.kind === "word" && !SQL_KEYWORDS.has(last.text.toLowerCase())) || last.kind === "num" || last.kind === "ph") return [end, i];
    return null;
  }
  let start = i, j = i;
  if (t.kind === "word" && tokens[i + 1]?.kind === "open" && !SQL_KEYWORDS.has(t.text.toLowerCase())) j = i + 1;
  if (tokens[j].kind === "open") {
    let depth = 0;
    for (; j < tokens.length; j++) { if (tokens[j].kind === "open") depth++; else if (tokens[j].kind === "close" && --depth === 0) break; }
    if (j >= tokens.length) return null;
  } else if (t.kind === "word" && t.text.toLowerCase() === "case") {
    let depth = 0;
    for (; j < tokens.length; j++) { const w = tokens[j].text.toLowerCase(); if (w === "case") depth++; else if (w === "end" && --depth === 0) break; }
    if (j >= tokens.length) return null;
  } else if (!((t.kind === "word" && !SQL_KEYWORDS.has(t.text.toLowerCase())) || t.kind === "num" || t.kind === "ph")) return null;
  while (tokens[j + 1]?.text === "::" && tokens[j + 2]) j += 2;
  return [start, j];
}

/**
 * Arithmetic in SQL text where an operand is an amount: a _minor column, a camelCase fooMinor name, or a placeholder §n§ listed in `money`.
 * Returns the operator's offset in `sql` and the text of the two operands around it.
 */
export function sqlArithmetic(sql: string, money: ReadonlySet<number> = new Set()): { at: number; text: string; rule: "sql" | "negate" }[] {
  const tokens = tokenize(sql);
  const found: { at: number; text: string; rule: "sql" | "negate" }[] = [];
  const isMoney = (from: number, to: number) => tokens.slice(from, to + 1).some((t) =>
    (t.kind === "word" && (/_minor\b/i.test(t.text) || /[a-z0-9]Minor\b/.test(t.text))) || (t.kind === "ph" && money.has(Number(t.text.slice(1, -1)))));
  const endOf = (last: number) => tokens[last].at + tokens[last].text.length;
  /** A `-` with no operand on its left is a sign, not a subtraction. */
  const isSign = (i: number) => tokens[i]?.kind === "op" && tokens[i].text === "-" && operand(tokens, i - 1, -1) === null;
  tokens.forEach((t, i) => {
    if (t.kind !== "op" || !"+-*/%".includes(t.text)) return;
    const left = operand(tokens, i - 1, -1);
    if (!left) {
      const right = t.text === "-" ? operand(tokens, i + 1, 1) : null;
      if (right && isMoney(right[0], right[1])) found.push({ at: t.at, text: sql.slice(t.at, endOf(right[1])), rule: "negate" });
      return;
    }
    const signRight = isSign(i + 1);
    const right = operand(tokens, signRight ? i + 2 : i + 1, 1);
    if (!right) return;
    const signLeft = isSign(left[0] - 1);
    if (!isMoney(left[0], left[1]) && !isMoney(right[0], right[1])) return;
    const first = signLeft ? left[0] - 1 : left[0];
    // `* -1` and `-1 *` negate; the other signs and factors are plain arithmetic.
    const times = t.text === "*" || t.text === "/";
    const minusOne = (sign: boolean, o: [number, number]) => sign && o[0] === o[1] && /^1(?:\.0+)?$/.test(tokens[o[0]].text);
    const rule = times && (minusOne(signRight, right) || minusOne(signLeft, left)) ? "negate" : "sql";
    found.push({ at: t.at, text: sql.slice(tokens[first].at, endOf(right[1])), rule });
  });
  return found;
}

// ---- the scan --------------------------------------------------------------------------------------------------------------------------

type Pending = { node: Node; needs: Expression[]; judge: (types: (Type | undefined)[]) => { rule: Rule; snippet: string } | null };

/** The type, or one member of its union, has one of `flags`. */
const has = (t: Type | undefined, flags: number) => !!t && ((t.flags & flags) !== 0 || (t.isUnionType() && t.getTypes().some((u) => (u.flags & flags) !== 0)));
const bigintLike = (t: Type | undefined) => has(t, TypeFlags.BigIntLike);
const stringLike = (t: Type | undefined) => has(t, TypeFlags.StringLike);

/**
 * Walks one file and returns the expressions whose types its verdicts need, and the function that turns those types into findings.
 * The scan asks the type checker about every file's expressions in one call.
 * A case whose verdict cannot depend on a type asks for none: string literal operands (concatenation), a numeric literal on both sides,
 * a conversion of a name that says minor units (always listed) or says id or size (never listed), and a minor-unit name in SQL.
 */
function scanFile(sf: SourceFile, file: string): { needs: Expression[]; finish: (types: (Type | undefined)[]) => { findings: Finding[]; unreadable: string[] } } {
  const pending: Pending[] = [];
  const sqlTexts: { node: Node; parts: (string | Expression)[] }[] = [];

  const visit = (node: Node): void => {
    const numericLiterals = isBinaryExpression(node) && node.operatorToken.kind !== SyntaxKind.AsteriskAsteriskToken
      && isNumericLiteral(unparen(node.left)) && isNumericLiteral(unparen(node.right));
    if (isBinaryExpression(node) && ARITHMETIC.has(node.operatorToken.kind) && !stringOperand(node.left) && !stringOperand(node.right) && !numericLiterals) {
      const sides = [node.left, node.right];
      const inner = sides.map((s) => converted(s, sf));
      const needs = [...sides, ...inner.filter((x): x is Expression => x !== null)];
      pending.push({
        node, needs,
        judge: (types) => {
          const [l, r] = types;
          if (stringLike(l) || stringLike(r)) return null;
          const snippet = collapse(node.getText(sf));
          if (bigintLike(l) || bigintLike(r)) return { rule: "bigint", snippet };
          if (node.operatorToken.kind === SyntaxKind.AsteriskAsteriskToken && strip(node.left).getText(sf) === "10") return { rule: "scale", snippet };
          let k = 2;
          const amount = sides.some((s, i) => {
            const conv = inner[i];
            if (conv === null) return moneyNamed(s);
            const t = types[k++];
            return bigintLike(t) || moneyNamed(conv) || converted(conv, sf) !== null && moneyNamed(converted(conv, sf) as Expression);
          });
          return amount ? { rule: "number-amount", snippet } : null;
        },
      });
    }
    if (isPrefixUnaryExpression(node) && node.operator === SyntaxKind.MinusToken) {
      const operand = node.operand as Expression;
      const literal = strip(operand);
      if (!isNumericLiteral(literal) && !isBigIntLiteral(literal)) {
        pending.push({ node, needs: [operand], judge: ([t]) => (bigintLike(t) ? { rule: "negate", snippet: collapse(node.getText(sf)) } : null) });
      }
    }
    const conv = isCallExpression(node) || isPrefixUnaryExpression(node) ? converted(node as Expression, sf) : null;
    if (conv && !inArithmetic(node, sf)) {
      const toNumber = () => ({ rule: "to-number" as const, snippet: collapse(node.getText(sf)) });
      if (moneyNamed(conv)) pending.push({ node, needs: [], judge: toNumber });
      else if (!NOT_MONEY_NAME.test(nameOf(conv) ?? "")) pending.push({ node, needs: [conv], judge: ([t]) => (bigintLike(t) ? toNumber() : null) });
    }
    if (isTaggedTemplateExpression(node) && /(?:^|\.)sql$/.test(node.tag.getText(sf))) sqlTexts.push({ node, parts: templateParts(node.template) });
    if (isCallExpression(node) && isPropertyAccessExpression(node.expression) && node.expression.name.text === "query" && node.arguments.length) {
      const a = node.arguments[0];
      if (isStringLiteral(a) || isNoSubstitutionTemplateLiteral(a) || isTemplateExpression(a)) sqlTexts.push({ node, parts: isStringLiteral(a) ? [a.text] : templateParts(a) });
    }
    node.forEachChild(visit);
  };
  sf.forEachChild(visit);

  const spans = sqlTexts.flatMap((s) => s.parts.filter((p): p is Expression => typeof p !== "string" && !moneyNamed(p)));
  const needs = [...pending.flatMap((p) => p.needs), ...spans];
  return { needs, finish: (types) => {
    const unreadable: string[] = [];
    const findings: Finding[] = [];
    const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
    let k = 0;
    for (const p of pending) {
      const ts = types.slice(k, k + p.needs.length);
      k += p.needs.length;
      if (ts.slice(0, 2).some((t) => t === undefined)) { unreadable.push(`${file}:${lineOf(p.node.getStart(sf))}`); continue; }
      const verdict = p.judge(ts);
      if (verdict) findings.push({ file, line: lineOf(p.node.getStart(sf)), ...verdict });
    }
    for (const s of sqlTexts) {
      const money = new Set<number>();
      let text = "";
      const shown: string[] = [];
      for (const part of s.parts) {
        if (typeof part === "string") { text += part; continue; }
        const n = shown.length;
        shown.push(`\${${collapse(part.getText(sf))}}`);
        if (moneyNamed(part) || bigintLike(types[k++])) money.add(n);
        text += `§${n}§`;
      }
      for (const hit of sqlArithmetic(text, money)) {
        findings.push({ file, line: lineOf(s.node.getStart(sf)) + (text.slice(0, hit.at).match(/\n/g)?.length ?? 0), rule: hit.rule,
          snippet: collapse(hit.text.replace(/§(\d+)§/g, (_, n) => shown[Number(n)])) });
      }
    }
    return { findings, unreadable };
  } };
}

function templateParts(t: Expression): (string | Expression)[] {
  if (isNoSubstitutionTemplateLiteral(t)) return [t.text];
  if (!isTemplateExpression(t)) return [];
  return [t.head.text, ...t.templateSpans.flatMap((s) => [s.expression, s.literal.text])];
}

/** Every finding in the TypeScript of `root` (the project `tsconfig`) and in its db/*.sql files numbered after `dbAfter`. */
export function scan(root: string, opts: { tsconfig: string; dbAfter: string | null }): Finding[] {
  return withMigrations(root, scanTypeScript(root, opts.tsconfig).findings, opts.dbAfter);
}

function withMigrations(root: string, findings: Finding[], dbAfter: string | null): Finding[] {
  const all = dbAfter === null ? [...findings] : [...findings, ...scanMigrations(root, dbAfter)];
  return all.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

/** The TypeScript findings, and the files of the program under `root` outside node_modules (what the findings were read from). */
function scanTypeScript(root: string, tsconfig: string): { findings: Finding[]; inputs: string[] } {
  const api = new API({ cwd: root });
  try {
    const project = api.updateSnapshot({ openProjects: [join(root, tsconfig)] }).getProjects()[0];
    if (!project) throw new Error(`could not load ${tsconfig}`);
    const findings: Finding[] = [];
    const unreadable: string[] = [];
    const names = project.program.getSourceFileNames();
    const files = names.map((f) => ({ f, rel: relative(root, f) }))
      .filter(({ rel }) => rel.startsWith("src/") && rel.endsWith(".ts") && !isTest(rel) && !ALLOWED.some((a) => rel.startsWith(a.prefix)));
    if (!files.length) throw new Error("no source files under src/: the project did not load");
    const scanned: ReturnType<typeof scanFile>[] = [];
    for (const { f, rel } of files) {
      const sf = project.program.getSourceFile(f);
      if (!sf) { unreadable.push(rel); continue; }
      scanned.push(scanFile(sf, rel));
    }
    // One round trip for every type the scan needs.
    const all = scanned.flatMap((s) => s.needs);
    const types = all.length ? project.checker.getTypeAtLocation(all) : [];
    let k = 0;
    for (const s of scanned) {
      const out = s.finish(types.slice(k, k += s.needs.length));
      findings.push(...out.findings);
      unreadable.push(...out.unreadable);
    }
    if (unreadable.length) throw new Error(`the type checker could not read ${unreadable.length} expression(s), e.g. ${unreadable.slice(0, 5).join(", ")}`);
    const inputs = names.filter((f) => isAbsolute(f)).map((f) => relative(root, f).split(sep).join("/"))
      .filter((rel) => !rel.startsWith("../") && !rel.split("/").includes("node_modules"));
    return { findings, inputs };
  } finally {
    api.close();
  }
}

// ---- the cache -------------------------------------------------------------------------------------------------------------------------
//
// The TypeScript findings are a function of the bytes of the program's files, its compiler options and the compiler, and this script.
// The key hashes all of them: the tsconfig chain, pnpm-lock.yaml (the compiler, @types and every dependency), this script and the baseline,
// every non-test .ts file under src/ (the tsconfig's roots, so a new file changes the key), and every other file the last scan's program read
// (test support, packages/, scripts/lib/ and JSON that src/ imports). Migrations are scanned on every run and are not cached.

const MONEY_TSCONFIG = "tsconfig.money.json";
const CACHE_PATH = "node_modules/.cache/archway-money-arithmetic.json";
const CACHE_KEYED = ["tsconfig.json", "tsconfig.ci.json", MONEY_TSCONFIG, "pnpm-lock.yaml", "scripts/check-money-arithmetic.ts", "scripts/money-arithmetic-baseline.json"];
/** A file changed this close to the start of a scan may have changed during it (some file systems keep mtimes to the second). */
const MTIME_SLACK_MS = 2000;

type CacheEntry = { key: string; inputs: string[]; findings: Finding[] };

const nonTestSources = (root: string): string[] => existsSync(join(root, "src"))
  ? readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" }).map((p) => `src/${p.split(sep).join("/")}`).filter((p) => p.endsWith(".ts") && !isTest(p))
  : [];

const keyedFiles = (root: string, inputs: readonly string[]) => [...new Set([...CACHE_KEYED, ...nonTestSources(root), ...inputs])].sort();

function inputKey(root: string, files: readonly string[]): string {
  const hash = createHash("sha256").update(`${MONEY_TSCONFIG}\0`);
  for (const rel of files) {
    let bytes: Buffer | null = null;
    try { bytes = readFileSync(join(root, rel)); } catch { /* a missing file is part of the key */ }
    hash.update(`${rel}\0${bytes === null ? -1 : bytes.length}\0`);
    if (bytes) hash.update(bytes);
  }
  return hash.digest("hex");
}

function readCache(path: string): CacheEntry | null {
  try {
    const entry = JSON.parse(readFileSync(path, "utf8")) as CacheEntry;
    return typeof entry.key === "string" && Array.isArray(entry.inputs) && Array.isArray(entry.findings) ? entry : null;
  } catch {
    return null;
  }
}

/** Writes the entry unless a keyed file changed or vanished since `started`: then the scan may have read other bytes than the key would. */
function writeCache(root: string, started: number, scanned: { findings: Finding[]; inputs: string[] }): void {
  const files = keyedFiles(root, scanned.inputs);
  const mtime = (rel: string) => { try { return statSync(join(root, rel)).mtimeMs; } catch { return null; } };
  if (scanned.inputs.some((rel) => mtime(rel) === null) || files.some((rel) => (mtime(rel) ?? 0) >= started - MTIME_SLACK_MS)) return;
  const entry: CacheEntry = { key: inputKey(root, files), ...scanned };
  const path = join(root, CACHE_PATH);
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.${process.pid}`, JSON.stringify(entry));
    renameSync(`${path}.${process.pid}`, path);
  } catch { /* the cache only saves time */ }
}

/** scan() on tsconfig.money.json, with the TypeScript findings from the cache when every input is byte for byte what they were read from. */
function scanWithCache(root: string, dbAfter: string | null, useCache: boolean): Finding[] {
  const entry = useCache ? readCache(join(root, CACHE_PATH)) : null;
  if (entry && entry.key === inputKey(root, keyedFiles(root, entry.inputs))) return withMigrations(root, entry.findings, dbAfter);
  const started = Date.now();
  const scanned = scanTypeScript(root, MONEY_TSCONFIG);
  writeCache(root, started, scanned);
  return withMigrations(root, scanned.findings, dbAfter);
}

export const migrationFiles = (root: string) => existsSync(join(root, "db")) ? readdirSync(join(root, "db")).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort() : [];

function scanMigrations(root: string, after: string): Finding[] {
  const findings: Finding[] = [];
  for (const name of migrationFiles(root).filter((f) => f > after && !ALLOWED_DB.pattern.test(f))) {
    const text = readFileSync(join(root, "db", name), "utf8");
    for (const hit of sqlArithmetic(text)) {
      findings.push({ file: `db/${name}`, line: text.slice(0, hit.at).split("\n").length, rule: hit.rule, snippet: collapse(hit.text) });
    }
  }
  return findings;
}

// ---- the ratchet -----------------------------------------------------------------------------------------------------------------------

const keyOf = (f: Finding) => `${f.rule}: ${f.snippet}`;

export function count(findings: Finding[]): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const f of findings) (out[f.file] ??= {})[keyOf(f)] = (out[f.file]?.[keyOf(f)] ?? 0) + 1;
  return out;
}

/** What grew past the baseline (with every occurrence of a grown key) and what shrank below it. */
export function compare(baseline: Baseline["findings"], findings: Finding[]) {
  const now = count(findings);
  const added = findings.filter((f) => (now[f.file][keyOf(f)] ?? 0) > (baseline[f.file]?.[keyOf(f)] ?? 0));
  const lowered: { file: string; key: string; was: number; now: number }[] = [];
  for (const [file, keys] of Object.entries(baseline)) {
    for (const [key, was] of Object.entries(keys)) if ((now[file]?.[key] ?? 0) < was) lowered.push({ file, key, was, now: now[file]?.[key] ?? 0 });
  }
  return { added, lowered };
}

/** Each file's count per rule, where `findings` has more than `baseline`: what --init would let in. A rename or a moved line keeps the counts. */
export function rises(baseline: Baseline["findings"], findings: Finding[]): { file: string; rule: string; was: number; now: number }[] {
  const perRule = (counts: Baseline["findings"]) => {
    const out = new Map<string, number>();
    for (const [file, keys] of Object.entries(counts)) for (const [key, n] of Object.entries(keys)) {
      const at = `${file}\u0000${key.slice(0, key.indexOf(":"))}`;
      out.set(at, (out.get(at) ?? 0) + n);
    }
    return out;
  };
  const was = perRule(baseline);
  return [...perRule(count(findings))].filter(([at, n]) => n > (was.get(at) ?? 0))
    .map(([at, now]) => { const [file, rule] = at.split("\u0000"); return { file, rule, was: was.get(at) ?? 0, now }; });
}

/** The baseline lowered to the findings: counts only go down, and no entry is added. */
export function lower(baseline: Baseline["findings"], findings: Finding[]): Baseline["findings"] {
  const now = count(findings);
  const out: Baseline["findings"] = {};
  for (const [file, keys] of Object.entries(baseline)) {
    for (const [key, was] of Object.entries(keys)) {
      const left = Math.min(was, now[file]?.[key] ?? 0);
      if (left > 0) (out[file] ??= {})[key] = left;
    }
  }
  return out;
}

/** The command line against the project at `root`: the exit code. */
export function run(root: string, argv: string[]): number {
  const path = join(root, "scripts/money-arithmetic-baseline.json");
  const useCache = !argv.includes("--no-cache");
  const write = (b: Baseline) => writeFileSync(path, `${JSON.stringify(b, null, 1)}\n`);
  if (argv.includes("--init")) {
    const force = argv.includes("--force");
    const old: Baseline | null = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
    // With a baseline, --init scans what the baseline covers and keeps its dbAfter: a migration added since stays checked, and arithmetic in it
    // is a rise. Only --force moves dbAfter to the newest migration.
    const dbAfter = old && !force ? old.dbAfter : migrationFiles(root).at(-1) ?? "";
    const findings = scanWithCache(root, dbAfter, useCache);
    // A plain --init only writes down removals (and keeps the baseline as it is otherwise): it must not let new arithmetic in unseen, nor swap one
    // piece for another, in the same file or across files. Anything else takes --force.
    if (old && !force) {
      const up = rises(old.findings, findings);
      const { added, lowered } = compare(old.findings, findings);
      for (const r of up) console.error(`${r.file}  ${r.rule}  (baseline ${r.was}, now ${r.now})`);
      for (const f of added) console.error(`added    ${f.file}:${f.line}  ${f.rule}  ${f.snippet}`);
      for (const l of lowered) console.error(`removed  ${l.file}  ${l.key}`);
      if (up.length || added.length) {
        console.error("check-money-arithmetic: --init refused: money arithmetic grew or changed; move it into src/money/, or pass --force and say why in review");
        return 1;
      }
    }
    write({ dbAfter, findings: count(findings) });
    console.log(`check-money-arithmetic: baseline written with ${findings.length} finding(s); migrations after ${dbAfter} are checked`);
    return 0;
  }
  if (!existsSync(path)) { console.error("check-money-arithmetic: no baseline; run with --init"); return 2; }
  const baseline: Baseline = JSON.parse(readFileSync(path, "utf8"));
  const findings = scanWithCache(root, baseline.dbAfter, useCache);
  const { added, lowered } = compare(baseline.findings, findings);
  for (const f of added) console.error(`${f.file}:${f.line}  ${f.rule}  ${f.snippet}`);
  if (added.length) console.error(`check-money-arithmetic: ${added.length} new piece(s) of money arithmetic outside src/money/. Use the money module (src/money/) instead.`);
  if (argv.includes("--update")) {
    write({ dbAfter: baseline.dbAfter, findings: lower(baseline.findings, findings) });
    console.log(`check-money-arithmetic: baseline lowered by ${lowered.reduce((s, l) => s + l.was - l.now, 0)}`);
    return added.length ? 1 : 0;
  }
  for (const l of lowered) console.error(`${l.file}  ${l.key}  (baseline ${l.was}, now ${l.now})`);
  if (lowered.length) console.error("check-money-arithmetic: money arithmetic was removed; run `node scripts/check-money-arithmetic.ts --update` to lower the baseline");
  if (!added.length && !lowered.length) console.log(`check-money-arithmetic: ${findings.length} finding(s), all in the baseline`);
  return added.length || lowered.length ? 1 : 0;
}

if (import.meta.main) {
  try {
    process.exitCode = run(fileURLToPath(new URL("../", import.meta.url)), process.argv.slice(2));
  } catch (error) {
    console.error(`check-money-arithmetic: could not run: ${(error as Error).message}`);
    process.exitCode = 2;
  }
}
