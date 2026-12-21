import { describe, expect, test } from "vitest";
import {
  evaluateSegmentMembers,
  formatSegmentQuery,
  parseSegments,
  segmentCustomerQuery,
  summarizeSegmentCriteria,
  validateSegmentDraft,
  type CustomerSegment,
} from "../../src/lib/segments.ts";
import type { CustomerSummary } from "../../src/lib/engine-types.ts";

const sampleCustomers: CustomerSummary[] = [
  {
    id: "c1",
    email: "ada@example.com",
    firstName: "Ada",
    lastName: "Lovelace",
    acceptsMarketing: true,
    ordersCount: 3,
    totalSpentMinor: "15000",
    currency: "USD",
    tags: ["vip", "early-access"],
  },
  {
    id: "c2",
    email: "bob@example.com",
    firstName: "Bob",
    lastName: "Builder",
    acceptsMarketing: false,
    ordersCount: 1,
    totalSpentMinor: "2500",
    currency: "USD",
    tags: ["wholesale"],
  },
  {
    id: "c3",
    email: "claire@example.com",
    firstName: "Claire",
    lastName: "Chen",
    acceptsMarketing: true,
    ordersCount: 0,
    totalSpentMinor: "0",
    currency: "USD",
    tags: ["vip"],
  },
];

describe("customer segments domain helpers (item 10)", () => {
  test("parses well-formed saved segments and drops corrupted entries", () => {
    const parsed = parseSegments([
      {
        id: "seg-1",
        name: "VIP Subscribers",
        criteria: { marketing: "subscribed", tag: "vip", q: "", minOrders: 1, minSpentMajor: null },
        updatedAt: "2026-12-12T10:00:00Z",
      },
      { bad: true },
      null,
    ]);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.name).toBe("VIP Subscribers");
    expect(parsed[0]?.criteria.marketing).toBe("subscribed");
    expect(parsed[0]?.criteria.minOrders).toBe(1);
  });

  test("builds engine /customers query params and evaluates additional criteria locally", () => {
    const criteria: CustomerSegment["criteria"] = {
      marketing: "subscribed",
      tag: "vip",
      q: "",
      minOrders: 2,
      minSpentMajor: 100,
    };
    const qs = segmentCustomerQuery(criteria);
    expect(qs.get("marketing")).toBe("subscribed");
    expect(qs.get("tag")).toBe("vip");
    expect(qs.get("redacted")).toBe("false");

    const members = evaluateSegmentMembers(sampleCustomers, criteria, "USD");
    expect(members.map((c) => c.id)).toEqual(["c1"]);

    const empty = evaluateSegmentMembers(sampleCustomers, {
      marketing: "all",
      tag: "nonexistent-tag",
      q: "",
      minOrders: null,
      minSpentMajor: null,
    }, "USD");
    expect(empty).toEqual([]);
  });

  test("formats human summary and readable segment query", () => {
    const criteria: CustomerSegment["criteria"] = {
      marketing: "subscribed",
      tag: "vip",
      q: "example.com",
      minOrders: 2,
      minSpentMajor: 50,
    };
    expect(summarizeSegmentCriteria(criteria)).toEqual([
      "Email marketing: Subscribed",
      "Tag: vip",
      "Matches: example.com",
      "Orders ≥ 2",
      "Total spent ≥ 50",
    ]);
    expect(formatSegmentQuery(criteria)).toBe(
      "email_subscription_status = 'SUBSCRIBED' AND customer_tags CONTAINS 'vip' AND query CONTAINS 'example.com' AND number_of_orders >= 2 AND amount_spent >= 50",
    );
  });

  test("validates segment draft names and numeric thresholds", () => {
    expect(
      validateSegmentDraft({ name: "  ", marketing: "all", tag: "", q: "", minOrders: "", minSpentMajor: "" }).ok,
    ).toBe(false);
    expect(
      validateSegmentDraft({ name: "Bad", marketing: "all", tag: "", q: "", minOrders: "-2", minSpentMajor: "" }).ok,
    ).toBe(false);
    const ok = validateSegmentDraft({
      name: "Repeat VIPs",
      marketing: "subscribed",
      tag: "vip",
      q: "",
      minOrders: "2",
      minSpentMajor: "75",
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.name).toBe("Repeat VIPs");
      expect(ok.criteria).toEqual({
        marketing: "subscribed",
        tag: "vip",
        q: "",
        minOrders: 2,
        minSpentMajor: 75,
      });
    }
  });
});
