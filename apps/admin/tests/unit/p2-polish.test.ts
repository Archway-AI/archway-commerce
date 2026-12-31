import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { OrderMetrics } from "../../src/app/(admin)/orders/order-metrics.tsx";
import { effectiveGiftCardStatus, giftCardStatusBadge } from "../../src/lib/gift-cards.ts";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/settings",
  useSearchParams: () => new URLSearchParams(),
}));


describe("P2 polish: 1280px metric legibility, Settings return-arrow label, and effective gift-card status", () => {
  it("does not apply single-line truncate to MetricStrip labels so long labels remain legible at 1280px", () => {
    const html = renderToStaticMarkup(
      createElement(OrderMetrics, {
        range: "Last 30 days",
        refunds: 2, checks: 4, summary: { openUnfulfilledCount: 6, ordersCount: 25, itemsOrdered: 89, returnsCount: 3, fulfilledCount: 19, daily: [] },
      }),
    );
    for (const [label, value] of [["To pack", 6], ["Refund waiting", 2], ["Payments to check", 4]]) {
      expect(html).toMatch(new RegExp(`>${label}</dt>.*?>${value}</span></dd>`));
    }
    expect(html).not.toMatch(/<dt[^>]*class="[^"]*\btruncate\b/);
  });

  it("derives Expired effective status for an enabled gift card whose expiry has passed", () => {
    const now = new Date("2026-12-11T12:00:00Z");
    expect(effectiveGiftCardStatus({ enabled: true, expired: true, expiresOn: "2026-01-01" }, now)).toBe("expired");
    expect(effectiveGiftCardStatus({ enabled: true, expiresOn: "2026-01-01" }, now)).toBe("expired");
    expect(effectiveGiftCardStatus({ enabled: true, expired: false, expiresOn: "2027-01-01" }, now)).toBe("active");
    expect(effectiveGiftCardStatus({ enabled: false, expired: true, expiresOn: "2026-01-01" }, now)).toBe("disabled");
    expect(giftCardStatusBadge("expired")).toEqual({ label: "Expired", tone: "warning" });
    expect(giftCardStatusBadge("active")).toEqual({ label: "Enabled", tone: "success" });
    expect(giftCardStatusBadge("disabled")).toEqual({ label: "Disabled", tone: "neutral" });
  });
});

it("keeps partial approval reads and unfinished payment checks unknown", () => {
  const html = renderToStaticMarkup(createElement(OrderMetrics, { range: "Today", summary: null, refunds: null, checks: null }));
  expect(html).not.toContain(">0<");
  expect(html).toContain("Refund waiting");
});
