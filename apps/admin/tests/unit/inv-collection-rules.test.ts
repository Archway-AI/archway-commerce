import { describe, expect, it } from "vitest";
import {
  COLUMN_ORDER,
  COLUMNS,
  changeColumn,
  changeRelation,
  describeRow,
  newRow,
  relationsFor,
  rowProblem,
  rowsToRuleSet,
  ruleSetToRows,
  sameRules,
  valueKind,
  type ConditionRow,
  type RuleColumn,
} from "../../src/lib/inv/collection-rules.ts";

const row = (column: RuleColumn, relation: ConditionRow["relation"], value: string, id = "r"): ConditionRow => ({ id, column, relation, value });

describe("relations and value kinds per column", () => {
  it("offers text operators for text columns and numeric operators for numbers", () => {
    expect(relationsFor("TITLE")).toEqual(["EQUALS", "NOT_EQUALS", "STARTS_WITH", "ENDS_WITH", "CONTAINS", "NOT_CONTAINS"]);
    expect(relationsFor("VARIANT_PRICE")).toEqual(["EQUALS", "NOT_EQUALS", "GREATER_THAN", "LESS_THAN"]);
    expect(relationsFor("VARIANT_WEIGHT")).toContain("IS_SET");
    expect(relationsFor("TAG")).not.toContain("IS_SET");
    expect(relationsFor("IS_PRICE_REDUCED")).toEqual(["EQUALS"]);
  });

  it("asks for no value when the relation is about being empty", () => {
    expect(valueKind("TYPE", "IS_SET")).toBe("none");
    expect(valueKind("VARIANT_COMPARE_AT_PRICE", "IS_NOT_SET")).toBe("none");
    expect(valueKind("TYPE", "EQUALS")).toBe("text");
    expect(valueKind("VARIANT_INVENTORY", "LESS_THAN")).toBe("number");
    expect(valueKind("IS_PRICE_REDUCED", "EQUALS")).toBe("boolean");
  });

  it("lists every offered column once, each with a label", () => {
    expect(new Set(COLUMN_ORDER).size).toBe(COLUMN_ORDER.length);
    for (const column of COLUMN_ORDER) {
      expect(COLUMNS[column].offered).toBe(true);
      expect(COLUMNS[column].label.length).toBeGreaterThan(0);
    }
    expect(COLUMN_ORDER).not.toContain("PRODUCT_TAXONOMY_NODE_ID");
  });
});

describe("editing a row", () => {
  it("keeps the relation and value when the new column takes them", () => {
    const next = changeColumn(row("TITLE", "CONTAINS", "hat"), "VARIANT_TITLE");
    expect(next).toMatchObject({ column: "VARIANT_TITLE", relation: "CONTAINS", value: "hat" });
  });

  it("falls back to the first relation and clears the value when the kind changes", () => {
    const next = changeColumn(row("TITLE", "CONTAINS", "hat"), "VARIANT_PRICE");
    expect(next).toMatchObject({ column: "VARIANT_PRICE", relation: "EQUALS", value: "" });
    const flag = changeColumn(row("TITLE", "EQUALS", "hat"), "IS_PRICE_REDUCED");
    expect(flag).toMatchObject({ relation: "EQUALS", value: "true" });
  });

  it("clears the value when the relation is about being empty", () => {
    expect(changeRelation(row("TYPE", "EQUALS", "Hats"), "IS_NOT_SET").value).toBe("");
  });

  it("starts a new row on the first column with an empty value", () => {
    expect(newRow()).toMatchObject({ column: "TAG", relation: "EQUALS", value: "" });
  });
});

describe("checking a row", () => {
  it("wants a value for text and number relations", () => {
    expect(rowProblem(row("VENDOR", "EQUALS", "  "))).toBe("Enter a value.");
    expect(rowProblem(row("VENDOR", "EQUALS", "Acme"))).toBeNull();
    expect(rowProblem(row("VENDOR", "IS_SET", ""))).toBeNull();
  });

  it("takes whole or decimal numbers, and a minus only for inventory", () => {
    expect(rowProblem(row("VARIANT_PRICE", "GREATER_THAN", "19.99"))).toBeNull();
    expect(rowProblem(row("VARIANT_PRICE", "GREATER_THAN", "-1"))).toBe("Enter a number of 0 or more.");
    expect(rowProblem(row("VARIANT_PRICE", "GREATER_THAN", "ten"))).toBe("Enter a number of 0 or more.");
    expect(rowProblem(row("VARIANT_INVENTORY", "LESS_THAN", "-5"))).toBeNull();
    expect(rowProblem(row("VARIANT_INVENTORY", "LESS_THAN", "1e3"))).toBe("Enter a number.");
  });

  it("refuses a text value over 255 characters", () => {
    expect(rowProblem(row("TITLE", "CONTAINS", "x".repeat(256)))).toBe("Use 255 characters or fewer.");
  });
});

describe("rows to the engine's rule set and back", () => {
  it("builds an all-conditions rule set with trimmed values", () => {
    const result = rowsToRuleSet([row("VENDOR", "EQUALS", " Acme ", "a"), row("VARIANT_PRICE", "LESS_THAN", "50", "b")], true);
    expect(result).toEqual({
      ok: true,
      ruleSet: {
        appliedDisjunctively: false,
        rules: [
          { column: "VENDOR", relation: "EQUALS", condition: "Acme" },
          { column: "VARIANT_PRICE", relation: "LESS_THAN", condition: "50" },
        ],
      },
    });
  });

  it("builds an any-condition rule set and sends an empty condition for is empty", () => {
    const result = rowsToRuleSet([row("TYPE", "IS_NOT_SET", "stale value", "a"), row("TAG", "EQUALS", "sale", "b")], false);
    expect(result.ok && result.ruleSet).toEqual({
      appliedDisjunctively: true,
      rules: [
        { column: "TYPE", relation: "IS_NOT_SET", condition: "" },
        { column: "TAG", relation: "EQUALS", condition: "sale" },
      ],
    });
  });

  it("fails with no rows, and names each incomplete row", () => {
    expect(rowsToRuleSet([], true)).toMatchObject({ ok: false, message: "Add at least one condition." });
    const result = rowsToRuleSet([row("TAG", "EQUALS", "", "a"), row("TITLE", "CONTAINS", "x", "b")], true);
    expect(result).toMatchObject({ ok: false, problems: { a: "Enter a value." } });
  });

  it("round-trips a stored rule set", () => {
    const stored = {
      appliedDisjunctively: true,
      rules: [
        { column: "TAG", relation: "CONTAINS", condition: "summer" },
        { column: "VARIANT_COMPARE_AT_PRICE", relation: "IS_SET", condition: "" },
        { column: "IS_PRICE_REDUCED", relation: "EQUALS", condition: "true" },
      ],
    };
    const { rows, matchAll, unknownRules } = ruleSetToRows(stored);
    expect(matchAll).toBe(false);
    expect(unknownRules).toBe(0);
    const again = rowsToRuleSet(rows, matchAll);
    expect(again.ok && again.ruleSet).toEqual(stored);
  });

  it("counts a rule it does not know instead of guessing", () => {
    const { rows, unknownRules } = ruleSetToRows({ appliedDisjunctively: false, rules: [{ column: "METAFIELD", relation: "EQUALS", condition: "x" }, { column: "TAG", relation: "EQUALS", condition: "a" }] });
    expect(rows).toHaveLength(1);
    expect(unknownRules).toBe(1);
  });

  it("reads no rule set as no rows, match all", () => {
    expect(ruleSetToRows(null)).toEqual({ rows: [], matchAll: true, unknownRules: 0 });
  });
});

describe("telling whether the rules changed", () => {
  const base = [row("TAG", "EQUALS", "sale", "a"), row("VENDOR", "EQUALS", "Acme", "b")];
  it("ignores row ids and surrounding spaces", () => {
    expect(sameRules(base, true, [row("TAG", "EQUALS", " sale ", "x"), row("VENDOR", "EQUALS", "Acme", "y")], true)).toBe(true);
  });
  it("sees a changed value, a changed row count and, with two rows or more, the match mode", () => {
    expect(sameRules(base, true, [row("TAG", "EQUALS", "new", "x"), base[1]!], true)).toBe(false);
    expect(sameRules(base, true, [base[0]!], true)).toBe(false);
    expect(sameRules(base, true, base, false)).toBe(false);
  });
  it("does not count the match mode for a single row", () => {
    expect(sameRules([base[0]!], true, [base[0]!], false)).toBe(true);
  });
});

describe("describing a row", () => {
  it("reads as a sentence", () => {
    expect(describeRow(row("VENDOR", "EQUALS", "Acme"))).toBe("Product vendor is equal to Acme");
    expect(describeRow(row("TYPE", "IS_SET", ""))).toBe("Product type is not empty");
    expect(describeRow(row("IS_PRICE_REDUCED", "EQUALS", "true"))).toBe("Price reduced is yes");
  });
});
