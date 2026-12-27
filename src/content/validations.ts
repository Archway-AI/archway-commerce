// Validations of metafield and metaobject field definitions, in Shopify's shape: a list of `{ name, value }` where both are text
// (MetafieldDefinitionValidationInput). One registry says which names a type takes and what each value must look like. It is used where a
// definition is written (the names and values are checked) and where a value is written (the value is checked against them).
//
// Enforced when a value is written: min, max, regex, choices (text), allowed_domains (url, link), min, max, max_precision (numbers), min, max (date, date_time, money),
// scale_min and scale_max (rating), file_type_options, list.min and list.max. Accepted and stored but not enforced: the metaobject_definition_* names, schema,
// and min and max of weight, volume and dimension (they compare across units).
import vm from "node:vm";
import { userError } from "../admin/input.ts";
import { inboundGid } from "../format.ts";
import { isReferenceType, parseRating, parseReferenceGid, parseType } from "./values.ts";

export type Validation = { name: string; value: string };
type Kind = "int" | "signedInt" | "decimal" | "date" | "dateTime" | "regex" | "stringArray" | "fileTypes" | "gid" | "text" | "json" | "unitValue";

const MINMAX = (kind: Kind): Record<string, Kind> => ({ min: kind, max: kind });
const REGISTRY: Record<string, Record<string, Kind>> = {
  single_line_text_field: { ...MINMAX("int"), regex: "regex", choices: "stringArray" },
  multi_line_text_field: { ...MINMAX("int"), regex: "regex" },
  id: { ...MINMAX("int"), regex: "regex" },
  url: { allowed_domains: "stringArray" },
  link: { allowed_domains: "stringArray" },
  file_reference: { file_type_options: "fileTypes" },
  number_integer: MINMAX("signedInt"),
  number_decimal: { ...MINMAX("decimal"), max_precision: "int" },
  date: MINMAX("date"),
  date_time: MINMAX("dateTime"),
  weight: MINMAX("unitValue"),
  volume: MINMAX("unitValue"),
  dimension: MINMAX("unitValue"),
  money: MINMAX("decimal"),
  rating: { scale_min: "decimal", scale_max: "decimal" },
  metaobject_reference: { metaobject_definition_id: "gid", metaobject_definition_type: "text" },
  mixed_reference: { metaobject_definition_ids: "stringArray", metaobject_definition_types: "stringArray" },
  json: { schema: "json" },
};
const LIST_NAMES: Record<string, Kind> = { "list.min": "int", "list.max": "int" };
const FILE_TYPES = new Set(["Image", "Video", "Model3d"]);

/** The validation names a type takes, with the kind of value each wants. */
export function validationNames(type: string): Record<string, Kind> {
  const parsed = parseType(type);
  if (!parsed) return {};
  return { ...(REGISTRY[parsed.base] ?? {}), ...(parsed.list ? LIST_NAMES : {}) };
}

const CATEGORIES: Record<string, string> = {
  single_line_text_field: "TEXT", multi_line_text_field: "TEXT", rich_text_field: "TEXT",
  number_integer: "NUMBER", number_decimal: "NUMBER", date: "DATE_TIME", date_time: "DATE_TIME",
  dimension: "MEASUREMENT", weight: "MEASUREMENT", volume: "MEASUREMENT", boolean: "TRUE_FALSE",
};
const RULE_TYPES: Record<Exclude<Kind, "unitValue">, string> = {
  int: "number_integer", signedInt: "number_integer", decimal: "number_decimal", date: "date", dateTime: "date_time",
  regex: "single_line_text_field", text: "single_line_text_field", gid: "single_line_text_field", json: "json",
  stringArray: "list.single_line_text_field", fileTypes: "list.single_line_text_field",
};

/** Both discovery and stored validations describe the same input types accepted by checkValidationInput. */
export function definitionType(name: string) {
  const parsed = parseType(name);
  const base = parsed?.base ?? name;
  const supportedValidations = Object.entries(validationNames(name)).map(([name, kind]) => ({
    name, type: kind === "unitValue" ? base : RULE_TYPES[kind],
  }));
  return {
    name, category: isReferenceType(name) ? "REFERENCE" : CATEGORIES[base] ?? base.toUpperCase(),
    supportsDefinitionMigrations: parsed !== null, supportedValidations,
  };
}

export function typedValidations(type: ReturnType<typeof definitionType>, validations: unknown[] = []) {
  return stored(validations).map(({ name, value }) => ({
    name, value, type: type.supportedValidations.find((rule) => rule.name === name)?.type ?? "single_line_text_field",
  }));
}

const MAX_PATTERN = 200;
/** A value longer than this is not checked against a regex, and is refused: the cost of a match grows with the value, and a rule that is skipped is a rule that does not hold. */
export const MAX_REGEX_SUBJECT = 1_000;
/** The most work a pattern may need on a value of MAX_REGEX_SUBJECT characters, counted as start positions times the ways its repeats and alternatives can split. */
const MAX_REGEX_COST = 1e6;
/** The total time all pattern matches of one request may take. The request is refused once it is used up. */
export const REGEX_BUDGET_MS = 50;

/**
 * JavaScript has no linear-time regex engine, and a stored pattern runs on the one event loop every shop shares. So a pattern is refused when it is stored
 * unless its worst case is bounded, and a match runs under a time limit as well. Shopify uses RE2; this is a safe subset of it:
 *  - at most 200 characters, no back references, no look-around or named groups (only plain and non-capturing groups);
 *  - a group may be made optional with ?, and no other repeat may follow a group (a repeated group is what makes a match take exponential time);
 *  - the cost, the number of start positions (1 when the pattern begins with ^) times the product of the ways each repeat or alternative can split, stays
 *    under a fixed budget for a value of 1,000 characters. An open-ended repeat counts as 1,000, ? as 2, {m,n} as the larger of n-m+1 and n, an alternation as its branches.
 */
export function unsafeRegex(pattern: string): string | null {
  if (pattern.length > MAX_PATTERN) return `a pattern is at most ${MAX_PATTERN} characters`;
  if (/\\[1-9k]/.test(pattern)) return "a pattern cannot use back references";
  const groups: { pipes: number }[] = [];
  let topPipes = 0;
  let cost = 1;
  let inClass = false;
  const quantifierAt = (i: number): { factor: number; length: number } | null => {
    const ch = pattern[i];
    let q: { factor: number; length: number } | null = null;
    if (ch === "*" || ch === "+") q = { factor: MAX_REGEX_SUBJECT, length: 1 };
    else if (ch === "?") q = { factor: 2, length: 1 };
    else if (ch === "{") {
      const m = /^\{(\d+)(?:(,)(\d*))?\}/.exec(pattern.slice(i));
      if (!m) return null;
      const min = Number(m[1]);
      const max = m[2] === undefined ? min : m[3] === "" ? Infinity : Number(m[3]);
      if (max < min) return null;
      // A bounded repeat costs its size, not only the ways it can split: {900} has one split but scans 900 characters at every start.
      q = { factor: max === Infinity ? MAX_REGEX_SUBJECT : Math.min(Math.max(max - min + 1, max), MAX_REGEX_SUBJECT), length: m[0].length };
      if (max !== Infinity && max > MAX_REGEX_SUBJECT) return { factor: Infinity, length: m[0].length };
    }
    if (q && pattern[i + q.length] === "?" && ch !== "?") q = { ...q, length: q.length + 1 }; // lazy: same work
    return q;
  };
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") { i++; continue; }
    if (inClass) { if (ch === "]") inClass = false; continue; }
    if (ch === "[") { inClass = true; continue; }
    if (ch === "(") {
      if (pattern[i + 1] === "?") {
        if (pattern[i + 2] !== ":") return "a pattern cannot use look-around or named groups";
        i += 2;
      }
      groups.push({ pipes: 0 });
      continue;
    }
    if (ch === "|") { if (groups.length) groups[groups.length - 1]!.pipes++; else topPipes++; continue; }
    if (ch === ")") {
      const group = groups.pop();
      if (!group) return "a pattern has a closing bracket with no opening one";
      cost *= group.pipes + 1;
      const q = quantifierAt(i + 1);
      if (q) {
        if (pattern[i + 1] !== "?") return "a group cannot be repeated; only made optional with ?";
        cost *= q.factor;
        i += q.length;
      }
      continue;
    }
    const q = quantifierAt(i);
    if (q) {
      cost *= q.factor;
      i += q.length - 1;
    }
  }
  if (groups.length) return "a pattern has an opening bracket with no closing one";
  cost *= topPipes + 1;
  const starts = pattern.startsWith("^") && topPipes === 0 ? 1 : MAX_REGEX_SUBJECT;
  if (starts * cost > MAX_REGEX_COST) return "a pattern with this many open-ended repeats or alternatives could take too long to check; make it more specific";
  return null;
}

/** The time left for pattern matches in one request: made once per request and passed to every validationProblem call of it. */
export type RegexBudget = { left: number };
export const regexBudget = (ms = REGEX_BUDGET_MS): RegexBudget => ({ left: ms });

let matcher: { context: vm.Context; script: vm.Script } | null = null;
/**
 * Runs a compiled pattern on every text, in ONE timed run, within what is left of the request's time. Returns the index of the first text that does not
 * match, -1 when all match, or null when the time runs out (so the caller refuses the value).
 * The budget is charged with the time the matching took, clocked inside the run. Setting up the watchdog of a timed run costs about 40 microseconds on an
 * idle host and over a millisecond on a busy one (0.5 to 1.3 ms in tests), which would use up the budget on valid values; that cost is bounded by the
 * number of fields in a request, not by what a pattern does. A run the watchdog stopped is charged its whole time.
 */
function firstMismatch(re: RegExp, texts: string[], budget: RegexBudget): number | null {
  if (budget.left <= 0) return null;
  matcher ??= {
    context: vm.createContext({ re: null, texts: [], clock: () => performance.now(), spent: -1 }),
    script: new vm.Script("(() => { const t0 = clock(); try { for (let i = 0; i < texts.length; i++) if (!re.test(texts[i])) return i; return -1; } finally { spent = clock() - t0; } })()"),
  };
  matcher.context.re = re;
  matcher.context.texts = texts;
  matcher.context.spent = -1;
  const started = performance.now();
  try {
    return matcher.script.runInContext(matcher.context, { timeout: Math.max(1, Math.ceil(budget.left)) }) as number;
  } catch {
    return null;
  } finally {
    const inside = matcher.context.spent as number;
    budget.left -= inside >= 0 ? inside : performance.now() - started;
  }
}

const invalid = (at: (string | number)[], message: string) => userError(400, at, message, "INVALID");

function checkOne(kind: Kind, name: string, value: string, at: (string | number)[]) {
  const bad = (why: string) => invalid([...at, "value"], `${name}: ${why}`);
  switch (kind) {
    case "int": if (!/^\d{1,9}$/.test(value)) throw bad("expected a whole number of 0 or more"); return;
    case "signedInt": if (!/^-?\d{1,18}$/.test(value)) throw bad("expected a whole number"); return;
    case "decimal":
      if (!/^-?\d+(?:\.\d+)?$/.test(value)) throw bad("expected a decimal number");
      if ((name === "scale_min" || name === "scale_max") && !Number.isFinite(Number(value))) throw bad("expected a finite decimal number");
      return;
    case "date": if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) throw bad("expected YYYY-MM-DD"); return;
    case "dateTime": if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) || Number.isNaN(Date.parse(value))) throw bad("expected an ISO 8601 date and time"); return;
    case "regex": {
      const problem = unsafeRegex(value);
      if (problem) throw bad(problem);
      try { new RegExp(value, "u"); } catch { throw bad("not a valid regular expression"); }
      return;
    }
    case "stringArray": {
      let list: unknown;
      try { list = JSON.parse(value); } catch { throw bad("expected a JSON array of text"); }
      if (!Array.isArray(list) || list.length > 128 || list.some((x) => typeof x !== "string" || !x)) throw bad("expected a JSON array of up to 128 texts");
      return;
    }
    case "fileTypes": {
      let list: unknown;
      try { list = JSON.parse(value); } catch { throw bad("expected a JSON array"); }
      if (!Array.isArray(list) || list.some((x) => typeof x !== "string" || !FILE_TYPES.has(x))) throw bad("expected a JSON array of Image, Video or Model3d");
      return;
    }
    case "gid": if (!/^gid:\/\/shopify\/MetaobjectDefinition\/\d+$/.test(value)) throw bad("expected a MetaobjectDefinition gid"); return;
    case "text": if (!value || value.length > 255) throw bad("expected text up to 255 characters"); return;
    case "json": try { JSON.parse(value); } catch { throw bad("expected JSON"); } return;
    case "unitValue": {
      let parsed: unknown;
      try { parsed = JSON.parse(value); } catch { throw bad("expected a JSON object with unit and value"); }
      const o = parsed as { unit?: unknown; value?: unknown };
      if (!o || typeof o !== "object" || typeof o.unit !== "string" || typeof o.value !== "number") throw bad("expected a JSON object with unit and value");
      return;
    }
  }
}

/**
 * Checks the validations a definition is given against its type and returns them in stored form. `at` is the path to the list in the request,
 * for the userErrors: `["definition", "validations"]`. Refusals carry Shopify's codes: INVALID_OPTION for a name the type does not take,
 * DUPLICATE_OPTION for a name twice, INVALID for a value that is not what the name wants.
 */
export function checkValidationInput(type: string, raw: unknown, at: (string | number)[] = ["definition", "validations"]): Validation[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 50) throw invalid(at, "validations must be a list of up to 50 { name, value }");
  const names = validationNames(type);
  const seen = new Set<string>();
  return raw.map((entry, i) => {
    const here = [...at, i];
    if (!entry || typeof entry !== "object" || typeof (entry as Validation).name !== "string" || typeof (entry as Validation).value !== "string") {
      throw invalid(here, "each validation is { name, value } with both as text");
    }
    const { name, value: rawValue } = entry as Validation;
    const kind = names[name];
    if (!Object.hasOwn(names, name)) throw userError(400, [...here, "name"], `${type} takes no validation named ${name}`, "INVALID_OPTION");
    if (seen.has(name)) throw userError(400, [...here, "name"], `${name} is given twice`, "DUPLICATE_OPTION");
    seen.add(name);
    const value = kind === "gid" ? inboundGid(rawValue) : rawValue;
    checkOne(kind, name, value, here);
    return { name, value };
  });
}

const stored = (validations: unknown[]): Validation[] =>
  validations.filter((v): v is Validation => !!v && typeof (v as Validation).name === "string" && typeof (v as Validation).value === "string");

const NUMERIC_RULES = new Set(["min", "max", "max_precision", "scale_min", "scale_max", "list.min", "list.max"]);
const CHECKED_KINDS = new Set<Kind>(["int", "signedInt", "decimal", "date", "dateTime"]);
const TEXT_BASES = new Set(["single_line_text_field", "multi_line_text_field", "id"]);

/** Some rules can be stored before Commerce can evaluate them. A definition link requires proof for every rule. */
export function canVerifyValidations(type: string, validations: unknown[]): boolean {
  if (!validations.length) return true;
  const kinds = validationNames(type);
  const rules = stored(validations);
  return rules.length === validations.length && rules.every(({ name }) => {
    if (!Object.hasOwn(kinds, name)) return false;
    if (NUMERIC_RULES.has(name)) return CHECKED_KINDS.has(kinds[name]);
    return name === "regex" || name === "choices" || name === "allowed_domains" || name === "file_type_options";
  });
}

/**
 * The reason `value` (as stored, so a list is JSON text) breaks a definition's validations, or null. A rule that is stored but cannot be read (a definition
 * from before values were checked on the way in) is a problem too: a rule that is skipped is a rule that does not hold. `budget` is the time all the pattern
 * matches of one request share; pass one budget to every call of a request.
 */
export function validationProblem(type: string, validations: unknown[], value: string, budget: RegexBudget = regexBudget()): string | null {
  const rules = new Map(stored(validations).map((v) => [v.name, v.value]));
  if (!rules.size) return null;
  const parsed = parseType(type);
  if (!parsed) return null;
  const kinds = validationNames(type);
  for (const [name, rule] of rules) {
    const kind = kinds[name];
    if (!kind || !NUMERIC_RULES.has(name) || !CHECKED_KINDS.has(kind)) continue;
    try { checkOne(kind, name, rule, []); } catch { return `cannot be checked: the rule ${name} on this field is not valid, edit the definition`; }
  }
  let items: unknown[] = [value];
  if (parsed.list) {
    try { items = JSON.parse(value) as unknown[]; } catch { return "is not a valid list"; }
    if (!Array.isArray(items)) return "is not a valid list";
    const min = rules.get("list.min"), max = rules.get("list.max");
    if (min !== undefined && items.length < Number(min)) return `needs at least ${min} items`;
    if (max !== undefined && items.length > Number(max)) return `takes at most ${max} items`;
  }
  let re: RegExp | null = null;
  const pattern = rules.get("regex");
  if (pattern !== undefined && TEXT_BASES.has(parsed.base) && items.length) {
    if (unsafeRegex(pattern)) return "cannot be checked: the pattern on this field is not allowed any more, edit the definition";
    try { re = new RegExp(pattern, "u"); } catch { return "cannot be checked: the pattern on this field is not valid, edit the definition"; }
  }
  if (re) {
    const texts = items.map((item) => (typeof item === "string" ? item : ""));
    if (texts.some((t) => t.length > MAX_REGEX_SUBJECT && [...t].length > MAX_REGEX_SUBJECT)) return `is too long to check against the pattern (at most ${MAX_REGEX_SUBJECT} characters)`;
    const bad = firstMismatch(re, texts, budget);
    if (bad === null) return "cannot be checked against the pattern in time";
    if (bad >= 0) return `does not match the pattern ${pattern}`;
  }
  for (const item of items) {
    const problem = itemProblem(parsed.base, rules, item);
    if (problem) return problem;
  }
  return null;
}

/** A stored list of texts, or null when what is stored (before values were checked on the way in) is not one. */
function parseList(raw: string): string[] | null {
  try {
    const list: unknown = JSON.parse(raw);
    return Array.isArray(list) && list.every((x) => typeof x === "string") ? (list as string[]) : null;
  } catch { return null; }
}

/** The wire format allows 18-digit integers and arbitrary decimal fractions. Compare digits without rounding to doubles. */
function compareDecimals(a: string, b: string) {
  const [left, lf = ""] = a.replace(/^-?0*/, "").split(".");
  const [right, rf = ""] = b.replace(/^-?0*/, "").split(".");
  const negative = a.startsWith("-") && (left.length > 0 || /[1-9]/.test(lf));
  const otherNegative = b.startsWith("-") && (right.length > 0 || /[1-9]/.test(rf));
  if (negative !== otherNegative) return negative ? -1 : 1;
  const fractionLength = Math.max(lf.length, rf.length);
  const compare = (x: string, y: string) => x === y ? 0 : x < y ? -1 : 1;
  const magnitude = left.length - right.length || compare(left, right) || compare(lf.padEnd(fractionLength, "0"), rf.padEnd(fractionLength, "0"));
  return negative ? -magnitude : magnitude;
}

function itemProblem(base: string, rules: Map<string, string>, item: unknown): string | null {
  const text = typeof item === "string" ? item : "";
  switch (base) {
    case "single_line_text_field":
    case "multi_line_text_field":
    case "id": {
      const length = [...text].length;
      const min = rules.get("min"), max = rules.get("max"), choices = rules.get("choices");
      if (min !== undefined && length < Number(min)) return `must be at least ${min} characters`;
      if (max !== undefined && length > Number(max)) return `must be at most ${max} characters`;
      if (choices !== undefined) {
        const list = parseList(choices);
        if (!list) return "cannot be checked: the allowed values on this field are not valid, edit the definition";
        if (!list.includes(text)) return `must be one of ${list.join(", ")}`;
      }
      return null;
    }
    case "link":
    case "url": {
      const domains = rules.get("allowed_domains");
      if (domains === undefined) return null;
      let host = "";
      try {
        const link = typeof item === "string" && base === "link" ? JSON.parse(item) : item;
        host = new URL(base === "link" ? link.url : text).hostname.toLowerCase();
      } catch { return "must include a valid domain"; }
      const list = parseList(domains);
      if (!list) return "cannot be checked: the allowed domains on this field are not valid, edit the definition";
      const allowed = list.map((d) => d.toLowerCase());
      return allowed.some((d) => host === d || host.endsWith(`.${d}`)) ? null : `the domain must be one of ${allowed.join(", ")}`;
    }
    case "file_reference": {
      const options = rules.get("file_type_options");
      if (options === undefined) return null;
      const allowed = parseList(options);
      if (!allowed || allowed.some((kind) => !FILE_TYPES.has(kind))) return "cannot be checked: the file types on this field are not valid, edit the definition";
      const kind = parseReferenceGid(text)?.type;
      return kind && allowed.includes(kind === "MediaImage" ? "Image" : kind) ? null : `the file must be one of ${allowed.join(", ")}`;
    }
    case "number_integer":
    case "number_decimal":
    case "money": {
      const min = rules.get("min"), max = rules.get("max"), precision = rules.get("max_precision");
      let amount = text;
      if (base === "money") {
        try { amount = JSON.parse(text)?.amount; } catch { return "is not a valid amount"; }
      }
      if (typeof amount !== "string" || !/^-?\d+(?:\.\d+)?$/.test(amount)) return "is not a valid amount";
      if (min !== undefined && compareDecimals(amount, min) < 0) return `must be at least ${min}`;
      if (max !== undefined && compareDecimals(amount, max) > 0) return `must be at most ${max}`;
      if (precision !== undefined && (amount.split(".")[1]?.length ?? 0) > Number(precision)) return `can have at most ${precision} decimal places`;
      return null;
    }
    case "date": {
      const min = rules.get("min"), max = rules.get("max");
      if (min !== undefined && text < min) return `must be on or after ${min}`;
      if (max !== undefined && text > max) return `must be on or before ${max}`;
      return null;
    }
    case "date_time": {
      const at = Date.parse(text), min = rules.get("min"), max = rules.get("max");
      if (min !== undefined && at < Date.parse(min)) return `must be at or after ${min}`;
      if (max !== undefined && at > Date.parse(max)) return `must be at or before ${max}`;
      return null;
    }
    case "rating": {
      const rating = parseRating(item);
      if (!rating) return "is not a valid rating";
      const min = rules.get("scale_min"), max = rules.get("scale_max");
      if (min !== undefined && rating.min !== Number(min)) return `scale_min must be ${min}`;
      if (max !== undefined && rating.max !== Number(max)) return `scale_max must be ${max}`;
      if (min !== undefined && rating.value < rating.min) return `must be at least ${min}`;
      if (max !== undefined && rating.value > rating.max) return `must be at most ${max}`;
      return null;
    }
    default: return null;
  }
}
