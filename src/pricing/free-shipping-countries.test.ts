// Free shipping "Selected countries": a discount that lists countries applies only to a destination among them.
// The cases are crates/pricing/tests/fixtures/free-shipping-countries.json, so every layer is judged on the same requests.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { priceCart } from "../cart/pricing.ts";
import { priceRequest } from "./engine.ts";
import type { EngineDiscount, EngineRequest } from "./engine.ts";

type Case = { name: string; request: Record<string, unknown>; expect: { total_minor: string; shipping_discount_minor: string; reasons: (string | null)[] } };
const cases: Case[] = JSON.parse(readFileSync(new URL("../../crates/pricing/tests/fixtures/free-shipping-countries.json", import.meta.url), "utf8"));

/** A wire request as a TypeScript caller writes it: camelCase names, money as bigint. */
const fromWire = (value: unknown, key = ""): unknown => {
  if (Array.isArray(value)) return value.map((v) => fromWire(v, key));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => {
      const name = k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
      return [name, fromWire(v, name)];
    }));
  }
  return key.endsWith("Minor") && typeof value === "string" ? BigInt(value) : value;
};

const expected = ({ expect }: Case) => ({
  totalMinor: BigInt(expect.total_minor),
  shippingDiscountMinor: BigInt(expect.shipping_discount_minor),
  discounts: expect.reasons.map((reason) => ({ applicable: reason === null, reason })),
});

/** The compiled module on its own, with no TypeScript between the fixture's JSON and the engine. */
function moduleRun(request: unknown) {
  const wasm = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(new URL("./engine.wasm", import.meta.url))), {}).exports as unknown as {
    memory: WebAssembly.Memory; alloc(len: number): number; dealloc(ptr: number, len: number): void; price(ptr: number, len: number): number;
  };
  const input = new TextEncoder().encode(JSON.stringify(request));
  const ptr = wasm.alloc(input.length);
  new Uint8Array(wasm.memory.buffer, ptr, input.length).set(input);
  const out = wasm.price(ptr, input.length);
  const length = new DataView(wasm.memory.buffer).getUint32(out, true);
  const answer = JSON.parse(new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, out + 4, length)));
  wasm.dealloc(out, 4 + length);
  return answer as { total_minor: string; shipping_discount_minor: string; discounts: { applicable: boolean; reason: string | null }[] };
}

test("engine.wasm: every fixture case gives its total and reasons", () => {
  for (const c of cases) {
    const out = moduleRun(c.request);
    assert.deepEqual({
      total_minor: out.total_minor,
      shipping_discount_minor: out.shipping_discount_minor,
      reasons: out.discounts.map((d) => d.reason),
    }, c.expect, c.name);
    assert.ok(out.discounts.every((d) => d.applicable === (d.reason === null)), c.name);
  }
});

test("priceRequest: every fixture case gives its total and reasons", () => {
  assert.ok(cases.length > 0);
  for (const c of cases) {
    const out = priceRequest(fromWire(c.request) as EngineRequest);
    assert.deepEqual({
      totalMinor: out.totalMinor,
      shippingDiscountMinor: out.shippingDiscountMinor,
      discounts: out.discounts.map(({ applicable, reason }) => ({ applicable, reason })),
    }, expected(c), c.name);
  }
});

test("priceCart: every fixture case gives its total and reasons", () => {
  for (const c of cases) {
    const request = fromWire(c.request) as EngineRequest;
    const discounts: EngineDiscount[] = request.discounts ?? [];
    const codes = (request.codes ?? []).map((code) => ({ code, definition: discounts.find((d) => d.method === "code" && d.code?.toLowerCase() === code.toLowerCase())! }));
    const cart = priceCart(request.lines, codes, request.currency, {
      now: new Date(request.now * 1000),
      automatic: discounts.filter((d) => d.method === "automatic"),
      customer: request.customer,
      destination: request.destination,
      shipping: request.shipping,
    });
    const want = expected(c);
    assert.deepEqual({
      totalMinor: cart.engine.totalMinor,
      shippingDiscountMinor: cart.engine.shippingDiscountMinor,
      discounts: cart.applications.map(({ applicable, reason }) => ({ applicable, reason })),
    }, want, c.name);
    // What the cart answers for each entered code, in the order entered.
    assert.deepEqual(
      cart.discountCodes.map((d) => (d.applicable ? null : d.reason)),
      want.discounts.slice(0, codes.length).map((d) => d.reason),
      c.name,
    );
  }
});
