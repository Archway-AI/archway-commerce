import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decimal, fractionDigits, minorUnitsForMajor } from "../format.ts";
import { currencyOfParams } from "./actions.ts";
import { DEFAULT_RULES, evaluate, levelOf, parseOverrides, PolicyError, rulesWith, thresholdMinorFor } from "./policy.ts";
import type { Actor } from "./port.ts";

const agent: Actor = { kind: "agent", id: "agent-1", display: "Refund bot", role: "agent", orgId: "org-1", onBehalfOf: "staff-1" };

describe("currency minor-unit scaling", () => {
  test("fractionDigits, minorUnitsForMajor and decimal handle 0-, 2- and 3-decimal currencies and lowercase codes", () => {
    for (const code of ["JPY", "KRW", "jpy", " krw "]) {
      assert.equal(fractionDigits(code), 0, code);
      assert.equal(minorUnitsForMajor(50, code), 50, code);
      assert.equal(decimal(49, code), "49.0", code);
      assert.equal(decimal(50, code), "50.0", code);
    }
    for (const code of ["USD", "CAD", "usd", " cad "]) {
      assert.equal(fractionDigits(code), 2, code);
      assert.equal(minorUnitsForMajor(50, code), 5000, code);
      assert.equal(decimal(4999, code), "49.99", code);
      assert.equal(decimal(5000, code), "50.0", code);
    }
  });

  test("currencyOfParams normalizes 3-letter ISO codes and ignores anything else", () => {
    assert.equal(currencyOfParams({ currency: "jpy" }), "JPY");
    assert.equal(currencyOfParams({ currency: " USD " }), "USD");
    assert.equal(currencyOfParams({}), null);
    assert.equal(currencyOfParams({ currency: "US" }), null);
    assert.equal(currencyOfParams({ currency: "US1" }), null);
    assert.equal(currencyOfParams({ currency: 123 }), null);
  });
});

describe("cm.payment.refund threshold policy across currencies", () => {
  const refundRule = DEFAULT_RULES["cm.payment.refund"];

  test("thresholdMinorFor scales atOrAboveMajor inclusively and keeps above exclusive", () => {
    assert.deepEqual(thresholdMinorFor({ atOrAboveMajor: 50, level: 1 }, "JPY"), { limit: 50, inclusive: true });
    assert.deepEqual(thresholdMinorFor({ atOrAboveMajor: 50, level: 1 }, "USD"), { limit: 5000, inclusive: true });
    assert.deepEqual(thresholdMinorFor({ atOrAboveMajor: 50, level: 1 }, null), { limit: 5000, inclusive: true });
    assert.deepEqual(thresholdMinorFor({ above: 4999, level: 1 }, "JPY"), { limit: 4999, inclusive: false });
  });

  test("evaluate and levelOf enforce 50 major units for JPY and USD and default to 2 decimals when omitted", () => {
    const cases: { label: string; currency?: string; allow: number; hold: number }[] = [
      { label: "JPY (0 decimals)", currency: "JPY", allow: 49, hold: 50 },
      { label: "lowercase jpy", currency: "jpy", allow: 49, hold: 50 },
      { label: "USD (2 decimals)", currency: "USD", allow: 4999, hold: 5000 },
      { label: "currency omitted (defaults to 2 decimals)", allow: 4999, hold: 5000 },
    ];
    for (const c of cases) {
      assert.equal(levelOf(refundRule, c.allow, c.currency), 2, `${c.label} allow levelOf`);
      assert.equal(levelOf(refundRule, c.hold, c.currency), 1, `${c.label} hold levelOf`);
      const allowParams = c.currency ? { amountMinor: c.allow, currency: c.currency } : { amountMinor: c.allow };
      const holdParams = c.currency ? { amountMinor: c.hold, currency: c.currency } : { amountMinor: c.hold };
      const allowed = evaluate(DEFAULT_RULES, "cm.payment.refund", allowParams, agent);
      const held = evaluate(DEFAULT_RULES, "cm.payment.refund", holdParams, agent);
      assert.deepEqual([allowed.decision, allowed.level], ["allow", 2], `${c.label} allow evaluate`);
      assert.deepEqual([held.decision, held.level], ["needs_approval", 1], `${c.label} hold evaluate`);
    }
  });

  test("evaluate falls back to the caller-supplied currency and prefers params.currency when present", () => {
    assert.equal(evaluate(DEFAULT_RULES, "cm.payment.refund", { amountMinor: 49 }, agent, "JPY").decision, "allow");
    assert.equal(evaluate(DEFAULT_RULES, "cm.payment.refund", { amountMinor: 50 }, agent, "JPY").decision, "needs_approval");
    assert.equal(evaluate(DEFAULT_RULES, "cm.payment.refund", { amountMinor: 4999, currency: "USD" }, agent, "JPY").decision, "allow");
    assert.equal(evaluate(DEFAULT_RULES, "cm.payment.refund", { amountMinor: 5000, currency: "USD" }, agent, "JPY").decision, "needs_approval");
  });
});

describe("parseOverrides for over rules", () => {
  test("accepts atOrAboveMajor on minor-unit actions and legacy above on measured actions", () => {
    const parsed = parseOverrides({
      "cm.payment.refund": { level: 2, over: { atOrAboveMajor: 100, level: 1 } },
      "cm.draft_order.complete": { level: 2, over: { atOrAboveMajor: 25, level: 1 } },
      "cm.price.set": { level: 2, over: { above: 15, level: 1 } },
    });
    assert.deepEqual(parsed["cm.payment.refund"], { level: 2, over: { atOrAboveMajor: 100, level: 1 } });
    assert.deepEqual(parsed["cm.draft_order.complete"], { level: 2, over: { atOrAboveMajor: 25, level: 1 } });
    assert.deepEqual(parsed["cm.price.set"], { level: 2, over: { above: 15, level: 1 } });

    const rules = rulesWith(parsed);
    assert.equal(evaluate(rules, "cm.draft_order.complete", { totalMinor: 24, currency: "JPY" }, agent).decision, "allow");
    assert.equal(evaluate(rules, "cm.draft_order.complete", { totalMinor: 25, currency: "JPY" }, agent).decision, "needs_approval");

    const legacy = parseOverrides({ "cm.payment.refund": { level: 2, over: { above: 4999, level: 1 } } });
    assert.deepEqual(legacy["cm.payment.refund"], { level: 2, over: { above: 4999, level: 1 } });
    assert.equal(evaluate(rulesWith(legacy), "cm.payment.refund", { amountMinor: 4999, currency: "JPY" }, agent).decision, "allow");
    assert.equal(evaluate(rulesWith(legacy), "cm.payment.refund", { amountMinor: 5000, currency: "JPY" }, agent).decision, "needs_approval");
  });

  test("rejects invalid over definitions with PolicyError", () => {
    const invalid: [string, unknown][] = [
      ["atOrAboveMajor on percent action cm.price.set", { "cm.price.set": { level: 2, over: { atOrAboveMajor: 10, level: 1 } } }],
      ["atOrAboveMajor on percent action cm.scheduled_price.create", { "cm.scheduled_price.create": { level: 2, over: { atOrAboveMajor: 10, level: 1 } } }],
      ["over on unmeasured action", { "cm.product.update": { level: 2, over: { above: 10, level: 1 } } }],
      ["both above and atOrAboveMajor present", { "cm.payment.refund": { level: 2, over: { above: 4999, atOrAboveMajor: 50, level: 1 } } }],
      ["neither above nor atOrAboveMajor present", { "cm.payment.refund": { level: 2, over: { level: 1 } } }],
      ["unknown key on over with atOrAboveMajor", { "cm.payment.refund": { level: 2, over: { atOrAboveMajor: 50, level: 1, currency: "USD" } } }],
      ["unknown key on over with above", { "cm.price.set": { level: 2, over: { above: 10, level: 1, extra: true } } }],
      ["negative atOrAboveMajor", { "cm.payment.refund": { level: 2, over: { atOrAboveMajor: -1, level: 1 } } }],
      ["NaN atOrAboveMajor", { "cm.payment.refund": { level: 2, over: { atOrAboveMajor: Number.NaN, level: 1 } } }],
      ["Infinity atOrAboveMajor", { "cm.payment.refund": { level: 2, over: { atOrAboveMajor: Number.POSITIVE_INFINITY, level: 1 } } }],
      ["negative above", { "cm.price.set": { level: 2, over: { above: -1, level: 1 } } }],
      ["Infinity above", { "cm.price.set": { level: 2, over: { above: Number.POSITIVE_INFINITY, level: 1 } } }],
      ["non-object over", { "cm.payment.refund": { level: 2, over: null } }],
      ["array over", { "cm.payment.refund": { level: 2, over: [] } }],
    ];
    for (const [label, raw] of invalid) {
      assert.throws(() => parseOverrides(raw), PolicyError, label);
    }
  });
});

test("bulk edits honor both the batch rule and the shop's price approval threshold", () => {
  const rules = rulesWith({ "cm.price.set": { level: 2, over: { above: 3, level: 1 }, twoPeople: true } });
  const action = "cm.product.bulk_edit";
  assert.equal(evaluate(rules, action, {}, agent).decision, "allow");
  assert.equal(evaluate(rules, action, { maxPriceChangePercent: 3 }, agent).decision, "allow");
  assert.equal(evaluate(rules, action, { maxPriceChangePercent: 4 }, { ...agent, kind: "person", role: "owner" }).decision, "needs_approval");
  assert.equal(evaluate(DEFAULT_RULES, action, { maxPriceChangePercent: "infinity" }, agent).decision, "needs_approval");
  assert.equal(evaluate(rulesWith({ [action]: { level: 0 } }), action, { maxPriceChangePercent: 20 }, agent).decision, "deny");
});
