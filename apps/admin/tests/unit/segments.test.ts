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
    "(Customer tag does not have vip_only AND Amount spent (minor units) at least 9223372036854775807) OR Email marketing status is one of not subscribed, pending",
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
