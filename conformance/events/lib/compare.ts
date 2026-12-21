// Shape comparison of a Shopify answer with Archway's answer to the same query. Unlike conformance/lib/diff.ts, which stops at the first
// difference, this collects every one, because events/DIFF.md lists them all.
//
// What counts as a match: same fields, same types, same nullability, same enum values, same list lengths and order. Where the two stores hold
// different data, literal text and numbers still count (the engine is seeded with the same catalogue), but these are compared by shape only:
//   - gids          by type ("Product" vs "Product"), never by number
//   - cursors       by type (also trackingParameters of predictive search, which Shopify varies per request)
//   - timestamps    both must be ISO 8601
//   - URLs          both must be absolute (an image URL differs by CDN, a checkout URL by host)
//   - placeholders  the {{...}} values written by lib/normalise.ts match any value of their shape
export type Kind = "order" | "missing-field" | "extra-field" | "null-vs-value" | "type" | "length" | "enum" | "value" | "id-type" | "shape";
export type Diff = { path: string; kind: Kind; expected: unknown; actual: unknown };

const CURSOR_KEYS = new Set(["cursor", "startCursor", "endCursor"]);
const kindOf = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
const isObject = (v: unknown): v is Record<string, unknown> => kindOf(v) === "object";
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const GID = /^gid:\/\/shopify\/(\w+)\/(.*)$/;
const URL_RE = /^https?:\/\/\S+$/;
const ENUM = /^[A-Z][A-Z0-9_]+$/;

export function compare(expected: unknown, actual: unknown, path = "data", key = ""): Diff[] {
  const out: Diff[] = [];
  walk(expected, actual, path, key, out);
  return out;
}

function walk(expected: unknown, actual: unknown, path: string, key: string, out: Diff[]) {
  const push = (kind: Kind) => out.push({ path, kind, expected, actual });
  // Cursors and predictive-search tracking parameters are opaque and differ on every call: their type is all that is compared.
  if (CURSOR_KEYS.has(key) || key === "trackingParameters") { if (kindOf(expected) !== kindOf(actual)) push(kindOf(expected) === "null" || kindOf(actual) === "null" ? "null-vs-value" : "type"); return; }
  const ek = kindOf(expected), ak = kindOf(actual);
  if (ek !== ak) return push(ek === "null" || ak === "null" ? "null-vs-value" : "type");
  if (Array.isArray(expected)) {
    const other = actual as unknown[];
    const want = identities(expected), have = identities(other);
    if (want && have) {
      // Lists of things with a name or handle are matched by it, so one missing or moved element does not shift every difference after it.
      const byKey = new Map(other.map((v, i) => [have[i], v]));
      const missing = want.filter((k) => !byKey.has(k)), extra = have.filter((k) => !want.includes(k));
      if (missing.length || extra.length) out.push({ path, kind: "length", expected: `${expected.length} (${want.join(", ")})`, actual: `${other.length} (${have.join(", ")})` });
      else if (want.join("\0") !== have.join("\0")) out.push({ path, kind: "order", expected: want.join(", "), actual: have.join(", ") });
      expected.forEach((v, i) => { if (byKey.has(want[i])) walk(v, byKey.get(want[i]), `${path}[${want[i]}]`, key, out); });
      return;
    }
    if (expected.length !== other.length) push("length");
    for (let i = 0; i < Math.min(expected.length, other.length); i++) walk(expected[i], other[i], `${path}[${i}]`, key, out);
    return;
  }
  if (isObject(expected)) {
    const other = actual as Record<string, unknown>;
    for (const k of Object.keys(expected)) {
      if (!(k in other)) out.push({ path: `${path}.${k}`, kind: "missing-field", expected: expected[k], actual: undefined });
      else walk(expected[k], other[k], `${path}.${k}`, k, out);
    }
    for (const k of Object.keys(other)) if (!(k in expected)) out.push({ path: `${path}.${k}`, kind: "extra-field", expected: undefined, actual: other[k] });
    return;
  }
  if (typeof expected === "string" && typeof actual === "string") {
    if (expected === actual) return;
    const e = GID.exec(expected), a = GID.exec(actual);
    if (e && a) { if (e[1] !== a[1]) push("id-type"); return; }
    if (e || a) return push("id-type");
    if (expected.includes("{{")) {
      if (expected === "{{CHECKOUT_URL}}") return URL_RE.test(actual) ? undefined : push("shape");
      if (expected === "{{TIMESTAMP}}") return ISO.test(actual) ? undefined : push("shape");
      if (expected === "{{GIFT_CARD_LAST_CHARACTERS}}") return actual.length > 0 ? undefined : push("shape");
      return;
    }
    if (ISO.test(expected) && ISO.test(actual)) return;
    if (URL_RE.test(expected) && URL_RE.test(actual) && /(^|\.)url$|Url$|^src$|^target$/.test(key)) return;
    return push(ENUM.test(expected) && ENUM.test(actual) ? "enum" : "value");
  }
  if (expected !== actual) push("value");
}

const IDENTITY = ["handle", "key", "name", "title", "code", "path", "label", "text", "__typename"];
/** The identity of each list element, when every element has a distinct one. */
function identities(list: unknown[]): string[] | undefined {
  if (list.length < 2 || !list.every(isObject)) return undefined;
  const items = list.map((e) => { const o = e as Record<string, unknown>; return isObject(o.node) ? (o.node as Record<string, unknown>) : o; });
  for (const field of IDENTITY) {
    const ids = items.map((o) => o[field]);
    if (ids.every((v) => typeof v === "string") && new Set(ids).size === ids.length) return ids as string[];
  }
  return undefined;
}

/** "data.cart.lines.nodes[3].id" and "data.cart.lines.nodes[0].id" are the same place for a summary. */
export const place = (path: string) => path.replace(/\[[^\]]*\]/g, "[]");

export const show = (v: unknown) => {
  const t = v === undefined ? "<missing>" : JSON.stringify(v);
  return t.length > 90 ? `${t.slice(0, 87)}...` : t;
};
