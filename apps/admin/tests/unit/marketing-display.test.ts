import { expect, it } from "vitest";
import { audienceDisplay, promotionDisplay, recoveryDisplay, reportCurrency } from "../../src/lib/marketing-display.ts";
import { reportedSessions } from "../../src/lib/marketing.ts";

const moss = { id: "moss", code: "MOSS", title: "Moss", method: "code", active: true, startsAt: null, endsAt: null };
const sale = { discount_id: "moss", code: "MOSS", title: "Moss", orders: 2, net_sales: -144, discounts: 10 };

it("keeps a loaded promotion when the sales report is unavailable", () => {
  const display = promotionDisplay([moss], null);
  expect(display).toMatchObject({ activeCount: 1, attributedOrders: null, attributedNetSalesMinor: null });
  expect(display.rows[0]).toMatchObject({ status: "active", orders: null, netSalesMinor: null });
});

it("keeps negative sales without declaring missing discount records expired", () => {
  const display = promotionDisplay(null, [sale]);
  expect(display).toMatchObject({ activeCount: null, scheduledCount: null, attributedOrders: 2, attributedNetSalesMinor: -144 });
  expect(display.rows[0]).toMatchObject({ status: null, orders: 2, netSalesMinor: -144 });
  expect(promotionDisplay([], [sale]).rows[0]?.status).toBeNull();
});

it("keeps genuine zeros and withholds incomplete totals", () => {
  expect(promotionDisplay([], [])).toMatchObject({ activeCount: 0, attributedNetSalesMinor: 0, attributedOrders: 0 });
  expect(promotionDisplay(null, null)).toMatchObject({ activeCount: null, attributedNetSalesMinor: null, attributedOrders: null });
  expect(promotionDisplay([moss], [{ ...sale, net_sales: NaN }])).toMatchObject({ attributedOrders: 2, attributedNetSalesMinor: null });
});

it("does not silently switch currencies or decimal places", () => {
  const digits = (code: string) => code === "JPY" ? 0 : 2;
  expect(reportCurrency("jpy", digits)).toBe("JPY");
  expect(reportCurrency("EUR", digits)).toBe("EUR");
  for (const code of [null, "", "BAD", "KWD"]) expect(reportCurrency(code, digits)).toBeNull();
});

it("distinguishes unavailable recovery and notice settings from disabled and zero", () => {
  expect(recoveryDisplay(null, undefined)).toMatchObject({ status: "Unavailable", summary: "Unavailable", rate: "Recovery rate unavailable" });
  expect(recoveryDisplay({ all: 0, recovered: 0, notRecovered: 0 }, false))
    .toMatchObject({ status: "Disabled", summary: "0 of 0", rate: "No abandoned checkouts yet" });
  expect(recoveryDisplay({ all: 5, recovered: 2, notRecovered: 3 }, true))
    .toMatchObject({ status: "Enabled", summary: "2 of 5", rate: "40% recovery rate" });
});

it("does not turn missing subscribers and omitted pixel reads into zeros", () => {
  const missing = audienceDisplay(null, null);
  expect(missing).toMatchObject({ activePixels: "Unavailable", subscriberCount: "Unavailable", optedIn: "Unavailable" });
  expect(reportedSessions({ sessions: 0, orders: 0 }, missing.tracking)).toBeNull();
  expect(reportedSessions({ sessions: 5, orders: 1 }, missing.tracking)).toBe(5);
  expect(audienceDisplay({ customers: [], pageInfo: { nextCursor: null } }, []))
    .toMatchObject({ activePixels: "0 active", subscriberCount: "0", optedIn: "0 opted in" });
  const loaded = audienceDisplay({ customers: [{}], pageInfo: { nextCursor: "more" } }, [{ status: "connected" }]);
  expect(loaded).toMatchObject({ activePixels: "1 active", subscriberCount: "1+", optedIn: "1+ opted in" });
  expect(reportedSessions({ sessions: 0, orders: 0 }, loaded.tracking)).toBe(0);
});
