import assert from "node:assert/strict";
import { test } from "node:test";
import { priceCart, type CartPricing, type PriceContext, type PriceDiscount } from "../cart/pricing.ts";
import type { EngineDiscount } from "../pricing/engine.ts";
import {
  priceCartWithFunctions,
  type ExecutedFunctionOutput,
  type FunctionDiscountMeta,
  type MergeLine,
} from "./merge.ts";
import { validateDiscountFunctionOutput, type ValidatedRunResult } from "./output.ts";

const NOW = new Date(1_700_000_000 * 1000);

const LINE_A: MergeLine = {
  id: "line-a",
  gid: "gid://shopify/CartLine/101",
  quantity: 2,
  unitMinor: 2_000n, // $20.00 x 2 = $40.00
  productId: "prod-a",
  collectionIds: ["col-shirts"],
  requiresShipping: true,
  weightGrams: 300,
};

const LINE_B: MergeLine = {
  id: "line-b",
  gid: "gid://shopify/CartLine/102",
  quantity: 3,
  unitMinor: 1_000n, // $10.00 x 3 = $30.00
  productId: "prod-b",
  collectionIds: ["col-hats"],
  requiresShipping: true,
  weightGrams: 150,
};

const LINE_C: MergeLine = {
  id: "line-c",
  gid: "gid://shopify/CartLine/103",
  quantity: 1,
  unitMinor: 3_000n, // $30.00 x 1 = $30.00
  productId: "prod-c",
  collectionIds: ["col-shoes"],
  requiresShipping: true,
  weightGrams: 500,
};

function makeFn(overrides: Partial<FunctionDiscountMeta> = {}): FunctionDiscountMeta {
  return {
    id: overrides.id ?? "fn-1",
    handle: overrides.handle ?? "custom-promo",
    title: overrides.title ?? "Custom Function Promo",
    discountClasses: overrides.discountClasses ?? ["PRODUCT", "ORDER"],
    combinesWith: overrides.combinesWith ?? { product: false, order: false, shipping: false },
  };
}

function validated(payload: unknown, classes: readonly ("PRODUCT" | "ORDER")[] = ["PRODUCT", "ORDER"]): ValidatedRunResult {
  const res = validateDiscountFunctionOutput(JSON.stringify(payload), classes);
  if (!res.ok) assert.fail(res.message);
  return res.result;
}

function assertInvariants(pricing: CartPricing) {
  assert.equal(pricing.totalMinor, pricing.subtotalMinor - pricing.discountMinor);
  assert.equal(pricing.checkoutChargeMinor, pricing.subtotalMinor);

  let sumLineDiffs = 0n;
  let sumAllAllocations = 0n;
  let sumLineLevelTotals = 0n;
  const orderKeys = new Set(pricing.applications.filter((a) => a.class === "order").map((a) => a.key));

  for (const line of pricing.lines) {
    assert.ok(line.totalMinor >= 0n, `line ${line.id} totalMinor went negative`);
    const lineDiff = line.subtotalMinor - line.totalMinor;
    sumLineDiffs += lineDiff;

    let lineAllocSum = 0n;
    let nonOrderAllocSum = 0n;
    for (const [key, amount] of line.allocations) {
      assert.ok(amount > 0n);
      lineAllocSum += amount;
      if (!orderKeys.has(key)) nonOrderAllocSum += amount;
    }
    assert.equal(lineAllocSum, lineDiff, `line ${line.id} allocations do not sum to subtotal - total`);
    assert.equal(line.lineLevelTotalMinor, line.subtotalMinor - nonOrderAllocSum);
    sumAllAllocations += lineAllocSum;
    sumLineLevelTotals += line.lineLevelTotalMinor;
  }

  assert.equal(sumLineDiffs, pricing.discountMinor);
  assert.equal(sumAllAllocations, pricing.discountMinor);
  assert.equal(pricing.lineLevelSubtotalMinor, sumLineLevelTotals);
}

// ---- Fast path & immutability --------------------------------------------------------------------

test("delegates directly to priceCart when functionOutputs is empty", () => {
  const discounts: PriceDiscount[] = [
    { code: "SAVE10", value: { kind: "percentage", basisPoints: 1000 }, minimumMinor: 0n },
  ];
  const ctx: PriceContext = { now: NOW };
  const direct = priceCart([LINE_A, LINE_B], discounts, "USD", ctx);
  const merged = priceCartWithFunctions([LINE_A, LINE_B], discounts, "USD", ctx, []);
  assert.deepEqual(merged, direct);
  assertInvariants(merged);
});

test("does not mutate caller lines or collectionIds arrays", () => {
  const lineCopy: MergeLine = { ...LINE_A, collectionIds: ["col-shirts"] };
  const fnOut: ExecutedFunctionOutput = {
    fn: makeFn(),
    output: validated({
      operations: [
        {
          productDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              {
                targets: [{ cartLine: { id: LINE_A.gid } }],
                value: { percentage: { value: 25 } },
              },
            ],
          },
        },
      ],
    }),
  };
  const pricing = priceCartWithFunctions([lineCopy], [], "USD", { now: NOW }, [fnOut]);
  assertInvariants(pricing);
  assert.deepEqual(lineCopy.collectionIds, ["col-shirts"]);
  assert.equal(pricing.discountMinor, 1_000n);
});

// ---- Product discounts: percentage, fixedAmount, partial quantity, strategies --------------------

test("product percentage discount: full line and partial cartLine.quantity", () => {
  const fullOut: ExecutedFunctionOutput = {
    fn: makeFn({ id: "fn-pct-full", title: "20% Off Shirts" }),
    output: validated({
      operations: [
        {
          productDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              {
                message: "20% off",
                targets: [{ cartLine: { id: LINE_A.gid } }],
                value: { percentage: { value: 20 } },
              },
            ],
          },
        },
      ],
    }),
  };
  const full = priceCartWithFunctions([LINE_A, LINE_B], [], "USD", { now: NOW }, [fullOut]);
  assertInvariants(full);
  assert.equal(full.discountMinor, 800n); // 20% of $40
  assert.equal(full.lines[0].totalMinor, 3_200n);
  assert.equal(full.lines[0].lineLevelTotalMinor, 3_200n);
  assert.equal(full.lines[1].totalMinor, 3_000n);
  assert.equal(full.applications.length, 1);
  assert.deepEqual(full.applications[0], {
    key: "function:fn-pct-full:0",
    id: null,
    functionId: "fn-pct-full",
    method: "automatic",
    code: null,
    title: "20% off",
    kind: "percentage",
    class: "product",
    applicable: true,
    reason: null,
    amountMinor: 800n,
    shippingAmountMinor: 0n,
    value: { kind: "percentage", basisPoints: 2000 },
  });

  // Partial quantity: 20% off only 1 unit of LINE_A ($20) and 2 units of LINE_B ($20)
  const partialOut: ExecutedFunctionOutput = {
    fn: makeFn({ id: "fn-pct-partial" }),
    output: validated({
      operations: [
        {
          productDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              {
                targets: [
                  { cartLine: { id: LINE_A.gid, quantity: 1 } },
                  { cartLine: { id: LINE_B.gid, quantity: 2 } },
                ],
                value: { percentage: { value: 20 } },
              },
            ],
          },
        },
      ],
    }),
  };
  const partial = priceCartWithFunctions([LINE_A, LINE_B], [], "USD", { now: NOW }, [partialOut]);
  assertInvariants(partial);
  assert.equal(partial.discountMinor, 800n); // 20% of $20 (400) + 20% of $20 (400)
  assert.equal(partial.lines[0].allocations.get("function:fn-pct-partial:0"), 400n);
  assert.equal(partial.lines[1].allocations.get("function:fn-pct-partial:0"), 400n);
  assert.equal(partial.applications[0].title, "Custom Function Promo"); // fallback to fn.title
  assert.equal(partial.applications[0].kind, "percentage");
});

test("product fixedAmount: appliesToEachItem true vs false, capping, and multi-line consolidation", () => {
  // appliesToEachItem: true across two lines, with $15 off each (exceeds LINE_B $10 unit price -> capped per unit)
  const eachOut: ExecutedFunctionOutput = {
    fn: makeFn({ id: "fn-each" }),
    output: validated({
      operations: [
        {
          productDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              {
                message: "$15 off each",
                targets: [
                  { cartLine: { id: LINE_A.gid, quantity: 1 } }, // 1 x $15 = $15 off $40
                  { cartLine: { id: LINE_B.gid, quantity: 2 } }, // 2 x min($15, $10) = $20 off $30 (3rd unit untouched!)
                ],
                value: { fixedAmount: { amount: "15.00", appliesToEachItem: true } },
              },
            ],
          },
        },
      ],
    }),
  };
  const each = priceCartWithFunctions([LINE_A, LINE_B], [], "USD", { now: NOW }, [eachOut]);
  assertInvariants(each);
  assert.equal(each.discountMinor, 3_500n); // 1500 + 2000
  assert.equal(each.lines[0].totalMinor, 2_500n); // 4000 - 1500
  assert.equal(each.lines[1].totalMinor, 1_000n); // 3000 - 2000 (3rd unit stays $10)
  assert.equal(each.applications.length, 1);
  assert.equal(each.applications[0].key, "function:fn-each:0");
  assert.equal(each.applications[0].amountMinor, 3_500n);
  assert.deepEqual(each.applications[0].value, { kind: "fixed_amount", amountMinor: 1_500n, currency: "USD" });
  assert.equal(each.lines[0].allocations.get("function:fn-each:0"), 1_500n);
  assert.equal(each.lines[1].allocations.get("function:fn-each:0"), 2_000n);

  // appliesToEachItem: false distributed proportionally across LINE_A ($40) and LINE_B ($30)
  const spreadOut: ExecutedFunctionOutput = {
    fn: makeFn({ id: "fn-spread" }),
    output: validated({
      operations: [
        {
          productDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              {
                message: "$7 off bundle",
                targets: [{ cartLine: { id: LINE_A.gid } }, { cartLine: { id: LINE_B.gid } }],
                value: { fixedAmount: { amount: "7.00", appliesToEachItem: false } },
              },
            ],
          },
        },
      ],
    }),
  };
  const spread = priceCartWithFunctions([LINE_A, LINE_B], [], "USD", { now: NOW }, [spreadOut]);
  assertInvariants(spread);
  assert.equal(spread.discountMinor, 700n);
  assert.equal(spread.lines[0].allocations.get("function:fn-spread:0"), 400n);
  assert.equal(spread.lines[1].allocations.get("function:fn-spread:0"), 300n);
});

test("product selection strategies: FIRST, MAXIMUM (tie-break first), and ALL (remaining cap)", () => {
  // FIRST skips candidate 0 (unmatched line) and takes candidate 1 even though candidate 2 is bigger
  const firstRes = priceCartWithFunctions([LINE_A], [], "USD", { now: NOW }, [
    {
      fn: makeFn({ id: "fn-first" }),
      output: validated({
        operations: [
          {
            productDiscountsAdd: {
              selectionStrategy: "FIRST",
              candidates: [
                { message: "Miss", targets: [{ cartLine: { id: "gid://shopify/CartLine/999" } }], value: { percentage: { value: 90 } } },
                { message: "First Hit", targets: [{ cartLine: { id: LINE_A.gid } }], value: { fixedAmount: { amount: "5.00" } } },
                { message: "Bigger Later", targets: [{ cartLine: { id: LINE_A.gid } }], value: { fixedAmount: { amount: "20.00" } } },
              ],
            },
          },
        ],
      }),
    },
  ]);
  assertInvariants(firstRes);
  assert.equal(firstRes.discountMinor, 500n);
  assert.equal(firstRes.applications[0].title, "First Hit");

  // MAXIMUM picks highest saving and tie-breaks to first candidate
  const maxRes = priceCartWithFunctions([LINE_A], [], "USD", { now: NOW }, [
    {
      fn: makeFn({ id: "fn-max" }),
      output: validated({
        operations: [
          {
            productDiscountsAdd: {
              selectionStrategy: "MAXIMUM",
              candidates: [
                { message: "Small", targets: [{ cartLine: { id: LINE_A.gid } }], value: { fixedAmount: { amount: "5.00" } } },
                { message: "Tie Winner", targets: [{ cartLine: { id: LINE_A.gid } }], value: { percentage: { value: 25 } } }, // $10
                { message: "Tie Loser", targets: [{ cartLine: { id: LINE_A.gid } }], value: { fixedAmount: { amount: "10.00" } } }, // $10
              ],
            },
          },
        ],
      }),
    },
  ]);
  assertInvariants(maxRes);
  assert.equal(maxRes.discountMinor, 1_000n);
  assert.equal(maxRes.applications[0].title, "Tie Winner");

  // ALL stacks candidates and caps at remaining line value without going negative
  const allRes = priceCartWithFunctions([LINE_A], [], "USD", { now: NOW }, [
    {
      fn: makeFn({ id: "fn-all" }),
      output: validated({
        operations: [
          {
            productDiscountsAdd: {
              selectionStrategy: "ALL",
              candidates: [
                { message: "First $25", targets: [{ cartLine: { id: LINE_A.gid } }], value: { fixedAmount: { amount: "25.00" } } },
                { message: "Second $25", targets: [{ cartLine: { id: LINE_A.gid } }], value: { fixedAmount: { amount: "25.00" } } },
                { message: "Third $10", targets: [{ cartLine: { id: LINE_A.gid } }], value: { fixedAmount: { amount: "10.00" } } },
              ],
            },
          },
        ],
      }),
    },
  ]);
  assertInvariants(allRes);
  assert.equal(allRes.discountMinor, 4_000n);
  assert.equal(allRes.totalMinor, 0n);
  // Third candidate got 0 remaining, so only 2 applications exist
  assert.equal(allRes.applications.length, 2);
  assert.equal(allRes.applications[0].key, "function:fn-all:0");
  assert.equal(allRes.applications[0].amountMinor, 2_500n);
  assert.equal(allRes.applications[1].key, "function:fn-all:1");
  assert.equal(allRes.applications[1].amountMinor, 1_500n);
});

// ---- Order discounts: excludedCartLineIds, orderMinimumSubtotal, FIRST/MAXIMUM -------------------

test("order discount respects excludedCartLineIds and excludes itself from lineLevelSubtotalMinor", () => {
  // LINE_A ($40) excluded; LINE_B ($30) + LINE_C ($30) = $60 eligible -> 10% = $6
  const res = priceCartWithFunctions([LINE_A, LINE_B, LINE_C], [], "USD", { now: NOW }, [
    {
      fn: makeFn({ id: "fn-ord" }),
      output: validated({
        operations: [
          {
            orderDiscountsAdd: {
              selectionStrategy: "FIRST",
              candidates: [
                {
                  message: "10% off order (excl shirts)",
                  targets: [{ orderSubtotal: { excludedCartLineIds: [LINE_A.gid] } }],
                  value: { percentage: { value: 10 } },
                },
              ],
            },
          },
        ],
      }),
    },
  ]);
  assertInvariants(res);
  assert.equal(res.subtotalMinor, 10_000n);
  assert.equal(res.discountMinor, 600n);
  assert.equal(res.totalMinor, 9_400n);
  // Order discount is NOT subtracted from lineLevelSubtotalMinor
  assert.equal(res.lineLevelSubtotalMinor, 10_000n);
  assert.equal(res.lines[0].allocations.size, 0);
  assert.equal(res.lines[1].allocations.get("function:fn-ord:0"), 300n);
  assert.equal(res.lines[2].allocations.get("function:fn-ord:0"), 300n);
});

test("orderMinimumSubtotal condition gates candidates and respects condition excludedCartLineIds", () => {
  // Cart: LINE_A ($40) + LINE_B ($30) = $70.
  // Cand 0 requires $50 excluding LINE_A -> only $30 eligible -> FAILS!
  // Cand 1 requires $60 excluding [] -> $70 >= $60 -> PASSES ($10 off)!
  // Cand 2 requires $70 excluding [] -> $70 >= $70 -> PASSES ($15 off) -> wins MAXIMUM!
  const res = priceCartWithFunctions([LINE_A, LINE_B], [], "USD", { now: NOW }, [
    {
      fn: makeFn({ id: "fn-cond" }),
      output: validated({
        operations: [
          {
            orderDiscountsAdd: {
              selectionStrategy: "MAXIMUM",
              candidates: [
                {
                  message: "Blocked $30",
                  targets: [{ orderSubtotal: { excludedCartLineIds: [] } }],
                  value: { fixedAmount: { amount: "30.00" } },
                  conditions: [
                    {
                      orderMinimumSubtotal: {
                        minimumAmount: "50.00",
                        targetType: "ORDER_SUBTOTAL",
                        excludedCartLineIds: [LINE_A.gid],
                      },
                    },
                  ],
                },
                {
                  message: "Tier $10",
                  targets: [{ orderSubtotal: { excludedCartLineIds: [] } }],
                  value: { fixedAmount: { amount: "10.00" } },
                  conditions: [
                    {
                      orderMinimumSubtotal: {
                        minimumAmount: "60.00",
                        targetType: "ORDER_SUBTOTAL",
                        excludedCartLineIds: [],
                      },
                    },
                  ],
                },
                {
                  message: "Tier $15",
                  targets: [{ orderSubtotal: { excludedCartLineIds: [] } }],
                  value: { fixedAmount: { amount: "15.00" } },
                  conditions: [
                    {
                      orderMinimumSubtotal: {
                        minimumAmount: "70.00",
                        targetType: "ORDER_SUBTOTAL",
                        excludedCartLineIds: [],
                      },
                    },
                  ],
                },
              ],
            },
          },
        ],
      }),
    },
  ]);
  assertInvariants(res);
  assert.equal(res.discountMinor, 1_500n);
  assert.equal(res.applications[0].title, "Tier $15");
});

// ---- Single function with BOTH PRODUCT + ORDER ops -----------------------------------------------

test("single function with both PRODUCT and ORDER ops applies product first, then order on post-product subtotal", () => {
  // Put orderDiscountsAdd BEFORE productDiscountsAdd in array to prove product still runs first.
  // Cart: LINE_A ($40) + LINE_B ($30) = $70.
  // Product op: 50% off LINE_A = $20 -> post-product subtotal = $50.
  // Order op: 10% off order (with min $50) -> 10% of $50 = $5 (NOT 10% of $70 = $7!).
  const res = priceCartWithFunctions([LINE_A, LINE_B], [], "USD", { now: NOW }, [
    {
      fn: makeFn({ id: "fn-combo", discountClasses: ["PRODUCT", "ORDER"] }),
      output: validated({
        operations: [
          {
            orderDiscountsAdd: {
              selectionStrategy: "FIRST",
              candidates: [
                {
                  message: "10% order bonus",
                  targets: [{ orderSubtotal: { excludedCartLineIds: [] } }],
                  value: { percentage: { value: 10 } },
                  conditions: [
                    {
                      orderMinimumSubtotal: {
                        minimumAmount: "50.00",
                        targetType: "ORDER_SUBTOTAL",
                        excludedCartLineIds: [],
                      },
                    },
                  ],
                },
              ],
            },
          },
          {
            productDiscountsAdd: {
              selectionStrategy: "FIRST",
              candidates: [
                {
                  message: "50% off shirts",
                  targets: [{ cartLine: { id: LINE_A.gid } }],
                  value: { percentage: { value: 50 } },
                },
              ],
            },
          },
        ],
      }),
    },
  ]);
  assertInvariants(res);
  assert.equal(res.subtotalMinor, 7_000n);
  assert.equal(res.discountMinor, 2_500n); // 2000 product + 500 order
  assert.equal(res.lineLevelSubtotalMinor, 5_000n); // only product discount subtracted
  assert.equal(res.totalMinor, 4_500n);
  assert.equal(res.applications.length, 2);
  assert.equal(res.applications[0].key, "function:fn-combo:0");
  assert.equal(res.applications[0].class, "product");
  assert.equal(res.applications[0].amountMinor, 2_000n);
  assert.equal(res.applications[1].key, "function:fn-combo:1");
  assert.equal(res.applications[1].class, "order");
  assert.equal(res.applications[1].amountMinor, 500n);
});

// ---- Mutual combinesWith rules with built-in codes and automatic discounts -----------------------

test("mutual combinesWith: both allow -> product and order stack in Shopify order", () => {
  // Built-in order code SAVE10 (10% off order, combines with product)
  // Function: $20 off LINE_A (product, combines with order)
  // Cart: $40 + $30 = $70 -> product -$20 => $50 -> SAVE10 10% of $50 = $5 -> total discount = $25
  const codeDef: EngineDiscount = {
    id: "disc-save10",
    title: "Save 10%",
    method: "code",
    code: "SAVE10",
    kind: "percentage",
    class: "order",
    basisPoints: 1000,
    combinesWith: { product: true, order: false, shipping: false },
  };
  const fnOut: ExecutedFunctionOutput = {
    fn: makeFn({
      id: "fn-prod",
      combinesWith: { product: false, order: true, shipping: false },
    }),
    output: validated({
      operations: [
        {
          productDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              { message: "$20 off shirts", targets: [{ cartLine: { id: LINE_A.gid } }], value: { fixedAmount: { amount: "20.00" } } },
            ],
          },
        },
      ],
    }),
  };

  const res = priceCartWithFunctions(
    [LINE_A, LINE_B],
    [{ code: "SAVE10", definition: codeDef }],
    "USD",
    { now: NOW },
    [fnOut],
  );
  assertInvariants(res);
  assert.equal(res.discountMinor, 2_500n);
  assert.equal(res.lineLevelSubtotalMinor, 5_000n);
  assert.equal(res.totalMinor, 4_500n);
  assert.deepEqual(res.discountCodes, [
    { code: "SAVE10", applicable: true, value: { kind: "percentage", basisPoints: 1000 }, amountMinor: 500n },
  ]);
  assert.equal(res.applications.length, 2);
  assert.equal(res.applications[0].code, "SAVE10");
  assert.equal(res.applications[1].functionId, "fn-prod");
});

test("mutual combinesWith: one-sided permission conflicts; winner determined by potential saving", () => {
  // Function ($25 product) allows order, but code ($10 order) does NOT allow product -> function wins, code NOT_HONOURED
  const codeDisallowsProduct: EngineDiscount = {
    id: "disc-ord10",
    title: "$10 off",
    method: "code",
    code: "ORD10",
    kind: "fixed_amount",
    class: "order",
    amountMinor: 1_000n,
    currency: "USD",
    combinesWith: { product: false, order: true, shipping: true },
  };
  const fnAllowsOrder: ExecutedFunctionOutput = {
    fn: makeFn({
      id: "fn-prod25",
      combinesWith: { product: true, order: true, shipping: true },
    }),
    output: validated({
      operations: [
        {
          productDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              { targets: [{ cartLine: { id: LINE_A.gid } }], value: { fixedAmount: { amount: "25.00" } } },
            ],
          },
        },
      ],
    }),
  };

  const fnWins = priceCartWithFunctions(
    [LINE_A, LINE_B],
    [{ code: "ORD10", definition: codeDisallowsProduct }],
    "USD",
    { now: NOW },
    [fnAllowsOrder],
  );
  assertInvariants(fnWins);
  assert.equal(fnWins.discountMinor, 2_500n);
  assert.deepEqual(fnWins.discountCodes, [
    { code: "ORD10", applicable: false, reason: "DISCOUNT_CODE_NOT_HONOURED" },
  ]);
  assert.equal(fnWins.applications.length, 2);
  assert.equal(fnWins.applications[0].applicable, false);
  assert.equal(fnWins.applications[0].reason, "DISCOUNT_CODE_NOT_HONOURED");
  assert.equal(fnWins.applications[1].functionId, "fn-prod25");

  // Reverse: code ($35 order) allows product, but function ($25 product) does NOT allow order -> code wins, function skipped
  const bigCodeAllowsProduct: EngineDiscount = {
    ...codeDisallowsProduct,
    id: "disc-ord35",
    code: "ORD35",
    amountMinor: 3_500n,
    combinesWith: { product: true, order: true, shipping: true },
  };
  const fnDisallowsOrder: ExecutedFunctionOutput = {
    ...fnAllowsOrder,
    fn: makeFn({ id: "fn-prod25", combinesWith: { product: true, order: false, shipping: true } }),
  };

  const codeWins = priceCartWithFunctions(
    [LINE_A, LINE_B],
    [{ code: "ORD35", definition: bigCodeAllowsProduct }],
    "USD",
    { now: NOW },
    [fnDisallowsOrder],
  );
  assertInvariants(codeWins);
  assert.equal(codeWins.discountMinor, 3_500n);
  assert.deepEqual(codeWins.discountCodes, [
    { code: "ORD35", applicable: true, value: { kind: "fixed_amount", amountMinor: 3_500n, currency: "USD" }, amountMinor: 3_500n },
  ]);
  assert.equal(codeWins.applications.length, 1);
  assert.equal(codeWins.applications[0].code, "ORD35");
});

test("standalone built-in evaluation: function beating Code A lets compatible Code B still win", () => {
  // Code A: $20 product, combines with nothing
  // Code B: $10 order, combines with product
  // Function F: $30 product, combines with order
  // Without F, A beats B. With F, F beats A (NOT_HONOURED), and B combines with F!
  const codeA: EngineDiscount = {
    id: "disc-a",
    method: "code",
    code: "CODEA",
    kind: "fixed_amount",
    class: "product",
    amountMinor: 2_000n,
    currency: "USD",
    combinesWith: { product: false, order: false, shipping: false },
  };
  const codeB: EngineDiscount = {
    id: "disc-b",
    method: "code",
    code: "CODEB",
    kind: "fixed_amount",
    class: "order",
    amountMinor: 1_000n,
    currency: "USD",
    combinesWith: { product: true, order: false, shipping: false },
  };
  const fnF: ExecutedFunctionOutput = {
    fn: makeFn({ id: "fn-f", combinesWith: { product: false, order: true, shipping: false } }),
    output: validated({
      operations: [
        {
          productDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              { targets: [{ cartLine: { id: LINE_A.gid } }], value: { fixedAmount: { amount: "30.00" } } },
            ],
          },
        },
      ],
    }),
  };

  const res = priceCartWithFunctions(
    [LINE_A, LINE_B],
    [
      { code: "MISSING", unavailable: "DISCOUNT_NOT_FOUND" },
      { code: "CODEA", definition: codeA },
      { code: "CODEB", definition: codeB },
      { code: "codeb", definition: codeB }, // case-insensitive duplicate ignored
    ],
    "USD",
    { now: NOW },
    [fnF],
  );
  assertInvariants(res);
  assert.equal(res.discountMinor, 4_000n); // $30 fn + $10 CODEB
  assert.deepEqual(res.discountCodes, [
    { code: "MISSING", applicable: false, reason: "DISCOUNT_NOT_FOUND" },
    { code: "CODEA", applicable: false, reason: "DISCOUNT_CODE_NOT_HONOURED" },
    { code: "CODEB", applicable: true, value: { kind: "fixed_amount", amountMinor: 1_000n, currency: "USD" }, amountMinor: 1_000n },
  ]);
});

test("zero-saving function does not block built-in discounts and built-in automatic loses cleanly on conflict", () => {
  const autoDisc: EngineDiscount = {
    id: "auto-1",
    title: "Auto $10",
    method: "automatic",
    kind: "fixed_amount",
    class: "order",
    amountMinor: 1_000n,
    currency: "USD",
    combinesWith: { product: false, order: false, shipping: false },
  };
  const noopFn: ExecutedFunctionOutput = {
    fn: makeFn({ id: "fn-noop", combinesWith: { product: false, order: false, shipping: false } }),
    output: validated({ operations: [] }),
  };

  const withNoop = priceCartWithFunctions([LINE_A], [], "USD", { now: NOW, automatic: [autoDisc] }, [noopFn]);
  assertInvariants(withNoop);
  assert.equal(withNoop.discountMinor, 1_000n);
  assert.equal(withNoop.applications.length, 1);
  assert.equal(withNoop.applications[0].key, "automatic:auto-1");
  assert.equal(withNoop.applications[0].applicable, true);
  assert.deepEqual(withNoop.discountCodes, []);

  // Now an active $20 function beats the non-combining automatic discount
  const biggerFn: ExecutedFunctionOutput = {
    fn: makeFn({ id: "fn-big", combinesWith: { product: false, order: false, shipping: false } }),
    output: validated({
      operations: [
        {
          productDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              { targets: [{ cartLine: { id: LINE_A.gid } }], value: { fixedAmount: { amount: "20.00" } } },
            ],
          },
        },
      ],
    }),
  };
  const beaten = priceCartWithFunctions([LINE_A], [], "USD", { now: NOW, automatic: [autoDisc] }, [biggerFn]);
  assertInvariants(beaten);
  assert.equal(beaten.discountMinor, 2_000n);
  assert.deepEqual(beaten.discountCodes, []);
  assert.equal(beaten.applications[0].key, "automatic:auto-1");
  assert.equal(beaten.applications[0].applicable, false);
  assert.equal(beaten.applications[0].reason, "DISCOUNT_CODE_NOT_HONOURED");
  assert.equal(beaten.applications[1].functionId, "fn-big");
  assert.equal(beaten.applications[1].applicable, true);
});

test("equal-potential tie-break prefers code -> built-in automatic -> function in order", () => {
  const code10: EngineDiscount = {
    id: "c10",
    method: "code",
    code: "TEN",
    kind: "fixed_amount",
    class: "order",
    amountMinor: 1_000n,
    currency: "USD",
    combinesWith: { product: false, order: false, shipping: false },
  };
  const fn10: ExecutedFunctionOutput = {
    fn: makeFn({ id: "fn-ten", combinesWith: { product: false, order: false, shipping: false } }),
    output: validated({
      operations: [
        {
          orderDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              { targets: [{ orderSubtotal: { excludedCartLineIds: [] } }], value: { fixedAmount: { amount: "10.00" } } },
            ],
          },
        },
      ],
    }),
  };

  const res = priceCartWithFunctions([LINE_A], [{ code: "TEN", definition: code10 }], "USD", { now: NOW }, [fn10]);
  assertInvariants(res);
  assert.equal(res.discountMinor, 1_000n);
  assert.equal(res.discountCodes[0].applicable, true);
  assert.equal(res.applications.length, 1);
  assert.equal(res.applications[0].code, "TEN");
});

// ---- Shipping free-over threshold & gift cards reacting to post-function subtotal ----------------

test("shipping free-over threshold and gift cards react to post-function subtotal", () => {
  // Cart: LINE_A ($40) + LINE_B ($30) + LINE_C ($30) = $100.
  // Shipping: $12 flat, freeOverMinor: $80 (8000n).
  // Without function: $100 >= $80 -> shipping is free ($0).
  // Function takes $30 off -> post-function item subtotal is $70 < $80 -> shipping becomes $12!
  // Total = $70 + $12 = $82.
  // Gift cards: gc1 ($50) + gc2 ($100) -> gc1 spends $50 (left $0), gc2 spends $32 (left $68), payable = $0.
  const ctx: PriceContext = {
    now: NOW,
    destination: { country: "US", region: "NY" },
    shipping: {
      zones: [
        {
          id: "us",
          countries: ["US"],
          rates: [
            {
              id: "std",
              name: "Standard",
              kind: "flat",
              amountMinor: 1_200n,
              freeOverMinor: 8_000n,
            },
          ],
        },
      ],
    },
    giftCards: [
      { id: "gc-1", balanceMinor: 5_000n },
      { id: "gc-2", balanceMinor: 10_000n },
    ],
  };

  const noFn = priceCart([LINE_A, LINE_B, LINE_C], [], "USD", ctx);
  assert.equal(noFn.engine.shippingMinor, 0n);

  const fnOut: ExecutedFunctionOutput = {
    fn: makeFn({ id: "fn-30" }),
    output: validated({
      operations: [
        {
          orderDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              {
                message: "$30 off order",
                targets: [{ orderSubtotal: { excludedCartLineIds: [] } }],
                value: { fixedAmount: { amount: "30.00" } },
              },
            ],
          },
        },
      ],
    }),
  };

  const withFn = priceCartWithFunctions([LINE_A, LINE_B, LINE_C], [], "USD", ctx, [fnOut]);
  assertInvariants(withFn);
  assert.equal(withFn.subtotalMinor, 10_000n);
  assert.equal(withFn.discountMinor, 3_000n);
  assert.equal(withFn.totalMinor, 7_000n); // items after discounts
  assert.equal(withFn.engine.shippingMinor, 1_200n); // dropped below $80 free-over threshold!
  assert.equal(withFn.engine.totalMinor, 8_200n); // items + shipping
  assert.equal(withFn.giftCardMinor, 8_200n);
  assert.equal(withFn.payableMinor, 0n);
  assert.deepEqual(withFn.giftCards, [
    { id: "gc-1", appliedMinor: 5_000n, balanceAfterMinor: 0n },
    { id: "gc-2", appliedMinor: 3_200n, balanceAfterMinor: 6_800n },
  ]);
});

test("scheduled sale prices and zero-decimal currency (JPY) work with function discounts", () => {
  const saleLine: MergeLine = {
    id: "jpy-line",
    gid: "gid://shopify/CartLine/jpy-1",
    quantity: 2,
    unitMinor: 1_000n,
    scheduled: [{ priceMinor: 800n, startsAt: 1_699_000_000, endsAt: 1_701_000_000 }],
  };
  const fnOut: ExecutedFunctionOutput = {
    fn: makeFn({ id: "fn-jpy" }),
    output: validated({
      operations: [
        {
          productDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              {
                message: "100 JPY off each",
                targets: [{ cartLine: { id: saleLine.gid } }],
                value: { fixedAmount: { amount: "100", appliesToEachItem: true } },
              },
            ],
          },
        },
      ],
    }),
  };

  const res = priceCartWithFunctions([saleLine], [], "JPY", { now: NOW }, [fnOut]);
  assertInvariants(res);
  assert.equal(res.subtotalMinor, 1_600n); // 2 x 800 sale price
  assert.equal(res.discountMinor, 200n); // 2 x 100 JPY
  assert.equal(res.totalMinor, 1_400n);
  assert.equal(res.lines[0].saleApplied, true);
  assert.equal(res.lines[0].unitMinor, 800n);
});

test("fractional-basis-point percentage on product and order discounts stays exact", () => {
  // 12.345% of $1000.00 (100000 cents) = 12345 cents (whereas rounded 1235 bps would give 12350 cents)
  const bigLine: MergeLine = {
    id: "big",
    gid: "gid://shopify/CartLine/big",
    quantity: 1,
    unitMinor: 100_000n,
  };
  const fnProd: ExecutedFunctionOutput = {
    fn: makeFn({ id: "fn-frac-prod", combinesWith: { product: false, order: true, shipping: false } }),
    output: validated({
      operations: [
        {
          productDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              {
                targets: [{ cartLine: { id: bigLine.gid } }],
                value: { percentage: { value: 12.345 } },
              },
            ],
          },
        },
      ],
    }),
  };
  const prodRes = priceCartWithFunctions([bigLine], [], "USD", { now: NOW }, [fnProd]);
  assertInvariants(prodRes);
  assert.equal(prodRes.discountMinor, 12_345n);
  assert.equal(prodRes.applications[0].kind, "percentage");
  assert.deepEqual(prodRes.applications[0].value, { kind: "percentage", basisPoints: 1235 });

  // Order fractional-bps stacking after a product discount:
  // Product takes $200.00 (20000) off $1000.00 -> post-product = $800.00 (80000).
  // Order 12.345% of 80000 = 9876n (whereas 1235 bps would give 9880n).
  const prodCode: EngineDiscount = {
    id: "p200",
    method: "code",
    code: "P200",
    kind: "fixed_amount",
    class: "product",
    amountMinor: 20_000n,
    currency: "USD",
    combinesWith: { product: true, order: true, shipping: true },
  };
  const fnOrd: ExecutedFunctionOutput = {
    fn: makeFn({ id: "fn-frac-ord", combinesWith: { product: true, order: false, shipping: false } }),
    output: validated({
      operations: [
        {
          orderDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              {
                targets: [{ orderSubtotal: { excludedCartLineIds: [] } }],
                value: { percentage: { value: 12.345 } },
              },
            ],
          },
        },
      ],
    }),
  };
  const ordRes = priceCartWithFunctions([bigLine], [{ code: "P200", definition: prodCode }], "USD", { now: NOW }, [fnOrd]);
  assertInvariants(ordRes);
  assert.equal(ordRes.discountMinor, 29_876n);
  assert.equal(ordRes.lineLevelSubtotalMinor, 80_000n);
});

test("multi-class function requires combining partner to allow BOTH active classes", () => {
  // Function emits BOTH product ($10) and order ($10) = $20 potential, combinesWith all true.
  // Built-in code ($15) allows product ONLY (order: false) -> conflicts with multi-class function!
  const fnMulti: ExecutedFunctionOutput = {
    fn: makeFn({
      id: "fn-multi",
      discountClasses: ["PRODUCT", "ORDER"],
      combinesWith: { product: true, order: true, shipping: true },
    }),
    output: validated({
      operations: [
        {
          productDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              { targets: [{ cartLine: { id: LINE_A.gid } }], value: { fixedAmount: { amount: "10.00" } } },
            ],
          },
        },
        {
          orderDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              { targets: [{ orderSubtotal: { excludedCartLineIds: [] } }], value: { fixedAmount: { amount: "10.00" } } },
            ],
          },
        },
      ],
    }),
  };
  const codeOnlyProduct: EngineDiscount = {
    id: "c-prod",
    method: "code",
    code: "ONLYPROD",
    kind: "fixed_amount",
    class: "product",
    amountMinor: 1_500n,
    currency: "USD",
    combinesWith: { product: true, order: false, shipping: true },
  };
  const res = priceCartWithFunctions(
    [LINE_A, LINE_B],
    [{ code: "ONLYPROD", definition: codeOnlyProduct }],
    "USD",
    { now: NOW },
    [fnMulti],
  );
  assertInvariants(res);
  assert.equal(res.discountMinor, 2_000n);
  assert.deepEqual(res.discountCodes, [
    { code: "ONLYPROD", applicable: false, reason: "DISCOUNT_CODE_NOT_HONOURED" },
  ]);
});

test("free_shipping code combines with function when mutually allowed and conflicts otherwise", () => {
  const ctx: PriceContext = {
    now: NOW,
    destination: { country: "US" },
    shipping: {
      zones: [
        {
          id: "us",
          countries: ["US"],
          rates: [{ id: "std", name: "Standard", kind: "flat", amountMinor: 1_500n }],
        },
      ],
    },
  };
  const freeShip: EngineDiscount = {
    id: "ship-1",
    title: "Free Shipping",
    method: "code",
    code: "FREESHIP",
    kind: "free_shipping",
    class: "shipping",
    combinesWith: { product: true, order: true, shipping: true },
  };
  const fnCombining: ExecutedFunctionOutput = {
    fn: makeFn({ id: "fn-ship-ok", combinesWith: { product: false, order: false, shipping: true } }),
    output: validated({
      operations: [
        {
          productDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              { targets: [{ cartLine: { id: LINE_A.gid } }], value: { fixedAmount: { amount: "20.00" } } },
            ],
          },
        },
      ],
    }),
  };

  const stacked = priceCartWithFunctions(
    [LINE_A],
    [{ code: "FREESHIP", definition: freeShip }],
    "USD",
    ctx,
    [fnCombining],
  );
  assertInvariants(stacked);
  assert.equal(stacked.discountMinor, 2_000n);
  assert.equal(stacked.engine.shippingMinor, 0n);
  assert.equal(stacked.engine.shippingDiscountMinor, 1_500n);
  assert.equal(stacked.discountCodes[0].applicable, true);
  assert.equal(stacked.applications[0].shippingAmountMinor, 1_500n);

  // A $40 basket ships free until the function reduces the subtotal below $30.
  // The shipping code must then be evaluated against the newly chargeable $15.
  const threshold = priceCartWithFunctions(
    [LINE_A], [{ code: "FREESHIP", definition: { ...freeShip, maxShippingMinor: 1500n } }], "USD",
    { ...ctx, shipping: { selectedId: "std", zones: [{ id: "us", countries: ["US"], rates: [
      { id: "std", name: "Standard", kind: "flat", amountMinor: 1500n, freeOverMinor: 3000n },
    ] }] } },
    [fnCombining],
  );
  assertInvariants(threshold);
  assert.equal(threshold.discountMinor, 2000n);
  assert.equal(threshold.engine.shippingDiscountMinor, 1500n);
  assert.equal(threshold.engine.totalMinor, 2000n);

  // If function disallows shipping, $20 product function beats $15 free shipping
  const fnNoShip: ExecutedFunctionOutput = {
    ...fnCombining,
    fn: makeFn({ id: "fn-no-ship", combinesWith: { product: false, order: false, shipping: false } }),
  };
  const blocked = priceCartWithFunctions(
    [LINE_A],
    [{ code: "FREESHIP", definition: freeShip }],
    "USD",
    ctx,
    [fnNoShip],
  );
  assertInvariants(blocked);
  assert.equal(blocked.discountMinor, 2_000n);
  assert.equal(blocked.engine.shippingMinor, 1_500n);
  assert.deepEqual(blocked.discountCodes, [
    { code: "FREESHIP", applicable: false, reason: "DISCOUNT_CODE_NOT_HONOURED" },
  ]);
});

test("two functions combine when mutually allowed and conflict when one-sided", () => {
  const fnProd: ExecutedFunctionOutput = {
    fn: makeFn({ id: "fn-p", combinesWith: { product: false, order: true, shipping: false } }),
    output: validated({
      operations: [
        {
          productDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              { message: "Prod $10", targets: [{ cartLine: { id: LINE_A.gid } }], value: { fixedAmount: { amount: "10.00" } } },
            ],
          },
        },
      ],
    }),
  };
  const fnOrd: ExecutedFunctionOutput = {
    fn: makeFn({ id: "fn-o", combinesWith: { product: true, order: false, shipping: false } }),
    output: validated({
      operations: [
        {
          orderDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              { message: "Order 10%", targets: [{ orderSubtotal: { excludedCartLineIds: [] } }], value: { percentage: { value: 10 } } },
            ],
          },
        },
      ],
    }),
  };

  // Cart: $40 + $30 = $70 -> fn-p takes $10 -> $60 -> fn-o takes 10% of $60 = $6 -> total $16
  const combined = priceCartWithFunctions([LINE_A, LINE_B], [], "USD", { now: NOW }, [fnProd, fnOrd]);
  assertInvariants(combined);
  assert.equal(combined.discountMinor, 1_600n);
  assert.equal(combined.lineLevelSubtotalMinor, 6_000n);
  assert.equal(combined.applications.length, 2);
  assert.deepEqual(
    combined.applications.map((a) => [a.key, a.class, a.amountMinor]),
    [
      ["function:fn-p:0", "product", 1_000n],
      ["function:fn-o:0", "order", 600n],
    ],
  );
});

test("partial quantity on fixedAmount with appliesToEachItem false caps at targeted unit value", () => {
  // LINE_B is 3 x $10 = $30. Target 1 unit with $15 off (appliesToEachItem: false) -> capped at $10 (1 unit).
  const fnOut: ExecutedFunctionOutput = {
    fn: makeFn({ id: "fn-partial-fixed" }),
    output: validated({
      operations: [
        {
          productDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              {
                targets: [{ cartLine: { id: LINE_B.gid, quantity: 1 } }],
                value: { fixedAmount: { amount: "15.00", appliesToEachItem: false } },
              },
            ],
          },
        },
      ],
    }),
  };
  const res = priceCartWithFunctions([LINE_B], [], "USD", { now: NOW }, [fnOut]);
  assertInvariants(res);
  assert.equal(res.discountMinor, 1_000n);
  assert.equal(res.totalMinor, 2_000n);
});

test("preserves exact rejection reasons for ineligible built-in codes alongside functions and handles empty cart", () => {
  const fnOut: ExecutedFunctionOutput = {
    fn: makeFn({ id: "fn-active" }),
    output: validated({
      operations: [
        {
          productDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              { targets: [{ cartLine: { id: LINE_A.gid } }], value: { percentage: { value: 10 } } },
            ],
          },
        },
      ],
    }),
  };

  const discounts: PriceDiscount[] = [
    { code: "INACTIVE", unavailable: "DISCOUNT_CURRENTLY_INACTIVE" },
    { code: "MINHIGH", value: { kind: "percentage", basisPoints: 2000 }, minimumMinor: 50_000n },
    { code: "USEDUP", unavailable: "DISCOUNT_USAGE_LIMIT_REACHED" },
  ];

  const res = priceCartWithFunctions([LINE_A], discounts, "USD", { now: NOW }, [fnOut]);
  assertInvariants(res);
  assert.equal(res.discountMinor, 400n);
  assert.deepEqual(res.discountCodes, [
    { code: "INACTIVE", applicable: false, reason: "DISCOUNT_CURRENTLY_INACTIVE" },
    { code: "MINHIGH", applicable: false, reason: "DISCOUNT_PURCHASE_NOT_IN_RANGE" },
    { code: "USEDUP", applicable: false, reason: "DISCOUNT_USAGE_LIMIT_REACHED" },
  ]);

  // Empty cart with function output still preserves code rejection reasons cleanly
  const empty = priceCartWithFunctions([], [{ code: "MISSING", unavailable: "DISCOUNT_NOT_FOUND" }], "USD", { now: NOW }, [fnOut]);
  assertInvariants(empty);
  assert.equal(empty.subtotalMinor, 0n);
  assert.equal(empty.discountMinor, 0n);
  assert.deepEqual(empty.discountCodes, [
    { code: "MISSING", applicable: false, reason: "DISCOUNT_NOT_FOUND" },
  ]);
});


test("selection keeps the compatible set with the lowest final total, not the best single offer", () => {
  // $100 cart. An exclusive $10 code beats either $6 offer alone, but the two $6 offers combine for $12.
  const exclusive: EngineDiscount = {
    id: "disc-excl10",
    title: "$10 off, exclusive",
    method: "code",
    code: "EXCL10",
    kind: "fixed_amount",
    class: "order",
    amountMinor: 1_000n,
    currency: "USD",
    combinesWith: { product: false, order: false, shipping: false },
  };
  const orderSix = (id: string): ExecutedFunctionOutput => ({
    fn: makeFn({ id, combinesWith: { product: false, order: true, shipping: false }, discountClasses: ["ORDER"] }),
    output: validated(
      {
        operations: [
          {
            orderDiscountsAdd: {
              selectionStrategy: "FIRST",
              candidates: [
                { targets: [{ orderSubtotal: { excludedCartLineIds: [] } }], value: { fixedAmount: { amount: "6.00" } } },
              ],
            },
          },
        ],
      },
      ["ORDER"],
    ),
  });
  const priced = priceCartWithFunctions(
    [LINE_A, LINE_B, LINE_C],
    [{ code: "EXCL10", definition: exclusive }],
    "USD",
    { now: NOW },
    [orderSix("fn-six-a"), orderSix("fn-six-b")],
  );
  assertInvariants(priced);
  assert.equal(priced.subtotalMinor, 10_000n);
  assert.equal(priced.totalMinor, 8_800n);
  assert.deepEqual(priced.discountCodes, [{ code: "EXCL10", applicable: false, reason: "DISCOUNT_CODE_NOT_HONOURED" }]);
});

// ---- Gift card lines: never a target, never in a base or a minimum (crates/pricing does the same for built-in codes) -------------

const GIFT: MergeLine = {
  id: "line-gift", gid: "gid://shopify/CartLine/190", quantity: 1, unitMinor: 10_000n, productId: "prod-gift", collectionIds: [], requiresShipping: false, weightGrams: 0, giftCard: true,
};
const TEE: MergeLine = {
  id: "line-tee", gid: "gid://shopify/CartLine/191", quantity: 1, unitMinor: 5_000n, productId: "prod-tee", collectionIds: [], requiresShipping: true, weightGrams: 200,
};
const lineTotal = (pricing: CartPricing, id: string) => pricing.lines.find((l) => l.id === id)!.totalMinor;
const one = (operation: unknown, title = "Gift card probe"): ExecutedFunctionOutput[] => [{ fn: makeFn({ title }), output: validated({ operations: [operation] }) }];

test("an order percentage is taken of the merchandise only, not of a gift card line", () => {
  const pricing = priceCartWithFunctions([GIFT, TEE], [], "USD", { now: NOW }, one({
    orderDiscountsAdd: { selectionStrategy: "FIRST", candidates: [{ targets: [{ orderSubtotal: { excludedCartLineIds: [] } }], value: { percentage: { value: 12.555 } } }] },
  }));
  assertInvariants(pricing);
  assert.equal(lineTotal(pricing, GIFT.id), 10_000n);
  assert.equal(pricing.discountMinor, 628n, "12.555 percent of 50.00, not of 150.00");
});

for (const selectionStrategy of ["FIRST", "MAXIMUM"] as const) {
  test(`a product candidate on a gift card line is refused and the next candidate on merchandise applies (${selectionStrategy})`, () => {
    const pricing = priceCartWithFunctions([GIFT, TEE], [], "USD", { now: NOW }, one({
      productDiscountsAdd: { selectionStrategy, candidates: [
        { targets: [{ cartLine: { id: GIFT.gid } }], value: { percentage: { value: 50 } } },
        { targets: [{ cartLine: { id: TEE.gid } }], value: { percentage: { value: 20 } } },
      ] },
    }));
    assertInvariants(pricing);
    assert.equal(lineTotal(pricing, GIFT.id), 10_000n);
    assert.equal(pricing.discountMinor, 1_000n, "20 percent off the 50.00 tee");
  });
}

test("an order minimum subtotal does not count a gift card line", () => {
  const pricing = priceCartWithFunctions([GIFT, TEE], [], "USD", { now: NOW }, one({
    orderDiscountsAdd: { selectionStrategy: "FIRST", candidates: [{
      targets: [{ orderSubtotal: { excludedCartLineIds: [] } }], value: { percentage: { value: 20 } },
      conditions: [{ orderMinimumSubtotal: { minimumAmount: "80.00", targetType: "ORDER_SUBTOTAL", excludedCartLineIds: [] } }],
    }] },
  }));
  assertInvariants(pricing);
  assert.equal(pricing.discountMinor, 0n, "50.00 of merchandise is under the 80.00 minimum");
});

test("a fixed amount over part of each line's quantity is spread over the merchandise only", () => {
  const gifts: MergeLine = { ...GIFT, quantity: 2 };
  const tees: MergeLine = { ...TEE, quantity: 2, unitMinor: 2_000n };
  const pricing = priceCartWithFunctions([gifts, tees], [], "USD", { now: NOW }, one({
    productDiscountsAdd: { selectionStrategy: "FIRST", candidates: [{
      targets: [{ cartLine: { id: gifts.gid, quantity: 1 } }, { cartLine: { id: tees.gid, quantity: 1 } }], value: { fixedAmount: { amount: "10.00", appliesToEachItem: false } },
    }] },
  }));
  assertInvariants(pricing);
  assert.equal(lineTotal(pricing, gifts.id), 20_000n);
  assert.equal(pricing.discountMinor, 1_000n, "the whole 10.00 off one tee");
});

// ---- Non-discountable lines: never a target, never in a base or minimum subtotal -----------------

const NON_DISCOUNTABLE: MergeLine = {
  id: "line-nondisc", gid: "gid://shopify/CartLine/290", quantity: 1, unitMinor: 10_000n, productId: "prod-nondisc", collectionIds: [], requiresShipping: true, weightGrams: 100, discountable: false,
};

test("fractional order percentage in Discount Function excludes discountable: false lines with zero over-discounting", () => {
  const pricing = priceCartWithFunctions([NON_DISCOUNTABLE, TEE], [], "USD", { now: NOW }, one({
    orderDiscountsAdd: { selectionStrategy: "FIRST", candidates: [{ targets: [{ orderSubtotal: { excludedCartLineIds: [] } }], value: { percentage: { value: 12.555 } } }] },
  }, "Non-discountable order %"));
  assertInvariants(pricing);
  assert.equal(lineTotal(pricing, NON_DISCOUNTABLE.id), 10_000n);
  assert.equal(pricing.discountMinor, 628n, "12.555% of 50.00 TEE only, never 150.00");
  assert.equal(lineTotal(pricing, TEE.id), 4_372n);
});

for (const selectionStrategy of ["FIRST", "MAXIMUM"] as const) {
  test(`product candidate targeting only a non-discountable line is skipped and falls through (${selectionStrategy})`, () => {
    const pricing = priceCartWithFunctions([NON_DISCOUNTABLE, TEE], [], "USD", { now: NOW }, one({
      productDiscountsAdd: { selectionStrategy, candidates: [
        { targets: [{ cartLine: { id: NON_DISCOUNTABLE.gid } }], value: { percentage: { value: 50 } } },
        { targets: [{ cartLine: { id: TEE.gid } }], value: { percentage: { value: 20 } } },
      ] },
    }, "Non-discountable product fallback"));
    assertInvariants(pricing);
    assert.equal(lineTotal(pricing, NON_DISCOUNTABLE.id), 10_000n);
    assert.equal(pricing.discountMinor, 1_000n, "20% off 50.00 TEE only");
  });
}

test("orderMinimumSubtotal in Discount Function excludes non-discountable lines", () => {
  const pricing = priceCartWithFunctions([NON_DISCOUNTABLE, TEE], [], "USD", { now: NOW }, one({
    orderDiscountsAdd: { selectionStrategy: "FIRST", candidates: [{
      targets: [{ orderSubtotal: { excludedCartLineIds: [] } }], value: { percentage: { value: 20 } },
      conditions: [{ orderMinimumSubtotal: { minimumAmount: "80.00", targetType: "ORDER_SUBTOTAL", excludedCartLineIds: [] } }],
    }] },
  }, "Non-discountable min subtotal"));
  assertInvariants(pricing);
  assert.equal(pricing.discountMinor, 0n, "50.00 discountable subtotal is below 80.00 minimum");
});

test("partial-quantity fixed amount in Discount Function spreads over discountable lines only", () => {
  const addons: MergeLine = { ...NON_DISCOUNTABLE, quantity: 2 };
  const tees: MergeLine = { ...TEE, quantity: 2, unitMinor: 2_000n };
  const pricing = priceCartWithFunctions([addons, tees], [], "USD", { now: NOW }, one({
    productDiscountsAdd: { selectionStrategy: "FIRST", candidates: [{
      targets: [{ cartLine: { id: addons.gid, quantity: 1 } }, { cartLine: { id: tees.gid, quantity: 1 } }],
      value: { fixedAmount: { amount: "10.00", appliesToEachItem: false } },
    }] },
  }, "Non-discountable partial qty"));
  assertInvariants(pricing);
  assert.equal(lineTotal(pricing, addons.id), 20_000n);
  assert.equal(pricing.discountMinor, 1_000n);
  assert.equal(lineTotal(pricing, tees.id), 3_000n);
});
