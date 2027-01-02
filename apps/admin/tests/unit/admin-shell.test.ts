import type { ConsoleFrame } from "@archwayai/console-kit/frame";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AdminShell, findActiveConsoleStore, formatNavCount, type AdminShellClientProps } from "../../src/components/admin-shell.tsx";
import { HomeSetupCollapsedPill } from "../../src/components/home-setup-guide.tsx";
import type { ConsoleFrameState } from "../../src/lib/console-frame.ts";
import { navForRole, titleBarForPath } from "../../src/lib/nav.ts";
import type { Role } from "../../src/lib/session.ts";

const place = vi.hoisted(() => ({ pathname: "/products", search: "" }));
const mockConsoleFrame = vi.hoisted(() => ({ value: undefined as ConsoleFrameState | undefined }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => place.pathname,
  useSearchParams: () => new URLSearchParams(place.search),
}));
vi.mock("../../src/lib/console-frame.ts", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/console-frame.ts")>("../../src/lib/console-frame.ts");
  return {
    ...actual,
    useConsoleFrame: (sessionKey: string | null) =>
      mockConsoleFrame.value !== undefined ? mockConsoleFrame.value : actual.useConsoleFrame(sessionKey),
  };
});

afterEach(() => {
  mockConsoleFrame.value = undefined;
});

function makeConsoleFrame(stores: ConsoleFrame["stores"], commerceStoreIds?: string[]): ConsoleFrame {
  return {
    schema: "archway.console-frame.v1",
    org: { id: "org_1", name: "Storybook Group", role: "owner" },
    otherOrgs: [],
    apps: [
      {
        slug: "commerce",
        name: "Commerce",
        url: "https://commerce.example.test",
        group: "sell",
        storeScope: "required",
        storeIds: commerceStoreIds ?? stores.filter((s) => s.host === "archway").map((s) => s.id),
      },
    ],
    stores,
    attention: { total: 0, byApp: {}, incomplete: [] },
    links: {
      home: "https://console.example.test/",
      stores: "https://console.example.test/stores",
      attention: "https://console.example.test/attention",
      people: "https://console.example.test/people",
      orgSettings: "https://console.example.test/settings",
      mySettings: "https://console.example.test/settings/profile",
    },
  };
}

/** The first paint: what the server sends before any page has given its own title. */
function firstPaint(pathname: string, { role = "owner", ...over }: Partial<AdminShellClientProps> & { role?: Role } = {}) {
  place.pathname = pathname;
  const props: AdminShellClientProps = {
    hasSettings: role !== "agent",
    consoleSession: null,
    accountName: "Sam Staff",
    storeName: "Archway Goods",
    storeAction: { label: "General settings", href: "/settings/general" },
    nav: navForRole(role),
    signOutAction: "/sign-out",
    children: null,
    ...over,
  };
  return renderToStaticMarkup(createElement(AdminShell, props));
}
const title = (html: string) => [...html.matchAll(/<h1[^>]*>([^<]*)/g)].map((m) => m[1]);
/** The entries of the left column, in order. The phone's menu is not in the first paint. */
const entries = (html: string) => [...html.matchAll(/class="aui-frame__item[^"]*"[^>]*>(.*?)<\/a>/g)].map((m) => m[1]!.replace(/<svg.*?<\/svg>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());

describe("the shared menu", () => {
  test("names the subscriptions workspace within Products", () => {
    expect(title(firstPaint("/subscriptions"))).toEqual(["Subscriptions"]);
  });

  test("names the page, the app and the store in the first paint, and says nothing about Console", () => {
    const html = firstPaint("/products");
    expect(title(html)).toEqual(["Products"]);
    expect(html).toContain("Commerce");
    expect(html).toContain("Archway Goods");
    expect(html).not.toContain("aui-store-icon");
    const separate = firstPaint("/products", { organizationName: "Other organization" });
    expect(separate).toContain("Other organization");
    expect(separate).toContain("Archway Goods");
    expect(separate).toContain("aui-store-icon");
    expect(html).not.toMatch(/Console|Loading organization|Organization unavailable/);
  });

  test("holds Console's place while it is asked, for a person who came in through Console", () => {
    const html = firstPaint("/products", { consoleSession: "shop_1:key_1" });
    expect(html).toContain("Loading organization");
    expect(entries(html)).toContain("Orders …");
  });

  test("links the open entry’s tabs separately, counts open orders and keeps settings last", () => {
    const html = firstPaint("/collections", { openOrdersCount: 5 });
    for (const href of ["/products", "/collections", "/inventory", "/gift-cards"]) expect(html).toContain(`href="${href}"`);
    expect(html).toContain('href="/subscriptions"');
    expect(html).toContain('href="/bundles"');
    expect(entries(html)).toEqual([
      "Home", "Orders 5", "Products",
      "Customers", "Discounts", "Content", "Markets", "Marketing", "Finance", "Analytics", "Store settings",
    ]);
  });

  test("distinguishes a pending sidebar count from an empty list", () => {
    expect(firstPaint("/orders")).toContain('aria-label="Orders, count loading"');
    const empty = firstPaint("/orders", { openOrdersCount: 0 });
    expect(entries(empty)).toContain("Orders");
    expect(empty).not.toContain("Orders, count loading");
  });

  test("caps large sidebar counts at 999+ while exposing the exact formatted total via tooltip and aria-label", () => {
    expect(formatNavCount(undefined)).toBeUndefined();
    expect(formatNavCount(0)).toBeUndefined();
    expect(formatNavCount(5)).toBe(5);
    expect(formatNavCount(999)).toBe(999);
    expect(formatNavCount(1000)).toBe("999+");
    expect(formatNavCount(253832)).toBe("999+");

    expect(entries(firstPaint("/orders", { openOrdersCount: 999 }))).toContain("Orders 999");
    const largeHtml = firstPaint("/orders", { openOrdersCount: 253832 });
    expect(entries(largeHtml)).toContain("Orders 999+");
    expect(largeHtml).toContain('title="253,832 open unfulfilled orders"');
    expect(largeHtml).not.toContain(">253832<");
  });

  test("shows Approvals only while one is waiting, and always to an agent, who has no settings", () => {
    expect(entries(firstPaint("/", { pendingApprovalsCount: 2 })).slice(-2)).toEqual(["Approvals 2", "Store settings"]);
    expect(entries(firstPaint("/"))).not.toContain("Approvals");
    expect(entries(firstPaint("/", { role: "agent" })).at(-1)).toBe("Approvals …");
    const agent = entries(firstPaint("/approvals", { role: "agent", pendingApprovalsCount: 3, openOrdersCount: 0 }));
    expect(agent).toContain("Approvals 3");
    expect(agent).not.toContain("Store settings");
    expect(agent).not.toContain("Payments");
  });

  test("gives the column to the settings list on every settings page", () => {
    for (const path of ["/settings", "/settings/billing", "/users", "/keys"]) {
      const html = firstPaint(path);
      expect(html, path).toContain('<nav aria-label="Settings" class="aui-frame__list">');
      expect(entries(html), path).toEqual([]);
    }
    expect(entries(firstPaint("/approvals"))).toContain("Orders …");
    expect(entries(firstPaint("/approvals", { role: "agent" }))).toContain("Orders …");
  });

  test("renders the amber Shadow banner only when the active Console store has isShadow=true", () => {
    // Standalone non-Console mode renders zero shadow chrome.
    expect(firstPaint("/products")).not.toContain("shadow-store-banner");

    // Non-shadow Console store renders zero shadow chrome.
    mockConsoleFrame.value = makeConsoleFrame([
      { id: "store_live", name: "Storybook Press", host: "archway", isShadow: false },
    ]);
    expect(firstPaint("/products", { consoleSession: "shop_1:key_1", consoleStoreId: "store_live", storeName: "Storybook Press" }))
      .not.toContain("shadow-store-banner");

    // Shadow Console store renders the amber Shadow status bar.
    mockConsoleFrame.value = makeConsoleFrame([
      { id: "store_shopify", name: "Storybook Press", host: "shopify" },
      { id: "store_shadow", name: "Storybook Press (Shadow)", host: "archway", isShadow: true },
    ]);
    const shadowHtml = firstPaint("/products", {
      consoleSession: "shop_1:key_1",
      consoleStoreId: "store_shadow",
      storeName: "Storybook Press (Shadow)",
    });
    expect(shadowHtml).toContain("aui-frame__notice");
    expect(shadowHtml).toContain("<strong>Test store</strong>");
    expect(shadowHtml).toContain("Live emails, shipments and events are paused.");
  });

  test("renders Tag and Document glyphs for Discounts and Content instead of chart icons", () => {
    const html = firstPaint("/");
    expect(html).toMatch(/href="\/discounts"[^>]*>.*?data-icon="tag".*?Discounts<\/span>/);
    expect(html).toMatch(/href="\/content"[^>]*>.*?data-icon="document".*?Content<\/span>/);
    const items = navForRole("owner").flatMap((g) => g.items);
    expect(items.find((i) => i.id === "discounts")?.icon).toBe("tag");
    expect(items.find((i) => i.id === "content")?.icon).toBe("document");
  });

  test("derives top-bar avatar initials cleanly from the authenticated user's name", () => {
    for (const [name, expected] of [
      ["Ada Lovelace", "AL"],
      ["Sam Staff", "SS"],
      ["Ada Byron Lovelace", "AL"],
      ["Ada", "AD"],
      ["Sam Staff (Owner)", "SS"],
      ["   ", "AC"],
    ] as const) {
      const html = firstPaint("/", { accountName: name });
      expect(html, name).toMatch(new RegExp(`class="aui-frame__person"[^>]*>${expected}<`));
    }
  });
});

describe("findActiveConsoleStore", () => {
  const shadow = { id: "shadow", name: " Goods ", host: "archway", isShadow: true } as const;
  const live = { id: "live", name: "GOODS", host: "archway", isShadow: false } as const;

  test("resolves duplicate names only by explicit ID or a unique Commerce installation", () => {
    for (const stores of [[shadow, live], [live, shadow]]) {
      const frame = makeConsoleFrame(stores);
      expect(findActiveConsoleStore(frame, "Goods")).toBeNull();
      expect(findActiveConsoleStore(frame, "Goods", "shadow")).toBe(shadow);
      expect(findActiveConsoleStore(frame, "Goods", "missing")).toBeNull();
      expect(findActiveConsoleStore(makeConsoleFrame(stores, ["live"]), "Goods")).toBe(live);
    }
    const excluded = makeConsoleFrame([shadow, { ...live, name: "Books" }], ["live"]);
    expect(findActiveConsoleStore(excluded, "Goods")).toBeNull();
    expect(findActiveConsoleStore(makeConsoleFrame([shadow], []), "Goods")).toBeNull();
  });

  test("keeps setup accessible without claiming a store status until the store is identified", () => {
    const props = {
      storeName: "Goods",
      consoleSession: "shop_1:key_1",
      children: createElement(HomeSetupCollapsedPill, { inspectHref: "/?setup=1" }),
    };
    for (const state of ["loading", "unavailable", makeConsoleFrame([{ id: "legacy", host: "archway", name: "Goods" }]), makeConsoleFrame([shadow, live])] as const) {
      mockConsoleFrame.value = state;
      const html = firstPaint("/", props);
      expect(html).toContain("Inspect setup");
      expect(html).not.toMatch(/Store active|Test store|Shadow store|events are paused/);
      expect(html.includes("Store status unknown")).toBe(state !== "loading");
    }
    expect(firstPaint("/", { ...props, consoleStoreId: "shadow" })).toContain("Test store");
    expect(firstPaint("/", { ...props, consoleStoreId: "live" })).toContain("Store active");
    mockConsoleFrame.value = "none";
    expect(firstPaint("/", { ...props, consoleSession: null })).toContain("Store active");
  });

  test("matches by consoleStoreId first, then Archway store name, then single Archway store fallback", () => {
    expect(findActiveConsoleStore("none", "Storybook Press")).toBeNull();
    expect(findActiveConsoleStore("loading", "Storybook Press")).toBeNull();
    expect(findActiveConsoleStore("unavailable", "Storybook Press")).toBeNull();

    const mixedFrame = makeConsoleFrame([
      { id: "s_shopify", name: "Storybook Press", host: "shopify" },
      { id: "s_shadow", name: "Storybook Press (Shadow)", host: "archway", isShadow: true },
    ]);
    expect(findActiveConsoleStore(mixedFrame, "Storybook Press", "s_shadow")?.isShadow).toBe(true);
    // Without consoleStoreId, ignores the Shopify store and resolves the single Archway store.
    expect(findActiveConsoleStore(mixedFrame, "Storybook Press")?.id).toBe("s_shadow");

    const twoArchwayFrame = makeConsoleFrame([
      { id: "s_live", name: "Storybook Press", host: "archway", isShadow: false },
      { id: "s_shadow", name: "Storybook Press (Shadow)", host: "archway", isShadow: true },
    ]);
    expect(findActiveConsoleStore(twoArchwayFrame, "Storybook Press (Shadow)")?.id).toBe("s_shadow");
    expect(findActiveConsoleStore(twoArchwayFrame, "Storybook Press")?.id).toBe("s_live");
    // Ambiguous name across two Archway stores fails safe (null).
    expect(findActiveConsoleStore(twoArchwayFrame, "Other Name")).toBeNull();
  });
});

test("the title bar names an address until its page has loaded", () => {
  const nav = navForRole("owner");
  expect(titleBarForPath("/", nav)).toEqual({ title: "Home" });
  expect(titleBarForPath("/content/blog-posts", nav)).toEqual({ title: "Blog posts" });
  expect(titleBarForPath("/settings/billing", nav)).toEqual({ title: "Billing" });
  expect(titleBarForPath("/settings/packing-slips", nav)).toEqual({ title: "Packing slips" });
  expect(titleBarForPath("/finance/disputes/gid%3A%2F%2Fshopify%2FDispute%2F1", nav).title).toBe("Details");
  expect(titleBarForPath("/orders/0197c0de-1234-7abc-8def-0123456789ab", nav)).toEqual({ title: "Details", back: { label: "Orders", href: "/orders" } });
  expect(titleBarForPath("/settings/notifications/webhooks", nav)).toEqual({ title: "Webhooks", back: { label: "Notifications", href: "/settings/notifications" } });
});
