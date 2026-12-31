import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSettingsMenuItems, menuScope } from "../../src/lib/settings-scope.ts";
import type { SessionData } from "../../src/lib/session.ts";
import type { SettingsIndexView } from "../../src/lib/settings-types.ts";

vi.mock("next/navigation", () => ({
  usePathname: () => "/settings",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: vi.fn() }));

import SettingsLayout from "../../src/app/(admin)/settings/layout.tsx";
import { requireServerSession } from "../../src/lib/principal.ts";

const OWNER: SessionData = {
  principal: {
    id: "owner", name: "Store owner", kind: "person", role: "owner", orgId: "org-1",
    orgName: "Harbor Goods", currency: "USD",
  },
  key: "fixture", exp: 1800000000, sid: "fixture-session-id-0001",
};

const page = (id: string, title: string, href = `/settings/${id}`, ownerOnly = false) => ({ id, title, hint: "", href, ownerOnly });
const CURRENT_INDEX: SettingsIndexView = {
  groups: [
    {
      group: "parity",
      title: "Store settings",
      pages: [
        page("general", "General"),
        page("users", "Users and permissions", "/keys", true),
        page("billing", "Billing", "/settings/billing", true),
        page("payments", "Payments"),
        page("shipping", "Shipping and delivery", "/settings#shipping"),
        page("markets", "Markets", "/markets"),
        page("apps", "Apps and sales channels"),
        page("brand", "Brand", "/settings#brand"),
      ],
    },
    {
      group: "platform",
      title: "Archway Commerce",
      pages: [page("approvals", "Approvals", "/approvals"), page("filters", "Storefront filters", "/settings#filters")],
    },
  ],
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("one store settings menu without a second organization section", () => {
  it("maps parity pages to store and platform pages to platform", () => {
    expect(menuScope("parity")).toBe("store");
    expect(menuScope("platform")).toBe("platform");
  });

  it("keeps the engine's order in one store list, before Archway Commerce", () => {
    expect(buildSettingsMenuItems(CURRENT_INDEX.groups, "owner").map((item) => [item.scope, item.label, item.href])).toEqual([
      ["store", "General", "/settings/general"],
      ["store", "Users and permissions", "/users"],
      ["store", "Billing", "/settings/billing"],
      ["store", "Payments", "/settings/payments"],
      ["store", "Shipping and delivery", "/settings?section=shipping"],
      ["store", "Apps", "/settings/apps"],
      ["store", "Bulk operations", "/settings/bulk-operations"],
      ["platform", "Approvals", "/approvals"],
      ["platform", "Storefront filters", "/settings?section=filters"],
    ]);
  });

  it("keeps the engine's own Bulk operations entry when its registry lists one", () => {
    const groups: SettingsIndexView["groups"] = [
      { group: "parity", title: "Store settings", pages: [page("apps", "Apps"), page("bulk-operations", "Bulk operations (engine)", "/settings/bulk-operations")] },
    ];
    expect(buildSettingsMenuItems(groups, "owner").map((item) => item.label)).toEqual(["Apps", "Bulk operations (engine)"]);
  });

  it("hides the Organization page an older engine still lists", () => {
    const groups: SettingsIndexView["groups"] = [
      { group: "parity", title: "Store settings", pages: [page("general", "General"), page("organization", "Organization", "/settings/organization", true)] },
    ];
    expect(buildSettingsMenuItems(groups, "owner").map((item) => item.label)).toEqual(["General"]);
  });

  it("leaves the owner's pages out for staff", () => {
    expect(buildSettingsMenuItems(CURRENT_INDEX.groups, "staff").map((item) => item.label)).toEqual([
      "General", "Payments", "Shipping and delivery", "Apps", "Bulk operations", "Approvals", "Storefront filters",
    ]);
  });

  it("links Taxes and duties directly to /settings/taxes and hides Partner billing in standalone mode", () => {
    const groups: SettingsIndexView["groups"] = [
      {
        group: "parity",
        title: "Store settings",
        pages: [
          page("taxes", "Taxes and duties", "/settings#tax"),
          page("partner-billing", "Partner billing", "/settings/partner-billing", true),
        ],
      },
    ];
    const standalone = buildSettingsMenuItems(groups, "owner", {});
    expect(standalone.map((i) => [i.id, i.href])).toEqual([["taxes", "/settings/taxes"]]);

    const platform = buildSettingsMenuItems(groups, "owner", { ARCHWAY_PLATFORM_MODE: "1" });
    expect(platform.map((i) => [i.id, i.href])).toEqual([
      ["taxes", "/settings/taxes"],
      ["partner-billing", "/settings/partner-billing"],
    ]);

    const consoleMode = buildSettingsMenuItems(groups, "owner", { CONSOLE_OIDC_ENABLED: "true" });
    expect(consoleMode.map((i) => i.id)).toEqual(["taxes", "partner-billing"]);

    expect(buildSettingsMenuItems(groups, "staff", { ARCHWAY_PLATFORM_MODE: "1" }).map((i) => i.id)).toEqual(["taxes"]);
  });

  it("renders one store section and Archway Commerce in SettingsLayout without fetching /me for an organization name", async () => {
    vi.mocked(requireServerSession).mockResolvedValue(OWNER);
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/settings-pages")) return Response.json(CURRENT_INDEX);
      if (url.endsWith("/shop")) return Response.json({ name: "Harbor Goods" });
      if (url.endsWith("/domains?view=summary")) return Response.json({ primary: "harbor.example", shopDomain: "harbor.example" });
      throw new Error(`Unexpected request: ${url}`);
    }));

    const html = renderToStaticMarkup(await SettingsLayout({ children: createElement("p", null, "Body") }));
    const sections = [...html.matchAll(/<section id="([^"]+)" aria-label="([^"]+)"/g)].map((m) => [m[1], m[2]]);
    expect(sections).toEqual([
      ["settings-store", "Harbor Goods"],
      ["archway-commerce", "Archway Commerce"],
    ]);
    expect(html).not.toContain('id="settings-organization"');
    expect(html).not.toContain('href="/settings/organization"');
    expect(urls.some((url) => url.includes("/admin/v1/me"))).toBe(false);
  });

  it("renders dedicated icons for search, return-policy, and shipping-providers in SettingsMenu instead of the Braces fallback", async () => {
    const { SettingsMenu } = await import("../../src/app/(admin)/settings/settings-menu.tsx");
    const html = renderToStaticMarkup(
      createElement(
        SettingsMenu,
        {
          items: [
            { id: "search", scope: "platform", label: "Search and discovery", href: "/settings/search" },
            { id: "return-policy", scope: "store", label: "Return rules", href: "/settings/return-policy" },
            { id: "shipping-providers", scope: "platform", label: "Shipping providers", href: "/settings/archway/shipping-providers" },
          ],
          loadFailed: false,
          storeName: "Harbor Goods",
          domain: "harbor.example",
        },
        createElement("p", null, "Body"),
      ),
    );
    expect(html).toContain("lucide-rotate-ccw");
    expect(html).toContain("lucide-package");
    expect(html).toContain("lucide-search");
    expect(html).not.toContain("lucide-braces");
  });
});
