import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PricingError, priceRequest } from "./engine.ts";
import type { EngineRequest } from "./engine.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const hasCargo = Boolean(process.env.CI) || spawnSync("cargo", ["--version"], { cwd: join(root, "crates/pricing") }).status === 0;

test("the committed engine.wasm is what the crate builds to", { skip: hasCargo || process.env.CI ? false : "cargo is not installed here; CI runs this check", timeout: 600_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "pricing-wasm-"));
  try {
    execFileSync("sh", [join(root, "scripts/build-pricing-wasm.sh"), join(dir, "engine.wasm")], {
      cwd: root, env: { ...process.env, PRICING_TARGET_DIR: join(dir, "target") }, stdio: ["ignore", "inherit", "inherit"],
    });
    const fresh = readFileSync(join(dir, "engine.wasm"));
    const committed = readFileSync(new URL("./engine.wasm", import.meta.url));
    assert.ok(fresh.equals(committed), "src/pricing/engine.wasm is stale: run `sh scripts/build-pricing-wasm.sh` and commit the result");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("money crosses as bigint, and a request the engine refuses is a PricingError (a RangeError)", () => {
  const out = priceRequest({ currency: "USD", now: 1_700_000_000, lines: [{ id: "a", quantity: 3, unitMinor: 9_007_199_254_740_993n }] });
  assert.equal(out.subtotalMinor, 27_021_597_764_222_979n, "more than a double can hold");
  assert.equal(out.totalMinor, 27_021_597_764_222_979n);
  assert.throws(() => priceRequest({ currency: "usd", now: 0, lines: [] }), (e: unknown) => e instanceof PricingError && e instanceof RangeError && e.code === "INVALID_REQUEST");
  assert.throws(() => priceRequest({ currency: "USD", now: 0, lines: [{ id: "a", quantity: 2_147_483_647, unitMinor: 9_000_000_000_000_000_000n }] }), (e: unknown) => e instanceof PricingError && e.code === "OVERFLOW");
});

test("complete cart lines and named lines agree across sales, offer eligibility and shipping", () => {
  const line = {
    id: "a", quantity: 2, unitMinor: 1499n, compareAtMinor: 1799n, productId: "shirt",
    collectionIds: ["summer"], requiresShipping: true, weightGrams: 300, giftCard: false,
    discountable: true, scheduled: [{ priceMinor: 999n, startsAt: 10, endsAt: null }],
  };
  const request: EngineRequest = {
    currency: "USD", now: 11, lines: [line, { ...line, id: "b", discountable: false }],
    discounts: [{
      id: "sale", method: "automatic", kind: "percentage", class: "product",
      basisPoints: 1000, appliesTo: "collections", collectionIds: ["summer"],
    }],
    destination: { country: "US" },
    shipping: { zones: [{ id: "us", countries: ["US"], rates: [
      { id: "heavy", name: "Heavy", kind: "weight", minWeightGrams: 1200, amountMinor: 550n },
    ] }] },
  };
  const result = priceRequest(request);
  const named = request.lines.map(({ giftCard, ...rest }) => rest);
  assert.deepEqual(result, priceRequest({ ...request, lines: named }));
  const { discountable, ...own } = line;
  const inherited = Object.assign(Object.create({ discountable: false }), own);
  assert.deepEqual(priceRequest({ ...request, lines: [inherited] }), priceRequest({ ...request, lines: [own] }));
  assert.deepEqual(result.lines.map(l => l.totalMinor), [1798n, 1998n]);
  assert.equal(result.shippingMinor, 550n);
});

test("many calls in a row leave the module healthy", () => {
  for (let i = 0; i < 3000; i++) {
    const out = priceRequest({ currency: "USD", now: 1_700_000_000, lines: [{ id: "a", quantity: 1 + (i % 5), unitMinor: 199n }], shipping: { fallbackFlatMinor: 500n } });
    assert.equal(out.totalMinor, BigInt((1 + (i % 5)) * 199 + 500));
  }
});

test("gift cards pay the total after shipping, in the order entered, and cross as bigint without moving the total", () => {
  const request = { currency: "USD", now: 1_700_000_000, lines: [{ id: "a", quantity: 2, unitMinor: 1_000n }], shipping: { fallbackFlatMinor: 500n } };
  const plain = priceRequest(request);
  assert.deepEqual([plain.totalMinor, plain.giftCardMinor, plain.payableMinor, plain.giftCards], [2_500n, 0n, 2_500n, []]);

  const paid = priceRequest({ ...request, giftCards: [{ id: "g1", balanceMinor: 1_200n }, { id: "g2", balanceMinor: 9_007_199_254_740_993n }] });
  assert.equal(paid.totalMinor, 2_500n);
  assert.equal(paid.giftCardMinor, 2_500n);
  assert.equal(paid.payableMinor, 0n);
  assert.deepEqual(paid.giftCards, [
    { id: "g1", appliedMinor: 1_200n, balanceAfterMinor: 0n },
    { id: "g2", appliedMinor: 1_300n, balanceAfterMinor: 9_007_199_254_739_693n },
  ]);
  assert.throws(() => priceRequest({ ...request, giftCards: [{ id: "g", balanceMinor: -1n }] }), (e: unknown) => e instanceof PricingError && e.code === "NEGATIVE_AMOUNT");
  assert.throws(() => priceRequest({ ...request, giftCards: [{ id: "g", balanceMinor: 1n }, { id: "g", balanceMinor: 1n }] }), (e: unknown) => e instanceof PricingError && e.code === "DUPLICATE_GIFT_CARD");
});

test("a tax-inclusive market charges the gross, reports the tax inside it with the net amounts, and refuses tax above the gross", () => {
  const request: EngineRequest = {
    currency: "EUR", now: 1_700_000_000, lines: [{ id: "a", quantity: 3, unitMinor: 999n }], shipping: { fallbackFlatMinor: 595n },
    discounts: [{ id: "d", method: "automatic", kind: "percentage", class: "order", basisPoints: 1000 }],
  };
  const exclusive = priceRequest({ ...request, tax: { mode: "stripe", stripe: { amountMinor: 525n, shippingAmountMinor: 95n } } });
  const inclusive = priceRequest({ ...request, tax: { mode: "stripe", inclusive: true, stripe: { amountMinor: 525n, shippingAmountMinor: 95n } } });
  assert.deepEqual([exclusive.discountMinor, exclusive.totalMinor, exclusive.subtotalNetMinor, exclusive.tax.inclusive], [300n, 3_817n, undefined, undefined]);
  assert.deepEqual([inclusive.discountMinor, inclusive.totalMinor, inclusive.taxMinor, inclusive.tax.inclusive], [300n, 3_292n, 525n, true]);
  assert.deepEqual([inclusive.subtotalNetMinor, inclusive.shippingNetMinor], [2_567n, 500n]);
  assert.equal(inclusive.subtotalNetMinor! - inclusive.discountMinor + inclusive.shippingNetMinor! + inclusive.taxMinor, inclusive.totalMinor);
  assert.throws(() => priceRequest({ ...request, tax: { mode: "stripe", inclusive: true, stripe: { amountMinor: 700n, shippingAmountMinor: 600n } } }),
    (e: unknown) => e instanceof PricingError && e.code === "TAX_EXCEEDS_GROSS");
});

test("large entitlement lists preserve cart order, exclusions, and one allocation per eligible line", () => {
  const lines = Array.from({ length: 100 }, (_, i) => ({
    id: String(i), quantity: 1, unitMinor: BigInt(101 + i % 5),
    productId: i % 2 ? "a" : "b", collectionIds: i % 2 ? ["c", "d", "c"] : ["d"],
    giftCard: i === 9, discountable: i !== 11,
  }));
  const padding = Array.from({ length: 250 }, (_, i) => "unused-" + i);
  for (const kind of ["percentage", "buy_x_get_y"] as const) {
    const price = (extra: string[]) => priceRequest({
      currency: "USD", now: 1, lines,
      discounts: [{
        id: "offer", method: "automatic", class: "product", kind, basisPoints: 3333,
        appliesTo: "collections", collectionIds: [...extra, "d", "c", "d"],
        buyQuantity: 3, getQuantity: 1, getAppliesTo: "products", getProductIds: [...extra, "a", "a"],
      }],
    });
    const result = price(padding);
    assert.deepEqual(result, price([]));
    assert.ok(result.discountMinor > 0n);
    assert.deepEqual(result.lines[9].allocations, []);
    assert.deepEqual(result.lines[11].allocations, []);
    assert.ok(result.lines.every((line) => line.allocations.length <= 1));
  }
});

test("overlapping buy/get offers recheck minimums after free units leave the qualifying pool", () => {
  for (const count of [4, 20, 100]) {
    const lines = Array.from({ length: count }, (_, i) => ({
      id: String(i), quantity: 1, unitMinor: 100n, collectionIds: ["other", "sale", "sale"],
    }));
    const price = (collectionIds: string[]) => {
      const scope = {
        method: "automatic", appliesTo: "collections", collectionIds, combinesWith: { product: true, order: true },
      } as const;
      const offer = {
        ...scope, kind: "buy_x_get_y", class: "product", buyQuantity: 3, getQuantity: 1, minimumQuantity: count,
      } as const;
      return priceRequest({
        currency: "USD", now: 1, lines,
        discounts: [
          { ...offer, id: "a", basisPoints: 10000 },
          { ...offer, id: "b", basisPoints: 5000 },
          { ...offer, id: "c", basisPoints: 2500 },
          { ...scope, id: "d", kind: "percentage", class: "order", basisPoints: 1000, minimumQuantity: count * 3 / 4 },
        ],
      });
    };
    const result = price([...Array.from({ length: count - 1 }, (_, i) => "unused-" + i), "sale"]);
    assert.deepEqual(result, price(["sale"]));
    assert.deepEqual(result.discounts.map((d) => [d.id, d.reason, d.amountMinor]), [
      ["a", null, BigInt(count / 4) * 100n],
      ["b", "DISCOUNT_QUANTITY_NOT_IN_RANGE", 0n],
      ["c", "DISCOUNT_QUANTITY_NOT_IN_RANGE", 0n],
      ["d", null, BigInt(count * 3 / 4) * 10n],
    ]);
    assert.deepEqual(result.lines.map((line) => line.totalMinor), lines.map((_, i) => i < count / 4 ? 0n : 90n));
  }
});

test("collection offers share membership while buy/get units, rounding and exclusions stay per offer", () => {
  for (const count of [15, 16, 100]) {
    const lines = Array.from({ length: count }, (_, i) => ({
      id: String(i), quantity: 2, unitMinor: BigInt(101 + i),
      collectionIds: i % 2 ? ["buy", "both", "buy"] : ["both", "get", "get"],
      giftCard: i === 0, discountable: i !== 1,
    }));
    const scope = {
      method: "automatic", class: "product", appliesTo: "collections",
      combinesWith: { product: true, order: true },
    } as const;
    const price = (padding: string[]) => priceRequest({
      currency: "USD", now: 1, lines,
      discounts: [
        { ...scope, id: "a", kind: "buy_x_get_y", basisPoints: 10000, collectionIds: [...padding, "buy", "buy"],
          buyQuantity: 2, getQuantity: 1, getAppliesTo: "collections", getCollectionIds: [...padding, "get", "get"] },
        { ...scope, id: "b", kind: "percentage", basisPoints: 3333, collectionIds: [...padding, "buy", "both", "get"] },
        { ...scope, id: "c", kind: "percentage", basisPoints: 1250, collectionIds: [...padding, "get"] },
        { ...scope, id: "d", kind: "percentage", basisPoints: 2500, collectionIds: ["missing"] },
        { ...scope, id: "e", kind: "percentage", basisPoints: 100, collectionIds: [...Array<string>(20).fill("unused"), "buy"] },
      ],
    });
    const result = price([]);
    // The same cart can have fewer or more memberships than offer targets.
    // With 248 extra IDs the buy and get lists have 250 targets and offer b has 251.
    for (const size of [15, 20, 247, 248, 250]) {
      const padding = Array.from({ length: size }, (_, i) => "unused-" + i);
      assert.deepEqual(price(padding), result);
    }
    assert.deepEqual(result.lines[0].allocations, []);
    assert.deepEqual(result.lines[1].allocations, []);
    assert.equal(result.lines[2].totalMinor, 0n);
    assert.equal(result.discounts[3].reason, "DISCOUNT_NO_ENTITLED_LINE_ITEMS");
    assert.ok(result.discounts[4].applicable);
  }
});

test("shared collection matches preserve separate buy and get scopes and later memberships", () => {
  const common = 'shared"/🧢';
  const lines = Array.from({ length: 20 }, (_, i) => ({
    id: String(i), quantity: 2, unitMinor: 500n, giftCard: i === 0, discountable: i !== 1,
    collectionIds: i % 2 ? [common] : [common, "last", "last"],
  }));
  const scope = {
    method: "automatic", class: "product", appliesTo: "collections", combinesWith: { product: true },
  } as const;
  const price = (getIds: string[], padding: string[]) => priceRequest({
    currency: "USD", now: 1, lines,
    discounts: [
      ...["one", "two", "three", "four"].map(id => ({
        ...scope, id, kind: "percentage" as const, basisPoints: 100, collectionIds: [common, ...padding],
      })),
      { ...scope, id: "bundle", kind: "buy_x_get_y", basisPoints: 10000, buyQuantity: 2, getQuantity: 1,
        collectionIds: [common, ...padding], getAppliesTo: "collections", getCollectionIds: [...getIds, ...padding] },
    ],
  });
  for (const ids of [[common], ["last"], [...Array<string>(250).fill("unused"), "last"]]) {
    const result = price(ids, []);
    // Padding every scope beyond the index limit forces an independent scan.
    assert.deepEqual(result, price(ids, Array<string>(250).fill("unused")));
    assert.ok(result.discounts.at(-1)?.applicable);
    assert.deepEqual(result.lines[0].allocations, []);
    assert.deepEqual(result.lines[1].allocations, []);
  }
});

test("personalized lines share collection eligibility without sharing balances or losing rejection reasons", () => {
  const scope = {
    method: "automatic", class: "product", kind: "percentage", basisPoints: 375,
    appliesTo: "collections", combinesWith: { product: true },
  } as const;
  for (const split of [false, true]) {
    const lines = Array.from({ length: 24 }, (_, i) => ({
      id: String(i), quantity: 2, unitMinor: BigInt(101 + i), giftCard: i === 0, discountable: i !== 1,
      collectionIds: i < 2 ? ["excluded"] : split && i === 23 ? ["other"] : ["new", "sale", "new"],
    }));
    const price = (padding: string[]) => priceRequest({
      currency: "USD", now: 1, lines,
      discounts: [
        { ...scope, id: "a", collectionIds: ["sale", ...padding] },
        { ...scope, id: "b", collectionIds: ["new", ...padding] },
        { ...scope, id: "c", collectionIds: ["excluded", ...padding], minimumQuantity: 1 },
        { ...scope, id: "d", collectionIds: ["other", ...padding] },
        { ...scope, id: "bundle", kind: "buy_x_get_y", basisPoints: 10000, buyQuantity: 2, getQuantity: 1,
          collectionIds: ["new", ...padding], getAppliesTo: "collections", getCollectionIds: ["sale", ...padding] },
      ],
    });
    const result = price([]);
    assert.deepEqual(result, price(Array<string>(250).fill("unused")));
    assert.equal(result.discounts[2].reason, "DISCOUNT_QUANTITY_NOT_IN_RANGE");
    assert.equal(result.discounts[3].applicable, split);
    assert.equal(result.discounts[4].applicable, true);
    assert.deepEqual(result.lines[0].allocations, []);
    assert.deepEqual(result.lines[1].allocations, []);
  }
});

test("importing engine.ts does not compile engine.wasm until the first pricing call, and compiles once thereafter", () => {
  const engineUrl = new URL("./engine.ts", import.meta.url).href;
  const wasmUrl = new URL("./engine.wasm", import.meta.url).href;
  const out = execFileSync(process.execPath, [
    "--input-type=module",
    "-e",
    `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const wasmBytes = fs.readFileSync(new URL(${JSON.stringify(wasmUrl)}));
      let reads = 0;
      let compiles = 0;
      const origRead = fs.readFileSync;
      fs.readFileSync = function (path, ...rest) {
        if (String(path).endsWith("/engine.wasm")) reads++;
        return origRead.call(this, path, ...rest);
      };
      syncBuiltinESMExports();
      const OrigModule = WebAssembly.Module;
      WebAssembly.Module = new Proxy(OrigModule, {
        construct(target, args, newTarget) {
          if (args[0] && Buffer.from(args[0]).equals(wasmBytes)) compiles++;
          return Reflect.construct(target, args, newTarget);
        },
      });
      const mod = await import(${JSON.stringify(engineUrl)});
      const afterImport = { reads, compiles };
      const first = mod.priceRequest({ currency: "USD", now: 1, lines: [{ id: "a", quantity: 1, unitMinor: 500n }] });
      const afterFirst = { reads, compiles };
      const second = mod.priceRequest({ currency: "USD", now: 1, lines: [{ id: "a", quantity: 2, unitMinor: 500n }] });
      const afterSecond = { reads, compiles };
      console.log(JSON.stringify({ afterImport, afterFirst, afterSecond, firstTotal: String(first.totalMinor), secondTotal: String(second.totalMinor) }));
    `,
  ], { encoding: "utf8" }).trim();
  assert.deepEqual(JSON.parse(out), {
    afterImport: { reads: 0, compiles: 0 },
    afterFirst: { reads: 1, compiles: 1 },
    afterSecond: { reads: 1, compiles: 1 },
    firstTotal: "500",
    secondTotal: "1000",
  });
});
