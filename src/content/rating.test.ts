import assert from "node:assert/strict";
import { test } from "node:test";
import { checkValidationInput, validationProblem } from "./validations.ts";
import { normalizeValue } from "./values.ts";

const shopify = '{"scale_min":"1.0","scale_max":"5.0","value":"4.67"}';
const numeric = '{"scale_min":1,"scale_max":5,"value":4.5}';

test("ratings preserve decimal strings and numbers in scalar and list values", () => {
  for (const value of [shopify, numeric, '{"scale_min":"-1.5","scale_max":5,"value":"0"}']) {
    assert.equal(normalizeValue("rating", value), value);
  }
  const list = `[${shopify},${numeric}]`;
  assert.equal(normalizeValue("list.rating", list), list);
});

test("every rating field requires a finite number or a decimal string", () => {
  for (const key of ["value", "scale_min", "scale_max"]) {
    for (const invalid of ["abc", "", "NaN", "Infinity", "1e9", " 1", "0x1", "9".repeat(310), null, undefined, true, [], {}]) {
      const value = JSON.stringify({ ...JSON.parse(shopify), [key]: invalid });
      assert.throws(() => normalizeValue("rating", value), /not a valid rating/);
      assert.throws(() => normalizeValue("list.rating", `[${shopify},${value}]`), /not a valid list.rating/);
    }
  }
  for (const value of ["null", "[]", numeric.replace("4.5", "1e999")]) {
    assert.throws(() => normalizeValue("rating", value), /not a valid rating/);
  }
});

test("rating definitions match scale endpoints numerically and bound every score inclusively", () => {
  const rules = checkValidationInput("rating", [{ name: "scale_min", value: "1" }, { name: "scale_max", value: "5" }])!;
  for (const value of [shopify, numeric, shopify.replace("4.67", "1.0"), numeric.replace("4.5", "5")]) {
    assert.equal(validationProblem("rating", rules, value), null);
  }
  for (const value of [shopify.replace("4.67", "0.9"), numeric.replace("4.5", "5.1"), shopify.replace("1.0", "0.0"), numeric.replace(":5,", ":6,")]) {
    assert.ok(validationProblem("rating", rules, value));
    assert.ok(validationProblem("list.rating", rules, `[${shopify},${value}]`));
  }
});

test("invalid rating bounds are refused on new and stored definitions", () => {
  for (const value of ["1e9", "9".repeat(310)]) {
    const rules = [{ name: "scale_max", value }];
    assert.throws(() => checkValidationInput("rating", rules));
    assert.match(validationProblem("rating", rules, shopify) ?? "", /rule scale_max/);
  }
});
