import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AppFunctionSettings } from "../../src/app/(admin)/settings/apps/app-function-settings.tsx";
import {
  accessChange,
  appHref,
  appState,
  appUrlId,
  compactScopes,
  describeScope,
  developerOf,
  effectiveScopes,
  filterGroups,
  formatAppSourceBadge,
  formatOwnedResources,
  formatRelativeDate,
  groupScopes,
  parseTab,
  parseUrlLines,
  plainError,
  splitHandle,
  supportLabel,
  toggleScope,
} from "../../src/lib/apps.ts";
import type { AppView, ScopeView } from "../../src/lib/engine-types.ts";
import { breadcrumbsForPath } from "../../src/lib/nav.ts";
import { ALLOWED_PREFIXES, proxyPathProblem } from "../../src/lib/proxy-prefixes.ts";

const scope = (handle: string, over: Partial<ScopeView> = {}): ScopeView => ({
  handle,
  kind: "admin",
  support: "api",
  implies: [],
  note: "",
  ...over,
});

const SCOPES: ScopeView[] = [
  scope("read_products", { note: "Products, variants and collections." }),
  scope("write_products", { implies: ["read_products"], note: "Products, variants and collections." }),
  scope("read_orders"),
  scope("write_orders", { implies: ["read_orders"] }),
  scope("read_pixels", { support: "recorded", note: "Web and server pixels." }),
  scope("read_content", { support: "webhooks" }),
  scope("write_content", { support: "webhooks", implies: ["read_content"] }),
  scope("read_online_store_pages", { support: "webhooks", implies: ["read_content"] }),
  scope("write_online_store_pages", { support: "webhooks", implies: ["write_content", "read_online_store_pages"] }),
  scope("read_all_orders", { note: "Orders older than 60 days." }),
  scope("write_app_proxy", { support: "recorded" }),
  scope("read_price_rules", { removed: "Removed in 2026-10." }),
  scope("unauthenticated_read_checkouts", { kind: "storefront", support: "recorded" }),
  scope("customer_read_orders", { kind: "customer", support: "recorded" }),
];

describe("splitHandle and labels", () => {
  it("splits admin, storefront and customer handles", () => {
    expect(splitHandle("write_products")).toEqual({ access: "write", resource: "products" });
    expect(splitHandle("unauthenticated_read_checkouts")).toEqual({ access: "read", resource: "checkouts" });
    expect(splitHandle("customer_read_orders")).toEqual({ access: "read", resource: "orders" });
    expect(splitHandle("surprise")).toEqual({ access: null, resource: "surprise" });
  });

  it("describes a scope in words", () => {
    expect(describeScope("read_products")).toBe("View products");
    expect(describeScope("write_analytics_annotations")).toBe("View and edit analytics annotations");
  });

  it("marks only the scopes the Admin API does not check", () => {
    expect(supportLabel("api")).toBeNull();
    expect(supportLabel("recorded")?.label).toBe("Recorded only");
    expect(supportLabel("webhooks")?.label).toBe("Webhooks only");
  });
});

describe("groupScopes", () => {
  const groups = groupScopes(SCOPES);

  it("groups by API, in the order Admin, Storefront, Customer Account", () => {
    expect(groups.map((g) => g.title)).toEqual(["Admin API", "Storefront API", "Customer Account API"]);
  });

  it("makes one row per resource with its read and its write scope", () => {
    const admin = groups[0]!;
    const products = admin.rows.find((r) => r.resource === "products")!;
    expect(products.label).toBe("Products");
    expect(products.read?.handle).toBe("read_products");
    expect(products.write?.handle).toBe("write_products");
    const proxy = admin.rows.find((r) => r.resource === "app_proxy")!;
    expect(proxy.read).toBeNull();
    expect(proxy.write?.handle).toBe("write_app_proxy");
  });

  it("leaves out a scope Shopify removed", () => {
    expect(groups[0]!.rows.some((r) => r.resource === "price_rules")).toBe(false);
  });

  it("lists access the Admin API checks first, then webhook access, then recorded access, each by name", () => {
    const rows = groups[0]!.rows;
    expect(rows.map((r) => r.support)).toEqual([...rows.map((r) => r.support)].sort((a, b) => ["api", "webhooks", "recorded"].indexOf(a) - ["api", "webhooks", "recorded"].indexOf(b)));
    expect(rows.filter((r) => r.support === "api").map((r) => r.resource)).toEqual(["all_orders", "orders", "products"]);
  });

  it("filters rows by every word of the query and drops empty groups", () => {
    expect(filterGroups(groups, "").length).toBe(3);
    expect(filterGroups(groups, "pixel")[0]!.rows.map((r) => r.resource)).toEqual(["pixels"]);
    expect(filterGroups(groups, "products variants")[0]!.rows.map((r) => r.resource)).toEqual(["products"]);
    expect(filterGroups(groups, "checkouts").map((g) => g.family)).toEqual(["storefront"]);
    expect(filterGroups(groups, "no such thing")).toEqual([]);
  });
});

describe("picking scopes", () => {
  it("expands what a scope implies, through aliases", () => {
    const open = effectiveScopes(["write_online_store_pages"], SCOPES);
    expect([...open].sort()).toEqual(["read_content", "read_online_store_pages", "write_content", "write_online_store_pages"]);
  });

  it("keeps the shortest list that opens the same access", () => {
    expect(compactScopes(["read_products", "write_products", "read_orders"], SCOPES)).toEqual(["write_products", "read_orders"]);
    expect(compactScopes(["write_online_store_pages", "read_content", "write_content"], SCOPES)).toEqual(["write_online_store_pages"]);
    expect(compactScopes(["read_orders", "read_orders"], SCOPES)).toEqual(["read_orders"]);
  });

  it("turning write on replaces its read; turning write off keeps the read", () => {
    const withRead = toggleScope([], "read_products", true, SCOPES);
    expect(withRead).toEqual(["read_products"]);
    const withWrite = toggleScope(withRead, "write_products", true, SCOPES);
    expect(withWrite).toEqual(["write_products"]);
    expect(toggleScope(withWrite, "write_products", false, SCOPES)).toEqual(["read_products"]);
  });

  it("turning a scope off also closes the scopes that need it", () => {
    expect(toggleScope(["write_products", "read_orders"], "read_products", false, SCOPES)).toEqual(["read_orders"]);
    expect(toggleScope(["read_orders"], "read_orders", false, SCOPES)).toEqual([]);
  });
});

const app = (over: Partial<AppView> = {}): AppView => ({
  id: "00000000-0000-7000-8000-000000000001",
  appId: "gid://shopify/App/1000000000000007",
  kind: "custom",
  title: "Stock sync",
  handle: "stock-sync",
  clientId: "abc",
  appUrl: null,
  developerName: null,
  redirectUrls: [],
  requestedScopes: ["read_products"],
  version: 1,
  createdAt: "2026-12-06T14:24:00.000Z",
  updatedAt: "2026-12-06T14:24:00.000Z",
  installation: null,
  ...over,
});

const installed = (granted: string[]): AppView["installation"] => ({
  id: "i",
  installationId: "gid://shopify/AppInstallation/1",
  grantedScopes: granted,
  installedBy: "Olive Owner",
  installedAt: "2026-12-06T14:24:00.000Z",
  tokens: [],
});

describe("installed app function settings", () => {
  const delivery = {
    id: "fn1", title: "Delivery rules", apiType: "delivery_customization", description: "Offer pickup on weekdays.",
    createUrl: "https://app.example.com/new",
    owners: [
      { id: "a", title: "Local pickup", detailsUrl: "https://app.example.com/edit/a" },
      { id: "b", title: "Office pickup", detailsUrl: "https://app.example.com/edit/b" },
    ],
  };
  const render = (over: Partial<AppView>, owner = true) => renderToStaticMarkup(createElement(AppFunctionSettings, {
    app: app({ installation: installed(["write_delivery_customizations"]), appUrl: "https://app.example.com/home", functionSettings: [delivery], ...over }),
    owner,
  }));

  it("opens each setting on the installed app and keeps existing rules editable when creation is off", () => {
    const html = render({ functionSettings: [
      { ...delivery, createUrl: null },
      { ...delivery, id: "fn2", title: "Other rules", description: null, owners: [], createUrl: "https://app.example.com/other/new" },
    ] });
    expect(html).toContain(delivery.description);
    expect(html).not.toContain(delivery.createUrl);
    for (const entry of delivery.owners) {
      expect(html).toContain(`href="${entry.detailsUrl}"`);
      expect(html).toContain(`Edit ${entry.title}`);
    }
    expect(html).toContain('href="https://app.example.com/other/new"');
    expect(html).toContain("for Other rules (opens in a new tab)");
    expect(html.match(/target="_blank" rel="noopener noreferrer"/g)).toHaveLength(3);
  });

  it("hides unavailable settings, empty actions and staff links", () => {
    expect(render({}, false)).toBe("");
    expect(render({ installation: null })).toBe("");
    expect(render({ appUrl: null })).toBe("");
    expect(render({ functionSettings: [] })).toBe("");
    expect(render({ functionSettings: [{ ...delivery, createUrl: null, owners: [] }] })).toBe("");
  });

  it("rejects unsafe and unrelated destinations while supporting loopback apps", () => {
    for (const href of ["https://other.example.com/", "javascript:alert(1)", "https://me@app.example.com/", "blob:https://app.example.com/id", "https:app.example.com/new"]) {
      expect(render({ functionSettings: [{ ...delivery, createUrl: href, owners: [{ id: "a", title: "Rule", detailsUrl: href }] }] })).toBe("");
    }
    const local = "http://localhost:3010/";
    expect(render({ appUrl: local, functionSettings: [{ ...delivery, createUrl: local }] })).toContain(`href="${local}"`);
    const remote = "http://app.example.com/";
    expect(render({ appUrl: remote, functionSettings: [{ ...delivery, createUrl: remote }] })).toBe("");
  });
});

describe("an app's access state", () => {
  it("is not installed without an installation", () => {
    expect(appState(app(), SCOPES)).toBe("not_installed");
    expect(accessChange(app(), SCOPES)).toEqual({ added: [], removed: [] });
  });

  it("is installed when the grant is what the app asks for", () => {
    const a = app({ requestedScopes: ["write_products"], installation: installed(["write_products"]) });
    expect(appState(a, SCOPES)).toBe("installed");
  });

  it("notices new access the app asks for, comparing effective access", () => {
    const a = app({ requestedScopes: ["write_products", "read_orders"], installation: installed(["read_products"]) });
    expect(appState(a, SCOPES)).toBe("access_changed");
    expect(accessChange(a, SCOPES)).toEqual({ added: ["write_products", "read_orders"], removed: [] });
  });

  it("notices access that is granted and no longer asked for", () => {
    const a = app({ requestedScopes: ["read_products"], installation: installed(["write_products"]) });
    expect(accessChange(a, SCOPES)).toEqual({ added: [], removed: ["write_products"] });
  });

  it("treats a read scope the grant already holds through a write scope as no change", () => {
    const a = app({ requestedScopes: ["read_products"], installation: installed(["write_products", "read_products"]) });
    expect(accessChange(a, SCOPES).added).toEqual([]);
  });
});

describe("app addresses and words", () => {
  it("takes the number from the Shopify id and never shows the database id", () => {
    expect(appUrlId("gid://shopify/App/1000000000000007")).toBe("1000000000000007");
    expect(appHref(app())).toBe("/settings/apps/1000000000000007");
    expect(appHref(app(), "credentials")).toBe("/settings/apps/1000000000000007?tab=credentials");
    expect(appHref(app(), "overview")).toBe("/settings/apps/1000000000000007");
  });

  it("reads a tab from the address and falls back to the overview", () => {
    expect(parseTab("configuration")).toBe("configuration");
    expect(parseTab("credentials")).toBe("credentials");
    expect(parseTab("nonsense")).toBe("overview");
    expect(parseTab(undefined)).toBe("overview");
  });

  it("names the developer, or says so when there is none", () => {
    expect(developerOf(app({ developerName: " Acme " }))).toBe("Acme");
    expect(developerOf(app())).toBe("Built for this store");
    expect(developerOf(app({ kind: "oauth" }))).toBe("Unknown developer");
  });

  it("reads redirect URLs one per line", () => {
    expect(parseUrlLines("https://a.example/cb\n\n https://b.example/cb ,https://a.example/cb")).toEqual(["https://a.example/cb", "https://b.example/cb"]);
    expect(parseUrlLines("")).toEqual([]);
  });

  it("labels the app breadcrumb without the id", () => {
    const crumbs = breadcrumbsForPath("/settings/apps/1000000000000007");
    expect(crumbs.map((c) => c.label)).toEqual(["Home", "Settings", "Apps", "App details"]);
    expect(breadcrumbsForPath("/settings/apps/develop").map((c) => c.label)).toEqual(["Home", "Settings", "Apps", "Develop apps"]);
  });
});

describe("plainError", () => {
  it("never passes a setting name through", () => {
    expect(plainError(409, "Apps need ARCHWAY_WEBHOOK_KEY on this server")).toBe("Apps are not set up for this store yet. Ask your Archway contact to turn them on.");
    expect(plainError(409, "Apps are not configured on this server")).toMatch(/not set up/);
  });
  it("keeps the engine's plain sentence for a refusal and says something for the rest", () => {
    expect(plainError(403, "Only an owner can make or change an app")).toBe("Only an owner can make or change an app");
    expect(plainError(403, null)).toBe("Only an owner can do this.");
    expect(plainError(503, "Commerce engine is unreachable.")).toMatch(/our side/);
    expect(plainError(401, null)).toMatch(/Sign in/);
    expect(plainError(400, null)).toBe("That did not work. Try again.");
  });
});

describe("formatRelativeDate", () => {
  const now = new Date("2026-12-06T20:00:00.000Z");
  it("says Today with the time, Yesterday, then the date", () => {
    expect(formatRelativeDate("2026-12-06T14:24:00.000Z", now)).toBe("Today at 2:24 pm");
    expect(formatRelativeDate("2026-12-05T23:59:00.000Z", now)).toBe("Yesterday");
    expect(formatRelativeDate("2026-12-03T09:00:00.000Z", now)).toBe("Dec 3");
    expect(formatRelativeDate("2025-12-03T09:00:00.000Z", now)).toBe("Dec 3, 2025");
  });
  it("uses the shop's time zone for the day boundary", () => {
    expect(formatRelativeDate("2026-12-06T03:30:00.000Z", now, "America/Los_Angeles")).toBe("Yesterday");
    expect(formatRelativeDate("2026-12-06T03:30:00.000Z", now, "UTC")).toBe("Today at 3:30 am");
  });
  it("shows a dash for no date or a bad one", () => {
    expect(formatRelativeDate(null, now)).toBe("—");
    expect(formatRelativeDate("not a date", now)).toBe("—");
  });
});

describe("the admin proxy allow-list", () => {
  it("lets the apps and scopes routes through", () => {
    expect(ALLOWED_PREFIXES.has("apps")).toBe(true);
    expect(ALLOWED_PREFIXES.has("scopes")).toBe(true);
    expect(proxyPathProblem(["apps"])).toBeNull();
    expect(proxyPathProblem(["apps", "abc", "install"])).toBeNull();
    expect(proxyPathProblem(["apps", "inspect-source"])).toBeNull();
    expect(proxyPathProblem(["apps", "install-source"])).toBeNull();
    expect(proxyPathProblem(["apps", "abc", "upgrade-source"])).toBeNull();
    expect(proxyPathProblem(["scopes"])).toBeNull();
  });
  it("still refuses what is not listed, and paths that climb", () => {
    // Allow the keys route and reject unused engine prefixes.
    expect(proxyPathProblem(["keys"])).toBeNull();
    expect(proxyPathProblem(["internal"])).toEqual({ status: 403, error: 'Path prefix "internal" is not allowed.' });
    expect(proxyPathProblem(["oauth"])?.status).toBe(403);
    expect(proxyPathProblem(["apps", ".."])?.status).toBe(400);
    expect(proxyPathProblem(["apps", "a/b"])?.status).toBe(400);
    expect(proxyPathProblem([])?.status).toBe(400);
    expect(proxyPathProblem(undefined)?.status).toBe(400);
  });
});

describe("GitHub source app helpers", () => {
  it("formats GitHub repo badge, manifest URL badge, and owned extensions summary", () => {
    expect(formatAppSourceBadge(null)).toBeNull();
    expect(
      formatAppSourceBadge({
        kind: "github",
        spec: "github:northwind/vip@v1.0.0",
        repo: "northwind/vip",
        ref: "v1.0.0",
        pinnedSha: "abcdef1234567890abcdef1234567890abcdef12",
        manifestSha256: "0".repeat(64),
        version: "1.0.0",
        syncedAt: "2026-12-24T00:00:00.000Z",
      }),
    ).toBe("northwind/vip @ abcdef1");
    expect(
      formatAppSourceBadge({
        kind: "url",
        spec: "https://app.example.com/archway-app.json",
        repo: null,
        ref: null,
        pinnedSha: null,
        manifestSha256: "0".repeat(64),
        version: "2.1.0",
        syncedAt: null,
      }),
    ).toBe("v2.1.0");
    expect(formatOwnedResources({ functions: 0, pixels: 0, checkoutBlocks: 0, metafieldDefinitions: 0 })).toBeNull();
    expect(formatOwnedResources({ functions: 1, pixels: 2, checkoutBlocks: 1, metafieldDefinitions: 3 })).toBe(
      "1 function · 1 checkout block · 2 pixels · 3 metafields",
    );
    expect(breadcrumbsForPath("/settings/apps/install").at(-1)?.label).toBe("Install from GitHub");
  });
});

it("offers common permissions only when available and locks the implied view permission", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { ScopePicker } = await import("../../src/app/(admin)/settings/apps/scope-picker.tsx");
  const out = renderToStaticMarkup(createElement(ScopePicker, {
    compact: true, scopes: SCOPES.filter(s => s.handle.endsWith("_orders") && s.kind === "admin"),
    value: ["write_orders"], onChange: () => {},
  }));
  expect(out).toMatch(/<button(?=[^>]*disabled)(?=[^>]*aria-checked="true")[^>]*aria-label="View orders"/);
  expect(out).toContain("Edit orders");
  expect(out).not.toContain("View customers");
});
