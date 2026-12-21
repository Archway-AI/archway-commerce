import assert from "node:assert/strict";
import { test } from "node:test";
import { decimalToMinor, validateDiscountFunctionOutput } from "./output.ts";

// ---- decimalToMinor ------------------------------------------------------------------------------

test("decimalToMinor converts exact USD amounts without float drift", () => {
  assert.equal(decimalToMinor("0", "USD"), 0n);
  assert.equal(decimalToMinor("0.00", "USD"), 0n);
  assert.equal(decimalToMinor("10", "USD"), 1000n);
  assert.equal(decimalToMinor("10.5", "USD"), 1050n);
  assert.equal(decimalToMinor("10.50", "USD"), 1050n);
  assert.equal(decimalToMinor("19.99", "USD"), 1999n);
  assert.equal(decimalToMinor(".5", "USD"), 50n);
  assert.equal(decimalToMinor("0010.05", "USD"), 1005n);
  assert.equal(decimalToMinor("12.34", "usd"), 1234n);
});

test("decimalToMinor applies half-up rounding on extra fraction digits", () => {
  // 1.005 * 100 is 100.49999999999999 in IEEE-754 floats; BigInt half-up must produce 101n.
  assert.equal(decimalToMinor("1.005", "USD"), 101n);
  assert.equal(decimalToMinor("1.0050000", "USD"), 101n);
  assert.equal(decimalToMinor("1.0049999", "USD"), 100n);
  assert.equal(decimalToMinor("1.999", "USD"), 200n);
  assert.equal(decimalToMinor("0.005", "USD"), 1n);
  assert.equal(decimalToMinor("0.004", "USD"), 0n);
});

test("decimalToMinor respects currency fraction digits (0-decimal JPY) and huge BigInts", () => {
  assert.equal(decimalToMinor("500", "JPY"), 500n);
  assert.equal(decimalToMinor("500.5", "JPY"), 501n);
  assert.equal(decimalToMinor("500.49", "JPY"), 500n);
  assert.equal(decimalToMinor("1.234", "USD"), 123n);
  assert.equal(decimalToMinor("1.235", "USD"), 124n);
  assert.equal(decimalToMinor("2", "USD"), 200n);
  assert.equal(decimalToMinor("9007199254740993.99", "USD"), 900719925474099399n);
});

test("decimalToMinor uses the engine's two-decimal amounts for HUF, IDR, and COP", () => {
  for (const currency of ["HUF", "IDR", "COP"]) {
    assert.equal(decimalToMinor("100.00", currency), 10_000n, currency);
  }
});

test("decimalToMinor throws RangeError on negative, malformed, or invalid currency inputs", () => {
  for (const bad of ["-1", "-0.01", "-0", "", " ", "abc", "10.", ".", "1e2", "1.2.3", "NaN", "Infinity", " 10.00 ", "+5"]) {
    assert.throws(() => decimalToMinor(bad, "USD"), RangeError, `expected RangeError for "${bad}"`);
  }
  for (const badCur of ["", "US", "USDD", "123", "INVALID"]) {
    assert.throws(() => decimalToMinor("10.00", badCur), RangeError, `expected RangeError for currency "${badCur}"`);
  }
});

// ---- validateDiscountFunctionOutput: valid outputs -----------------------------------------------

test("accepts empty operations array for any allowedClasses", () => {
  const res = validateDiscountFunctionOutput(JSON.stringify({ operations: [] }), []);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.deepEqual(res.result, { operations: [] });
  assert.deepEqual(res.raw, { operations: [] });
});

test("accepts valid productDiscountsAdd with percentage and fixedAmount variants", () => {
  const payload = {
    operations: [
      {
        productDiscountsAdd: {
          selectionStrategy: "ALL",
          candidates: [
            {
              message: "15.5% off tee",
              targets: [{ cartLine: { id: "gid://shopify/CartLine/1", quantity: 2 } }],
              value: { percentage: { value: "15.5" }, fixedAmount: null },
              associatedDiscountCode: { code: "VIP15" },
            },
            {
              targets: [{ cartLine: { id: "gid://shopify/CartLine/2" } }],
              value: { fixedAmount: { amount: 5.25, appliesToEachItem: true } },
            },
            {
              message: null,
              targets: [{ cartLine: { id: "gid://shopify/CartLine/3", quantity: null } }],
              value: { fixedAmount: { amount: "0.00", appliesToEachItem: null } },
              associatedDiscountCode: null,
            },
            {
              message: "a".repeat(255),
              targets: [{ cartLine: { id: "gid://shopify/CartLine/4" } }],
              value: { percentage: { value: 0 } },
            },
            {
              targets: [{ cartLine: { id: "gid://shopify/CartLine/5" } }],
              value: { percentage: { value: 100 } },
            },
          ],
        },
        orderDiscountsAdd: null,
      },
    ],
  };

  const res = validateDiscountFunctionOutput(JSON.stringify(payload), ["PRODUCT"]);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.result.operations.length, 1);
  const op = res.result.operations[0];
  assert.equal(op.kind, "productDiscountsAdd");
  if (op.kind !== "productDiscountsAdd") return;
  assert.equal(op.selectionStrategy, "ALL");
  assert.deepEqual(op.candidates[0], {
    message: "15.5% off tee",
    targets: [{ cartLine: { id: "gid://shopify/CartLine/1", quantity: 2 } }],
    value: { kind: "percentage", value: 15.5, basisPoints: 1550 },
    associatedDiscountCode: { code: "VIP15" },
  });
  assert.deepEqual(op.candidates[1], {
    message: null,
    targets: [{ cartLine: { id: "gid://shopify/CartLine/2", quantity: null } }],
    value: { kind: "fixedAmount", amount: "5.25", appliesToEachItem: true },
    associatedDiscountCode: null,
  });
  assert.deepEqual(op.candidates[2].value, { kind: "fixedAmount", amount: "0.00", appliesToEachItem: false });
  assert.deepEqual(op.candidates[3].value, { kind: "percentage", value: 0, basisPoints: 0 });
  assert.deepEqual(op.candidates[4].value, { kind: "percentage", value: 100, basisPoints: 10_000 });
});

test("accepts valid orderDiscountsAdd with conditions and combined product + order ops", () => {
  const payload = {
    operations: [
      {
        productDiscountsAdd: {
          selectionStrategy: "FIRST",
          candidates: [
            {
              message: "Line promo",
              targets: [{ cartLine: { id: "gid://shopify/CartLine/1" } }],
              value: { percentage: { value: 10 } },
            },
          ],
        },
      },
      {
        orderDiscountsAdd: {
          selectionStrategy: "MAXIMUM",
          candidates: [
            {
              message: "$10 off $50+",
              targets: [{ orderSubtotal: { excludedCartLineIds: ["gid://shopify/CartLine/9"] } }],
              value: { fixedAmount: { amount: "10.00" } },
              conditions: [
                {
                  orderMinimumSubtotal: {
                    minimumAmount: "50.00",
                    targetType: "ORDER_SUBTOTAL",
                    excludedCartLineIds: ["gid://shopify/CartLine/9"],
                  },
                },
              ],
            },
            {
              targets: [{ orderSubtotal: { excludedCartLineIds: [] } }],
              value: { percentage: { value: 12.5 } },
            },
          ],
        },
      },
    ],
  };

  const res = validateDiscountFunctionOutput(JSON.stringify(payload), ["PRODUCT", "ORDER"]);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.result.operations.length, 2);
  const orderOp = res.result.operations[1];
  assert.equal(orderOp.kind, "orderDiscountsAdd");
  if (orderOp.kind !== "orderDiscountsAdd") return;
  assert.equal(orderOp.selectionStrategy, "MAXIMUM");
  assert.deepEqual(orderOp.candidates[0].conditions, [
    {
      orderMinimumSubtotal: {
        minimumAmount: "50.00",
        excludedCartLineIds: ["gid://shopify/CartLine/9"],
      },
    },
  ]);
  assert.deepEqual(orderOp.candidates[1].conditions, []);
  assert.deepEqual(orderOp.candidates[1].value, { kind: "percentage", value: 12.5, basisPoints: 1250 });
});

// ---- validateDiscountFunctionOutput: rejection cases ---------------------------------------------

function expectInvalid(payload: unknown, allowed: readonly ("PRODUCT" | "ORDER")[] = ["PRODUCT", "ORDER"]) {
  const stdout = typeof payload === "string" ? payload : JSON.stringify(payload);
  const res = validateDiscountFunctionOutput(stdout, allowed);
  assert.equal(res.ok, false, `expected INVALID_OUTPUT for ${stdout}`);
  if (!res.ok) {
    assert.equal(res.errorCode, "INVALID_OUTPUT");
    assert.ok(res.message.length > 0);
  }
}

test("rejects invalid JSON, non-objects, missing operations, and extra top-level keys", () => {
  expectInvalid("");
  expectInvalid("{bad json");
  expectInvalid("null");
  expectInvalid("[]");
  expectInvalid("42");
  expectInvalid({});
  expectInvalid({ operations: null });
  expectInvalid({ operations: {} });
  expectInvalid({ operations: [], extra: true });
});

test("rejects malformed operation envelopes and disallowed discount classes", () => {
  const validProd = {
    selectionStrategy: "FIRST",
    candidates: [{ targets: [{ cartLine: { id: "gid://shopify/CartLine/1" } }], value: { percentage: { value: 10 } } }],
  };
  const validOrder = {
    selectionStrategy: "FIRST",
    candidates: [{ targets: [{ orderSubtotal: { excludedCartLineIds: [] } }], value: { percentage: { value: 10 } } }],
  };

  expectInvalid({ operations: [{}] });
  expectInvalid({ operations: [{ productDiscountsAdd: null }] });
  expectInvalid({ operations: [{ productDiscountsAdd: validProd, orderDiscountsAdd: validOrder }] });
  expectInvalid({ operations: [{ deliveryDiscountsAdd: {} }] });
  expectInvalid({ operations: [{ productDiscountsAdd: validProd, unknownKey: 1 }] });

  // Class restrictions
  expectInvalid({ operations: [{ productDiscountsAdd: validProd }] }, ["ORDER"]);
  expectInvalid({ operations: [{ orderDiscountsAdd: validOrder }] }, ["PRODUCT"]);
  expectInvalid({ operations: [{ productDiscountsAdd: validProd }] }, []);
});

test("rejects invalid selection strategies", () => {
  expectInvalid({
    operations: [{ productDiscountsAdd: { selectionStrategy: "INVALID", candidates: [] } }],
  });
  // ALL is only allowed on productDiscountsAdd, not orderDiscountsAdd
  expectInvalid({
    operations: [{ orderDiscountsAdd: { selectionStrategy: "ALL", candidates: [] } }],
  });
  expectInvalid({
    operations: [{ orderDiscountsAdd: { selectionStrategy: null, candidates: [] } }],
  });
});

test("rejects out-of-range percentages, negative fixedAmounts, and dual/missing values", () => {
  const wrapProd = (value: unknown) => ({
    operations: [
      {
        productDiscountsAdd: {
          selectionStrategy: "FIRST",
          candidates: [{ targets: [{ cartLine: { id: "gid://shopify/CartLine/1" } }], value }],
        },
      },
    ],
  });

  expectInvalid(wrapProd({}));
  expectInvalid(wrapProd({ percentage: null, fixedAmount: null }));
  expectInvalid(wrapProd({ percentage: { value: 10 }, fixedAmount: { amount: "5.00" } }));
  expectInvalid(wrapProd({ percentage: { value: -0.01 } }));
  expectInvalid(wrapProd({ percentage: { value: "-5" } }));
  expectInvalid(wrapProd({ percentage: { value: 100.01 } }));
  expectInvalid(wrapProd({ percentage: { value: "100.5" } }));
  expectInvalid(wrapProd({ percentage: { value: "abc" } }));
  expectInvalid(wrapProd({ percentage: { value: "1e1" } }));
  expectInvalid(wrapProd({ percentage: { value: "" } }));
  expectInvalid(wrapProd({ percentage: { value: 10, extra: 1 } }));
  expectInvalid(wrapProd({ fixedAmount: { amount: -1 } }));
  expectInvalid(wrapProd({ fixedAmount: { amount: "-0.01" } }));
  expectInvalid(wrapProd({ fixedAmount: { amount: "-0" } }));
  expectInvalid(wrapProd({ fixedAmount: { amount: "abc" } }));
  expectInvalid(wrapProd({ fixedAmount: { amount: "5.00", appliesToEachItem: "yes" } }));
  expectInvalid(wrapProd({ fixedAmount: { amount: "5.00", extra: true } }));
  expectInvalid(wrapProd({ unknownValue: {} }));

  // appliesToEachItem is not valid on order fixedAmount
  expectInvalid({
    operations: [
      {
        orderDiscountsAdd: {
          selectionStrategy: "FIRST",
          candidates: [
            {
              targets: [{ orderSubtotal: { excludedCartLineIds: [] } }],
              value: { fixedAmount: { amount: "5.00", appliesToEachItem: true } },
            },
          ],
        },
      },
    ],
  });
});

test("rejects empty targets, invalid cartLine quantities, oversized messages, and unknown nested keys", () => {
  const baseProd = (cand: Record<string, unknown>) => ({
    operations: [{ productDiscountsAdd: { selectionStrategy: "FIRST", candidates: [cand] } }],
  });
  const okValue = { percentage: { value: 10 } };

  expectInvalid(baseProd({ targets: [], value: okValue }));
  expectInvalid(baseProd({ targets: [{ cartLine: { id: "" } }], value: okValue }));
  expectInvalid(baseProd({ targets: [{ cartLine: { id: "   " } }], value: okValue }));
  expectInvalid(baseProd({ targets: [{ cartLine: { id: "gid://1", quantity: 0 } }], value: okValue }));
  expectInvalid(baseProd({ targets: [{ cartLine: { id: "gid://1", quantity: -2 } }], value: okValue }));
  expectInvalid(baseProd({ targets: [{ cartLine: { id: "gid://1", quantity: 1.5 } }], value: okValue }));
  expectInvalid(baseProd({ targets: [{ cartLine: { id: "gid://1", quantity: Number.MAX_SAFE_INTEGER + 1 } }], value: okValue }));
  expectInvalid(baseProd({ targets: [{ cartLine: { id: "gid://1", quantity: "1" } }], value: okValue }));
  expectInvalid(baseProd({ targets: [{ cartLine: { id: "gid://1", extra: 1 } }], value: okValue }));
  expectInvalid(baseProd({ targets: [{ orderSubtotal: { excludedCartLineIds: [] } }], value: okValue }));
  expectInvalid(baseProd({ message: "x".repeat(256), targets: [{ cartLine: { id: "gid://1" } }], value: okValue }));
  expectInvalid(baseProd({ message: 123, targets: [{ cartLine: { id: "gid://1" } }], value: okValue }));
  expectInvalid(baseProd({ associatedDiscountCode: { code: "" }, targets: [{ cartLine: { id: "gid://1" } }], value: okValue }));
  expectInvalid(baseProd({ associatedDiscountCode: { code: "OK", extra: 1 }, targets: [{ cartLine: { id: "gid://1" } }], value: okValue }));
  expectInvalid(baseProd({ extra: 1, targets: [{ cartLine: { id: "gid://1" } }], value: okValue }));
  expectInvalid({ operations: [{ productDiscountsAdd: { selectionStrategy: "FIRST", candidates: [], extra: 1 } }] });

  // Order candidate target & condition rejections
  const baseOrder = (cand: Record<string, unknown>) => ({
    operations: [{ orderDiscountsAdd: { selectionStrategy: "FIRST", candidates: [cand] } }],
  });
  expectInvalid(baseOrder({ targets: [], value: okValue }));
  expectInvalid(baseOrder({ targets: [{ orderSubtotal: {} }], value: okValue }));
  expectInvalid(baseOrder({ targets: [{ orderSubtotal: { excludedCartLineIds: [""] } }], value: okValue }));
  expectInvalid(baseOrder({ targets: [{ orderSubtotal: { excludedCartLineIds: [], extra: 1 } }], value: okValue }));
  expectInvalid(
    baseOrder({
      targets: [{ orderSubtotal: { excludedCartLineIds: [] } }],
      value: okValue,
      conditions: [
        { orderMinimumSubtotal: { minimumAmount: "10.00", targetType: "LINE_ITEM", excludedCartLineIds: [] } },
      ],
    }),
  );
  expectInvalid(
    baseOrder({
      targets: [{ orderSubtotal: { excludedCartLineIds: [] } }],
      value: okValue,
      conditions: [
        { orderMinimumSubtotal: { minimumAmount: "-5.00", targetType: "ORDER_SUBTOTAL", excludedCartLineIds: [] } },
      ],
    }),
  );
  expectInvalid(
    baseOrder({
      targets: [{ orderSubtotal: { excludedCartLineIds: [] } }],
      value: okValue,
      conditions: [{ unknownCond: {} }],
    }),
  );
  // Oversized fixedAmount (> i64::MAX / > 15 integer digits) rejected cleanly as INVALID_OUTPUT.
  expectInvalid(
    baseProd({
      targets: [{ cartLine: { id: "gid://1" } }],
      value: { fixedAmount: { amount: "99999999999999999999.00" } },
    }),
  );
  expectInvalid(
    baseOrder({
      targets: [{ orderSubtotal: { excludedCartLineIds: [] } }],
      value: { fixedAmount: { amount: 1e25 } },
    }),
  );
});

test("accepts Shopify's published orderMinimumSubtotal condition (minimumAmount and excludedCartLineIds only)", () => {
  const res = validateDiscountFunctionOutput(
    JSON.stringify({
      operations: [
        {
          orderDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              {
                targets: [{ orderSubtotal: { excludedCartLineIds: [] } }],
                value: { percentage: { value: 10 } },
                conditions: [
                  { orderMinimumSubtotal: { minimumAmount: "50.00", excludedCartLineIds: ["gid://shopify/CartLine/9"] } },
                ],
              },
            ],
          },
        },
      ],
    }),
    ["ORDER"],
  );
  assert.equal(res.ok, true, res.ok ? "" : res.message);
  if (!res.ok) return;
  const op = res.result.operations[0];
  assert.equal(op.kind, "orderDiscountsAdd");
  if (op.kind !== "orderDiscountsAdd") return;
  assert.deepEqual(op.candidates[0].conditions, [
    { orderMinimumSubtotal: { minimumAmount: "50.00", excludedCartLineIds: ["gid://shopify/CartLine/9"] } },
  ]);
});

test("rejects repeated operations of the same kind", () => {
  const product = {
    productDiscountsAdd: {
      selectionStrategy: "FIRST",
      candidates: [{ targets: [{ cartLine: { id: "gid://shopify/CartLine/1" } }], value: { percentage: { value: 5 } } }],
    },
  };
  const order = {
    orderDiscountsAdd: {
      selectionStrategy: "FIRST",
      candidates: [{ targets: [{ orderSubtotal: { excludedCartLineIds: [] } }], value: { percentage: { value: 5 } } }],
    },
  };
  for (const operations of [[product, product], [order, order], [product, order, order]]) {
    const res = validateDiscountFunctionOutput(JSON.stringify({ operations }), ["PRODUCT", "ORDER"]);
    assert.equal(res.ok, false);
  }
  assert.equal(validateDiscountFunctionOutput(JSON.stringify({ operations: [product, order] }), ["PRODUCT", "ORDER"]).ok, true);
});
