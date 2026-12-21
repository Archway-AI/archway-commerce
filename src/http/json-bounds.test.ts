// The response-size check (jsonOverLimit, behind responseSizeError) decides from bounds (jsonBounds) and counts exactly (jsonBytes) only where they
// straddle the limit. It must decide exactly as the exact count did: here against JSON.stringify itself and against jsonBytes, for seeded random
// values that use every kind of value JSON.stringify treats specially, at limits on both sides of each value's size.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_RESPONSE_BYTES, jsonBounds, jsonBytes, jsonOverLimit, parseBounded, responseSizeError } from "./query-budget.ts";

const exact = (v: unknown) => Buffer.byteLength(JSON.stringify(v) ?? "");

let seed = 20261215;
const next = (n: number) => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed % n;
};
const pick = <T>(xs: readonly T[]) => xs[next(xs.length)];
const STRINGS = ["", "plain", "quote \" and \\ backslash", "tab\tnew\nline\u0000\u001f", "é", "日本語のテキスト", "emoji 😀 pair", "lone \ud800 high", "lone \udc00 low",
  "  ", "x".repeat(300), "é".repeat(200)];
const NUMBERS = [0, -0, 1, -1, 0.1, 1e21, 1e-7, 5e-7, 1.2345678901234567e-6, -1.2345678901234567e-300, Number.MAX_VALUE, Number.MIN_VALUE, Number.NaN, Infinity, -Infinity, 123456789012345680000];
const KEYS = ["a", "id", "descriptionHtml", "é", "日本", "😀", "quo\"te", "", "0", "10", "__proto__x", "toJSON_"];

function leaf(): unknown {
  switch (next(12)) {
    case 0: case 1: case 2: return pick(STRINGS);
    case 3: case 4: return pick(NUMBERS);
    case 5: return next(2) === 0;
    case 6: return null;
    case 7: return pick([undefined, () => 1, Symbol("s")]);
    case 8: return new Date(next(2) ? 0 : Number.NaN);
    case 9: return pick([new Number(next(5)), new String(pick(STRINGS)), new Boolean(next(2))]);
    case 10: return pick([{ toJSON: (key: string) => ({ key, n: [1, 2] }) }, { toJSON: () => undefined }, { toJSON: () => "s" }, { toJSON: () => ({ toJSON: () => 1 }) }]);
    default: return pick([new Map([["a", 1]]), new Set([1]), new Uint8Array([1, 2]), Object.create({ inherited: 1 }, { own: { value: "o", enumerable: true }, hidden: { value: 1 } })]);
  }
}
function value(depth: number): unknown {
  if (depth > 4 || next(3) === 0) return leaf();
  if (next(2) === 0) {
    const a: unknown[] = Array.from({ length: next(6) }, () => value(depth + 1));
    if (next(5) === 0) a.length += 2; // holes
    return a;
  }
  const o: Record<string, unknown> = {};
  for (let i = next(6); i > 0; i--) o[pick(KEYS) + (next(3) === 0 ? String(i) : "")] = value(depth + 1);
  return o;
}

test("bounds hold and the decision is the exact one, for seeded random values at limits on both sides of their size", () => {
  let straddled = 0;
  let fromBounds = 0;
  for (let i = 0; i < 5000; i++) {
    const v = { data: value(0) };
    const size = exact(v);
    const { low, high } = jsonBounds(v);
    assert.ok(low <= size, `low ${low} > ${size}: ${JSON.stringify(v)}`);
    assert.ok(size <= high, `high ${high} < ${size}: ${JSON.stringify(v)}`);
    assert.equal(jsonBytes(v), size);
    for (const limit of [0, size - 1, size, size + 1, low, low - 1, Math.floor((low + Math.min(high, 10 * size + 10)) / 2), high]) {
      if (!Number.isFinite(limit) || limit < 0) continue;
      assert.equal(jsonOverLimit(v, limit), size > limit, `limit ${limit}, size ${size}: ${JSON.stringify(v)}`);
      assert.equal(jsonOverLimit(v, limit), jsonBytes(v, limit) > limit);
      if (limit >= low && limit < high) straddled++;
      else fromBounds++;
    }
  }
  // Both ways of deciding are reached.
  assert.ok(straddled > 2000 && fromBounds > 2000, `${straddled} decided by the exact count, ${fromBounds} by the bounds`);
});

test("at the cap: an answer of exactly MAX_RESPONSE_BYTES is sent, one byte more is refused, whatever its characters", () => {
  const doc = parseBounded("{ shop { name } }");
  // {"data":"<text>"}: 11 bytes around the text.
  const ascii = (bytes: number) => ({ data: "x".repeat(bytes - 11) });
  assert.equal(exact(ascii(MAX_RESPONSE_BYTES)), MAX_RESPONSE_BYTES);
  assert.equal(responseSizeError(ascii(MAX_RESPONSE_BYTES), doc, null), null);
  assert.equal(responseSizeError(ascii(MAX_RESPONSE_BYTES + 1), doc, null)?.extensions.code, "MAX_RESPONSE_SIZE_EXCEEDED");
  // Two bytes a character: the UTF-16 length is under the cap, the UTF-8 length over it.
  const accented = { data: "é".repeat((MAX_RESPONSE_BYTES + 2) / 2) };
  assert.ok(jsonBounds(accented).low <= MAX_RESPONSE_BYTES && exact(accented) > MAX_RESPONSE_BYTES);
  assert.equal(responseSizeError(accented, doc, null)?.extensions.code, "MAX_RESPONSE_SIZE_EXCEEDED");
  // Six bytes a character (escaped control characters): refused although its UTF-16 length is a sixth of the cap.
  const escaped = { data: "\u0001".repeat(MAX_RESPONSE_BYTES / 6) };
  assert.equal(responseSizeError(escaped, doc, null)?.extensions.code, "MAX_RESPONSE_SIZE_EXCEEDED");
});

test("an answer far over the cap is refused after reading about the cap's worth of it, without writing any of it", () => {
  const LONG = "x".repeat(262_144);
  let reads = 0;
  // 100,000 objects of 8 aliases of one long text: about 210 GB of JSON if it were written. Each read of a text is counted.
  const node = () => Object.defineProperties({}, Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`a${i}`, { enumerable: true, get: () => (reads++, LONG) }])));
  const answer = { data: { products: { nodes: Array.from({ length: 100_000 }, node) } } };
  const heapBefore = process.memoryUsage().heapUsed;
  const started = performance.now();
  const refusal = responseSizeError(answer, parseBounded("{ shop { name } }"), null);
  const elapsed = performance.now() - started;
  assert.deepEqual(refusal, {
    message: `Response exceeds the maximum size of ${MAX_RESPONSE_BYTES} bytes`,
    extensions: { code: "MAX_RESPONSE_SIZE_EXCEEDED", maxResponseBytes: MAX_RESPONSE_BYTES },
  });
  // 16 MiB is 64 such texts; the check stops at the 65th.
  assert.ok(reads <= 65, `${reads} texts read`);
  assert.ok(process.memoryUsage().heapUsed - heapBefore < 32 * 1024 * 1024, "no copy of the answer was built");
  assert.ok(elapsed < 1000, `${elapsed} ms`);
});

test("a BigInt under the cap still throws JSON.stringify's TypeError, as before", () => {
  assert.throws(() => responseSizeError({ data: { n: 1n } }, parseBounded("{ shop { name } }"), null), TypeError);
});
