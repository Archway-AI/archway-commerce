import { describe, expect, test } from "vitest";
import type { CustomerSummary } from "../../src/lib/engine-types.ts";
import {
  EMPTY_CRITERIA,
  evaluateSegmentMembers,
  loadSegmentCustomers,
  segmentCustomerQuery,
  segmentPoolNotice,
} from "../../src/lib/segments.ts";

const customer = (n: number, over: Partial<CustomerSummary> = {}): CustomerSummary => ({
  id: `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`,
  email: `c${n}@example.com`,
  acceptsMarketing: n % 2 === 0,
  ordersCount: n % 3,
  totalSpentMinor: String(n * 100),
  ...over,
});

/** The engine's GET /customers: `first` rows after the id `after`, in id order, at most 100 a page. */
function customerList(total: number, failOnPage?: number) {
  const all = Array.from({ length: total }, (_, i) => customer(i + 1));
  const asked: URLSearchParams[] = [];
  const getPage = async (qs: string) => {
    const params = new URLSearchParams(qs);
    asked.push(params);
    if (failOnPage === asked.length) return { ok: false as const, error: "engine unavailable" };
    const first = Number(params.get("first"));
    if (!(first >= 1 && first <= 100)) return { ok: false as const, error: "first must be a whole number from 1 to 100" };
    const after = params.get("after");
    const start = after ? all.findIndex((c) => c.id === after) + 1 : 0;
    const items = all.slice(start, start + first);
    const more = start + first < all.length;
    return { ok: true as const, data: { customers: items, pageInfo: { hasNextPage: more, nextCursor: more ? items[items.length - 1]!.id : null } } };
  };
  return { getPage, asked };
}

describe("the customers a segment is counted against", () => {
  test("pages past the first 100 customers and asks for order stats", async () => {
    const list = customerList(250);
    const pool = await loadSegmentCustomers(list.getPage, segmentCustomerQuery(EMPTY_CRITERIA));
    expect(pool.customers).toHaveLength(250);
    expect(pool.complete).toBe(true);
    expect(segmentPoolNotice(pool)).toBeNull();
    expect(list.asked).toHaveLength(3);
    expect(list.asked.every((p) => p.get("includeStats") === "true" && p.get("redacted") === "false")).toBe(true);
    const members = evaluateSegmentMembers(pool.customers, { ...EMPTY_CRITERIA, minOrders: 2 }, "USD");
    expect(members).toHaveLength(83);
  });

  test("stops at the cap and says the counts cover only the first customers", async () => {
    const pool = await loadSegmentCustomers(customerList(2_500).getPage, segmentCustomerQuery(EMPTY_CRITERIA));
    expect(pool.customers).toHaveLength(2_000);
    expect(pool.complete).toBe(false);
    expect(segmentPoolNotice(pool)).toBe("Counts cover the first 2,000 customers.");
  });

  test("a failed page keeps what was read and says so", async () => {
    const pool = await loadSegmentCustomers(customerList(300, 2).getPage, segmentCustomerQuery(EMPTY_CRITERIA));
    expect(pool.customers).toHaveLength(100);
    expect(pool.complete).toBe(false);
    expect(segmentPoolNotice(pool)).toBe("Counts cover the first 100 customers: the rest could not be read (engine unavailable).");
  });

  test("the spend threshold uses the shop currency's minor unit", () => {
    const yen = customer(1, { totalSpentMinor: "1000" });
    expect(evaluateSegmentMembers([yen], { ...EMPTY_CRITERIA, minSpentMajor: 1000 }, "JPY")).toHaveLength(1);
    expect(evaluateSegmentMembers([yen], { ...EMPTY_CRITERIA, minSpentMajor: 1001 }, "JPY")).toHaveLength(0);
    const dinar = customer(2, { totalSpentMinor: "1500" });
    expect(evaluateSegmentMembers([dinar], { ...EMPTY_CRITERIA, minSpentMajor: 1.5 }, "KWD")).toHaveLength(1);
    expect(evaluateSegmentMembers([dinar], { ...EMPTY_CRITERIA, minSpentMajor: 1.501 }, "KWD")).toHaveLength(0);
    const dollars = customer(3, { totalSpentMinor: "1500" });
    expect(evaluateSegmentMembers([dollars], { ...EMPTY_CRITERIA, minSpentMajor: 15 }, "USD")).toHaveLength(1);
  });
});
