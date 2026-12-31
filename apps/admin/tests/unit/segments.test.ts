import { expect, test } from "vitest";
import { SEGMENT_TEMPLATES, group, summarizeQuery, type QueryAst } from "../../src/lib/segments.ts";

test("summaries preserve nesting, exact amounts and literal underscores", () => {
  const query: QueryAst = {
    combinator: "any",
    predicates: [
      {
        combinator: "all",
        predicates: [
          { field: "tag", op: "not_has", value: "vip_only" },
          { field: "amount_spent_minor", op: "gte", value: "9223372036854775807" },
        ],
      },
      { field: "email_marketing_state", op: "in", value: ["not_subscribed", "pending"] },
    ],
  };
  expect(summarizeQuery(query)).toBe(
    "(Customer does not have the tag “vip_only” and Amount spent (minor units) at least 9223372036854775807) or Email marketing status is one of not subscribed, pending",
  );
});

test("a redacted definition is never presented as matching everyone", () => {
  expect(summarizeQuery(null)).toBe("Definition hidden");
});

test("templates use the engine's marketing states and integer order counts", () => {
  expect(SEGMENT_TEMPLATES.map((t) => t.queryAst)).toEqual([
    group({ field: "email_marketing_state", op: "eq", value: "subscribed" }),
    group({ field: "orders_count", op: "gte", value: 2 }),
    group({ field: "email_marketing_state", op: "eq", value: "unsubscribed" }),
    group({ field: "tag", op: "has", value: "vip" }),
  ]);
});

test.each([["orders_count", "neq"], ["future_field", "eq"]])("preserves unfamiliar %s %s rules as text", (field, op) => {
  const rule = { field, op, value: 3 };
  expect(summarizeQuery({ combinator: "all", predicates: [rule] } as QueryAst)).toBe(JSON.stringify(rule));
});

test("compact group definitions use shop money and country without changing rule values", () => {
  const query: QueryAst = { combinator: "all", predicates: [
    { field: "amount_spent_minor", op: "gte", value: "50000" },
    { field: "country_code", op: "eq", value: "GB" },
  ] };
  expect(summarizeQuery(query, true, "USD")).toBe("Amount spent is at least $500.00 and Country is GB");
  expect(summarizeQuery(query)).toContain("50000");
});
