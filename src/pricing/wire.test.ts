// The pricing engine's wire codec (engine.ts `wire`) against the one it replaced: the recursive regular-expression copy below, kept here as
// the reference. Requests must encode to the same bytes, and answers must decode to the same values, bigint for bigint, in the same key order.
// The answers are the engine's own, for seeded random requests that use every field, plus answers altered the way a changed crate could alter them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { priceRequest, wire } from "./engine.ts";
import type { EngineDiscount, EngineRequest } from "./engine.ts";

// ---- the reference: engine.ts as it was at df85c746 ----
const snake = (key: string) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const camel = (key: string) => key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
function oldToWire(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(oldToWire);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [snake(k), oldToWire(v)]));
  }
  return value;
}
function oldFromWire(value: unknown, key = ""): unknown {
  if (Array.isArray(value)) return value.map((v) => oldFromWire(v, key));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [camel(k), oldFromWire(v, camel(k))]));
  }
  return key.endsWith("Minor") && typeof value === "string" ? BigInt(value) : value;
}

/** Text that tells a bigint from a string and keeps key order, so equal text is equal values in the same order. */
const text = (value: unknown) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? `${v}n` : v));

// The engine itself, called with the reference's bytes, for the answers to decode.
const engine = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(new URL("./engine.wasm", import.meta.url))), {}).exports as unknown as {
  memory: WebAssembly.Memory; alloc(n: number): number; dealloc(p: number, n: number): void; price(p: number, n: number): number;
};
function answerFor(requestText: string): unknown {
  const input = new TextEncoder().encode(requestText);
  const ptr = engine.alloc(input.length);
  new Uint8Array(engine.memory.buffer, ptr, input.length).set(input);
  const out = engine.price(ptr, input.length);
  const length = new DataView(engine.memory.buffer).getUint32(out, true);
  const answer = JSON.parse(new TextDecoder().decode(new Uint8Array(engine.memory.buffer, out + 4, length)));
  engine.dealloc(out, 4 + length);
  return answer;
}

function sameEncoding(request: unknown) {
  assert.equal(JSON.stringify(wire.encode(request)), JSON.stringify(oldToWire(request)), text(request));
}
function sameDecoding(answer: unknown) {
  assert.equal(text(wire.decode(answer)), text(oldFromWire(answer)), JSON.stringify(answer));
}

// ---- seeded random requests that use every field ----
let seed = 20261215;
const next = (n: number) => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed % n;
};
const pick = <T>(xs: readonly T[]) => xs[next(xs.length)];
const money = () => BigInt(next(4) === 0 ? 0 : next(50_000));
const maybe = <T>(make: () => T): T | undefined => (next(3) === 0 ? undefined : make());
const nullable = <T>(make: () => T): T | null | undefined => (next(4) === 0 ? null : maybe(make));
/** The same object with its keys in another order: the bytes must follow the caller's order, as before. */
function shuffled<T extends object>(o: T): T {
  const keys = Object.keys(o);
  for (let i = keys.length - 1; i > 0; i--) { const j = next(i + 1); [keys[i], keys[j]] = [keys[j], keys[i]]; }
  return Object.fromEntries(keys.map((k) => [k, (o as Record<string, unknown>)[k]])) as T;
}

function randomDiscount(i: number): EngineDiscount {
  const kind = pick(["percentage", "fixed_amount", "buy_x_get_y", "free_shipping"] as const);
  return shuffled({
    id: `d${i}`, title: maybe(() => pick(["10% off", "Tiered", "Frais de port offerts", "割引"])), method: pick(["code", "automatic"] as const),
    code: nullable(() => pick(["SAVE", "save", "FREESHIP", "BOGO"])), kind,
    class: kind === "free_shipping" ? "shipping" : pick(["product", "order"] as const),
    combinesWith: maybe(() => ({ product: next(2) === 0, order: maybe(() => next(2) === 0), shipping: next(2) === 0 })),
    basisPoints: maybe(() => pick([1, 500, 1000, 3333, 10_000])), amountMinor: nullable(money), currency: nullable(() => pick(["USD", "CAD", "EUR"])),
    appliesTo: maybe(() => pick(["all", "products", "collections"] as const)), productIds: maybe(() => ["p1", "p2"].slice(0, next(3))),
    collectionIds: maybe(() => ["c1"].slice(0, next(2))), customerIds: maybe(() => ["cust1"].slice(0, next(2))),
    minimumSubtotalMinor: nullable(money), minimumQuantity: maybe(() => next(4)), oncePerCustomer: maybe(() => next(2) === 0),
    usageLimit: nullable(() => next(5)), usedCount: maybe(() => next(5)), active: maybe(() => next(5) !== 0),
    startsAt: nullable(() => 1_700_000_000 - next(1000)), endsAt: nullable(() => 1_700_000_000 + next(1000) - 500),
    buyQuantity: maybe(() => 1 + next(3)), getQuantity: maybe(() => 1 + next(2)), getAppliesTo: maybe(() => pick(["all", "products"] as const)),
    getProductIds: maybe(() => ["p2"]), getCollectionIds: maybe(() => [] as string[]), maxShippingMinor: nullable(money),
    countries: maybe(() => pick([[], ["CA"], ["us", "FR"]])),
  });
}

function randomRequest(): EngineRequest {
  const rate = (id: string) => shuffled({
    id, name: pick(["Standard", "Express", "Retrait"]), kind: pick(["flat", "weight", "price", "pickup"] as const), amountMinor: money(),
    position: maybe(() => next(3)), minWeightGrams: nullable(() => next(2000)), maxWeightGrams: nullable(() => 2000 + next(2000)),
    minSubtotalMinor: nullable(money), maxSubtotalMinor: nullable(money), freeOverMinor: nullable(money),
  });
  return shuffled({
    currency: pick(["USD", "CAD", "EUR", "JPY"]), now: 1_700_000_000,
    lines: Array.from({ length: next(6) }, (_, i) => shuffled({
      id: `l${i}`, quantity: 1 + next(5), unitMinor: money(), compareAtMinor: nullable(money), productId: maybe(() => pick(["p1", "p2", "p3"])),
      collectionIds: maybe(() => ["c1", "c2"].slice(0, next(3))), requiresShipping: maybe(() => next(4) !== 0), weightGrams: maybe(() => next(3000)),
      scheduled: maybe(() => [{ priceMinor: money(), startsAt: 1_699_999_000, endsAt: next(2) ? null : 1_700_001_000 }]), giftCard: maybe(() => next(8) === 0), discountable: maybe(() => next(4) !== 0),
    })),
    codes: maybe(() => ["SAVE", "FREESHIP", "nope"].slice(0, next(4))),
    discounts: maybe(() => Array.from({ length: next(4) }, (_, i) => randomDiscount(i))),
    customer: maybe(() => ({ id: nullable(() => "cust1"), usedDiscountIds: maybe(() => ["d0"].slice(0, next(2))) })),
    destination: nullable(() => ({ country: pick(["US", "CA", "FR", "ca"]), region: nullable(() => pick(["CA", "US-NY", "QC"])) })),
    shipping: nullable(() => ({
      zones: maybe(() => [{ id: "z1", name: maybe(() => "North America"), position: maybe(() => 0), countries: ["US", "CA"], regions: maybe(() => ["US-NY"]), rates: [rate("r1"), rate("r2")] }]),
      pickup: maybe(() => [rate("pick")]), fallbackFlatMinor: maybe(money),
    })),
    tax: maybe(() => ({
      mode: pick(["none", "stripe"] as const), inclusive: maybe(() => next(2) === 0),
      stripe: nullable(() => ({ amountMinor: money(), lines: maybe(() => [{ title: "VAT", amountMinor: money(), basisPoints: nullable(() => 2000) }]), shippingAmountMinor: maybe(() => BigInt(next(300))) })),
    })),
    giftCards: maybe(() => Array.from({ length: next(3) }, (_, i) => ({ id: `g${i}`, balanceMinor: money() }))),
  }) as EngineRequest;
}

test("seeded random requests encode to the same bytes and their answers decode to the same values, in the same key order", () => {
  let priced = 0;
  let refused = 0;
  let withMoney = 0;
  let inclusive = 0;
  for (let i = 0; i < 4000; i++) {
    const request = randomRequest();
    sameEncoding(request);
    const answer = answerFor(JSON.stringify(oldToWire(request)));
    sameDecoding(answer);
    if ((answer as { error?: unknown }).error) refused++;
    else {
      priced++;
      if ((answer as { discounts: unknown[]; gift_cards: unknown[]; shipping: { options: unknown[] } }).discounts.length) withMoney++;
      if ((answer as { subtotal_net_minor?: string }).subtotal_net_minor !== undefined) inclusive++;
    }
  }
  // Worth something only if it reaches priced answers with discounts, and refusals.
  assert.ok(priced > 1000, `only ${priced} requests were priced`);
  assert.ok(withMoney > 500, `only ${withMoney} answers had discounts`);
  assert.ok(refused > 20, `only ${refused} requests were refused`);
  assert.ok(inclusive > 300, `only ${inclusive} answers were tax-inclusive`);
});

test("priceRequest gives the reference's answer: money as bigint, key for key", () => {
  for (let i = 0; i < 500; i++) {
    const request = randomRequest();
    const answer = answerFor(JSON.stringify(oldToWire(request)));
    if ((answer as { error?: unknown }).error) continue;
    // Keep the former TypeScript country filter as a reference for the Rust implementation.
    const stripped = { ...request, ...(request.discounts ? { discounts: request.discounts.map(({ countries, ...d }) => {
      const country = request.destination?.country.toUpperCase();
      return countries?.length && !(country && countries.some((c) => c.toUpperCase() === country)) ? { ...d, active: false } : d;
    }) } : {}) };
    assert.equal(text(priceRequest(request)), text(oldFromWire(answerFor(JSON.stringify(oldToWire(stripped))))));
  }
});

test("a local delivery alongside pickup competes as a delivery when applying a shipping ceiling", () => {
  const request: EngineRequest = {
    currency: "USD", now: 10, lines: [{ id: "a", quantity: 1, unitMinor: 10000n, requiresShipping: true }],
    destination: { country: "US" },
    shipping: {
      zones: [{ id: "us", countries: ["US"], rates: [{ id: "ground", name: "Ground", kind: "flat", amountMinor: 2000n }] }],
      pickup: [
        { id: "pickup", name: "Collect", kind: "pickup", amountMinor: 0n },
        { id: "local:town", name: "Local", kind: "flat", amountMinor: 400n },
      ],
    },
    discounts: [{ id: "free", method: "automatic", class: "shipping", kind: "free_shipping", maxShippingMinor: 1000n }],
  };
  const result = priceRequest(request);
  assert.deepEqual(result, oldFromWire(answerFor(JSON.stringify(oldToWire(request)))));
  assert.equal(result.shipping.selectedId, "local:town");
  assert.equal(result.shippingDiscountMinor, 400n);
  assert.equal(result.totalMinor, 10000n);
});

test("both Wasm entry points price the eligible selected rate after hides, caps and gift cards", () => {
  const rates = [
    { id: "ground", name: "Ground", kind: "flat" as const, amountMinor: 500n },
    { id: "rush", name: "Rush", kind: "flat" as const, amountMinor: 1500n },
  ];
  for (const [id, hiddenIds, selected, payable] of [
    ["rush", [], "rush", 2200n],
    ["rush", ["rush"], "ground", 700n],
    ["ground", ["ground"], "rush", 2200n],
    ["stale", [], "ground", 700n],
    ["rush", ["rush", "ground"], null, 700n],
  ] as const) {
    const request: EngineRequest = {
      currency: "USD", now: 10, lines: [{ id: "a", quantity: 1, unitMinor: 1000n, requiresShipping: true }],
      shipping: { selectedId: id, hiddenIds, zones: [{ id: "us", countries: ["US"], rates }] },
      destination: { country: "US" }, giftCards: [{ id: "gc", balanceMinor: 300n }],
      discounts: [{ id: "free", method: "automatic", class: "shipping", kind: "free_shipping", maxShippingMinor: 700n }],
    };
    const result = priceRequest(request);
    assert.deepEqual(result, oldFromWire(answerFor(JSON.stringify(oldToWire(request)))));
    assert.equal(result.shipping.selectedId, selected);
    assert.equal(result.shipping.covered, selected !== null);
    assert.equal(result.shipping.options.length, rates.length - hiddenIds.length);
    assert.equal(result.payableMinor, payable);
  }
});

test("stored discounts agree with named Rust inputs on eligibility, allocations and malformed fields", () => {
  const offer: Required<EngineDiscount> = {
    id: "sale", title: "Été", method: "code", code: "SUMMER", kind: "fixed_amount", class: "product",
    combinesWith: { product: false, order: true, shipping: true }, basisPoints: 0, amountMinor: 259n, currency: "USD",
    appliesTo: "collections", productIds: [], collectionIds: ["summer"], customerIds: ["buyer"],
    minimumSubtotalMinor: 2100n, minimumQuantity: 2, oncePerCustomer: true, usageLimit: 10, usedCount: 9,
    active: true, startsAt: 5, endsAt: 15, buyQuantity: 0, getQuantity: 0, getAppliesTo: "all",
    getProductIds: [], getCollectionIds: [], maxShippingMinor: null, countries: [],
  };
  const request = (discount: EngineDiscount): EngineRequest => ({
    currency: "USD", now: 10, lines: [{ id: "a", quantity: 2, unitMinor: 1250n, collectionIds: ["summer"] }],
    codes: ["summer"], customer: { id: "buyer" },
    discounts: [discount, { id: "auto", method: "automatic", class: "order", kind: "percentage", basisPoints: 500, combinesWith: { product: true } }],
  });
  const reversed = Object.fromEntries(Object.entries(offer).reverse()) as EngineDiscount;
  const hidden = Object.defineProperty({ ...offer, extraField: true }, "active", { value: false, enumerable: false });
  for (const row of [offer, reversed, hidden, { ...offer, usedCount: 10 }, { ...offer, active: undefined }, { ...offer, extraField: true }]) {
    const result = priceRequest(request(row));
    assert.equal(text(result), text(oldFromWire(answerFor(JSON.stringify(oldToWire(request(row)))))));
    assert.equal(result.discounts.find(d => d.id === "sale")?.applicable, row.usedCount !== 10);
  }
  const malformed = request({ ...offer, usageLimit: 1.25 });
  const named = answerFor(JSON.stringify(oldToWire(malformed))) as { error: { code: string; message: string } };
  assert.equal(named.error.code, "INVALID_REQUEST");
  assert.throws(() => priceRequest(malformed), { name: "PricingError", ...named.error });
});

test("values the request types do not name encode as before: undefined dropped, null kept, unknown keys renamed, holes and odd values", () => {
  const sparse = [1n, , 3n]; // eslint-disable-line no-sparse-arrays
  const cases: unknown[] = [
    { currency: "USD", now: 0, lines: [], extraField: { deepCamelKey: [1n, undefined, null, "x"] }, alreadySnake: 1, ABC: true, a1B2: "k" },
    { lines: [undefined, null, 0, "", false, { unitMinor: 1n, notes: undefined }], tax: { mode: "none", stripe: null } },
    { now: Number.NaN, other: Number.POSITIVE_INFINITY, neg: -0, date: new Date(0), map: new Map([["a", 1]]), set: new Set([1]) },
    { sparse, nested: [[1n, [2n]], { inArray: [{ deepMinor: 3n }] }] },
    JSON.parse('{"__proto__": {"amountMinor": 1}, "constructor": "x", "toString": 2}'),
    Object.assign(Object.create(null), { nullProtoKey: 1n }),
    [1n, { a: undefined }], 12n, "plain", null, 0,
  ];
  for (const c of cases) sameEncoding(c);
});

test("answers that are not exactly the crate's structs decode the generic way, as before", () => {
  const base = answerFor(JSON.stringify(oldToWire({
    currency: "USD", now: 1_700_000_000, lines: [{ id: "a", quantity: 2, unitMinor: 1000n, compareAtMinor: 1500n }],
    discounts: [{ id: "d", method: "automatic", kind: "percentage", class: "order", basisPoints: 1000 }],
    destination: { country: "US" }, shipping: { zones: [{ id: "z", countries: ["US"], rates: [{ id: "r", name: "Std", kind: "flat", amountMinor: 500n }] }] },
    tax: { mode: "stripe", stripe: { amountMinor: 80n, lines: [{ title: "Tax", amountMinor: 80n, basisPoints: 800 }] } }, giftCards: [{ id: "g", balanceMinor: 300n }],
  })));
  const clone = () => JSON.parse(JSON.stringify(base));
  sameDecoding(base);
  const alterations: ((a: any) => void)[] = [
    (a) => { a.new_total_minor = "5"; },
    (a) => { delete a.tax_minor; },
    (a) => { delete a.tax_minor; a.taxes_minor = "1"; },
    (a) => { a.lines[0].extra_field = { inner_minor: "7", list_value: ["8"] }; },
    (a) => { delete a.lines[0].allocations; },
    (a) => { a.lines.push(null, "x", 3, ["9"]); },
    (a) => { a.lines[0].unit_minor = 1000; },
    (a) => { a.lines[0].compare_at_minor = null; },
    (a) => { a.lines[0].list_minor = { nested_minor: "2" }; },
    (a) => { a.discounts[0].value_amount_minor = ["1", "2"]; },
    (a) => { a.shipping.options = null; },
    (a) => { a.shipping.options[0].free = { deep_key: "x" }; },
    (a) => { a.shipping = "none"; },
    (a) => { a.tax.lines[0].basis_points = { a_b: 1 }; },
    (a) => { a.gift_cards = { not_a_list_minor: "4" }; },
    (a) => { a.engine_version = ["v", { x_y: "1" }]; },
    (a) => { Object.defineProperty(a, "__proto__", { value: { a_minor: "1" }, enumerable: true, configurable: true, writable: true }); },
  ];
  for (const alter of alterations) {
    const answer = clone();
    alter(answer);
    sameDecoding(answer);
  }
  for (const odd of [null, 0, "x", [], [{ a_minor: "1" }], { error: { code: "X", message: "m" } }]) sameDecoding(odd);
});

test("tax-inclusive answers decode their net amounts and the inclusive flag as bigint and boolean, key for key, and altered ones the generic way", () => {
  const request: EngineRequest = {
    currency: "GBP", now: 1_700_000_000, lines: [{ id: "a", quantity: 1, unitMinor: 12_000n }], shipping: { fallbackFlatMinor: 500n },
    tax: { mode: "stripe", inclusive: true, stripe: { amountMinor: 1_883n, shippingAmountMinor: 83n } },
  };
  const base = answerFor(JSON.stringify(oldToWire(request)));
  sameDecoding(base);
  const out = priceRequest(request);
  assert.deepEqual([out.subtotalNetMinor, out.shippingNetMinor, out.taxMinor, out.totalMinor, out.tax.inclusive], [10_200n, 417n, 1_883n, 12_500n, true]);
  assert.deepEqual(Object.keys(out).slice(5, 9), ["shippingDiscountMinor", "subtotalNetMinor", "shippingNetMinor", "taxMinor"]);
  const alterations: ((a: any) => void)[] = [
    (a) => { delete a.shipping_net_minor; },
    (a) => { a.tax.inclusive = { deep_key: "x" }; },
    (a) => { delete a.tax.inclusive; a.tax.included = true; },
    (a) => { a.subtotal_net_minor = 10_200; },
  ];
  for (const alter of alterations) {
    const answer = JSON.parse(JSON.stringify(base));
    alter(answer);
    sameDecoding(answer);
  }
});
