// The Payments check page's words, its nav entry and its proxy prefix.
import { describe, expect, test } from "vitest";
import { NAV_SPEC, SEGMENT_LABELS, navForRole } from "../../src/lib/nav.ts";
import { emptyText, runMessage, findingSentence } from "../../src/lib/payments-check.ts";
import { ALLOWED_PREFIXES, proxyPathProblem } from "../../src/lib/proxy-prefixes.ts";

describe("Payments check", () => {
  test("it sits under Orders, for every role, and its breadcrumb is named", () => {
    const orders = NAV_SPEC.flatMap((g) => g.items).find((i) => i.id === "orders")!;
    expect(orders.children?.map((c) => c.href)).toContain("/payments-check");
    for (const role of ["owner", "staff", "agent"] as const) {
      const entry = navForRole(role).flatMap((g) => g.items).find((i) => i.id === "orders");
      expect(entry?.children?.map((c) => c.label)).toContain("Payments check");
    }
    expect(SEGMENT_LABELS["payments-check"]).toBe("Payments check");
  });

  test("the proxy lets the page read the findings and an owner start a run", () => {
    expect(ALLOWED_PREFIXES.has("payments-check")).toBe(true);
    expect(proxyPathProblem(["payments-check"], "GET", "owner")).toBeNull();
    expect(proxyPathProblem(["payments-check", "run"], "POST", "owner")).toBeNull();
  });

  test("the empty list says when the last check finished", () => {
    const now = new Date("2026-12-08T15:00:00Z");
    expect(emptyText({ finishedAt: "2026-12-08T13:24:00Z", latestStatus: "complete", latestStartedAt: "2026-12-08T13:20:00Z" }, "UTC", now))
      .toBe("Nothing differs between Stripe and your orders. The last check finished 8 Dec.");
    expect(emptyText({ finishedAt: null, latestStatus: null, latestStartedAt: null }, "UTC", now)).toMatch(/^No check has finished yet\./);
    expect(emptyText(null, "UTC", now)).toMatch(/^No check has finished yet\./);
  });

  test("a run answers in plain words", () => {
    expect(runMessage({ run: { status: "complete", open: 0 } })).toBe("The check finished. Stripe and your orders agree.");
    expect(runMessage({ run: { status: "complete", open: 1 } })).toBe("The check finished. 1 difference needs a look.");
    expect(runMessage({ run: { status: "complete", open: 3 } })).toBe("The check finished. 3 differences need a look.");
    expect(runMessage({ run: { status: "running" } })).toMatch(/part way/);
    expect(runMessage({ run: { status: "failed" } })).toMatch(/could not read everything/);
  });
});

test("keeps the payment result and prints one final stop and a readable dollar amount", () => {
  expect(findingSentence("Stripe refunded USD 10.00 on order 51 (pending).", "USD")).toBe("Stripe refunded $10.00 on order 51 (pending).");
  expect(findingSentence("Check EUR 19.99")).toBe("Check EUR 19.99.");
});

test.each(["CAD", undefined])("keeps USD explicit for a %s shop", (currency) => {
  expect(findingSentence("Stripe refunded USD 10.00", currency)).toBe("Stripe refunded USD 10.00.");
});
