// JSON comparison for the conformance harness: exact, except cursors (presence and type) and shape-only mode.
export type Diff = { path: string; expected: unknown; actual: unknown };

const CURSOR_KEYS = new Set(["cursor", "startCursor", "endCursor"]);
const kind = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
const isObject = (v: unknown): v is Record<string, unknown> => kind(v) === "object";
const join = (path: string, key: string) => (path ? `${path}.${key}` : key);

// First difference between a recorded and an actual value, or null when they match.
export function firstDiff(expected: unknown, actual: unknown, path = "", key = ""): Diff | null {
  if (CURSOR_KEYS.has(key)) return kind(expected) === kind(actual) ? null : { path, expected, actual };
  if (kind(expected) !== kind(actual)) return { path, expected, actual };
  if (Array.isArray(expected)) {
    const other = actual as unknown[];
    for (let i = 0; i < Math.min(expected.length, other.length); i++) {
      const d = firstDiff(expected[i], other[i], `${path}[${i}]`);
      if (d) return d;
    }
    return expected.length === other.length ? null : { path: `${path}.length`, expected: expected.length, actual: other.length };
  }
  if (isObject(expected)) {
    const other = actual as Record<string, unknown>;
    for (const k of Object.keys(expected)) {
      if (!(k in other)) return { path: join(path, k), expected: expected[k], actual: undefined };
      const d = firstDiff(expected[k], other[k], join(path, k), k);
      if (d) return d;
    }
    for (const k of Object.keys(other)) if (!(k in expected)) return { path: join(path, k), expected: undefined, actual: other[k] };
    return null;
  }
  return expected === actual ? null : { path, expected, actual };
}

// Same field structure and value types as the recording. An empty recorded list accepts any list.
export function firstShapeDiff(expected: unknown, actual: unknown, path = ""): Diff | null {
  if (expected === null) return null; // a recorded null says nothing about the type
  if (kind(expected) !== kind(actual)) return { path, expected: kind(expected), actual: kind(actual) };
  if (Array.isArray(expected)) {
    if (!expected.length) return null;
    for (let i = 0; i < (actual as unknown[]).length; i++) {
      const d = firstShapeDiff(expected[0], (actual as unknown[])[i], `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  if (isObject(expected)) {
    const other = actual as Record<string, unknown>;
    for (const k of Object.keys(expected)) {
      if (!(k in other)) return { path: join(path, k), expected: "present", actual: "missing" };
      const d = firstShapeDiff(expected[k], other[k], join(path, k));
      if (d) return d;
    }
    for (const k of Object.keys(other)) if (!(k in expected)) return { path: join(path, k), expected: "absent", actual: "present" };
  }
  return null;
}

export const show = (v: unknown) => {
  const text = v === undefined ? "<missing>" : JSON.stringify(v);
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
};
