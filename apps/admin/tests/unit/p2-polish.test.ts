import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MetricsStrip } from "../../src/components/metrics-strip.tsx";
import { effectiveGiftCardStatus, giftCardStatusBadge } from "../../src/lib/gift-cards.ts";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/settings",
  useSearchParams: () => new URLSearchParams(),
}));

import { SettingsMenu } from "../../src/app/(admin)/settings/settings-menu.tsx";

describe("P2 polish: 1280px metric legibility, Settings return-arrow label, and effective gift-card status", () => {
  it("does not apply single-line truncate to MetricsStrip labels so long labels remain legible at 1280px", () => {
    const html = renderToStaticMarkup(
      createElement(MetricsStrip, {
        range: "30d",
        ranges: [{ key: "30d", label: "Last 30 days" }],
        basePath: "/orders",
        params: {},
        metrics: [
          { label: "Orders", value: "25", spark: [1, 2] },
          { label: "Order to fulfillment time", value: "No data", empty: true },
        ],
      }),
    );
    expect(html).toContain("Order to fulfillment time");
    expect(html).not.toMatch(/<dt[^>]*class="[^"]*\btruncate\b/);
  });

  it("gives the Settings return arrow an explicit accessible name", () => {
    const html = renderToStaticMarkup(
      createElement(
        SettingsMenu,
        {
          items: [{ id: "general", scope: "store", label: "General", href: "/settings" }],
          loadFailed: false,
          organizationName: "Org",
          storeName: "Store",
          domain: "store.example.com",
          userName: "Owner",
          userRole: "owner",
        } as never,
        createElement("div", null, "Body"),
      ),
    );
    expect(html).toContain('aria-label="Back to admin"');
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
