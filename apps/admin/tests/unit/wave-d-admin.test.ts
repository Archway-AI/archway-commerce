import { createElement } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AppSourcePanel,
  buildSourceUpgradeBody,
  candidateAppSource,
} from "../../src/app/(admin)/settings/apps/app-source-panel.tsx";
import { StorefrontTokenCard } from "../../src/app/(admin)/settings/archway/[page]/storefront-token-card.tsx";
import { ChannelsManager } from "../../src/app/(admin)/settings/sales-channels/channels-manager.tsx";
import {
  buildCreateCustomerClientPayload,
  buildUpdateCustomerClientPayload,
  parseCustomerRedirectUris,
} from "../../src/app/(admin)/settings/customer-accounts/customer-clients-model.ts";
import { CustomerAccountsForm } from "../../src/app/(admin)/settings/customer-accounts/customer-accounts-form.tsx";
import { inventoryListQuery, unavailableCount } from "../../src/app/(admin)/inventory/inventory-model.ts";
import { FilterEditsProvider, FilterList, buildCustomFilter } from "../../src/app/(admin)/settings/settings-actions.tsx";
import { canDeleteStandaloneFunction, type ShopFunctionView } from "../../src/app/(admin)/settings/apps/functions/functions-model.ts";
import { FunctionsManager } from "../../src/app/(admin)/settings/apps/functions/functions-manager.tsx";
import { proxyPathProblem } from "../../src/lib/proxy-prefixes.ts";
import {
  MIN_PRODUCTION_SESSION_SECRET_LENGTH,
  sealSession,
  unsealSession,
  type Principal,
} from "../../src/lib/session.ts";
import { GET as getMedia } from "../../src/app/api/media/[orgId]/[filename]/route.ts";
import { POST as postContentPreview } from "../../src/app/api/content-preview/route.ts";
import { TooltipProvider } from "../../src/components/ui/tooltip.tsx";

const { engineRead, sessionMock, routeSessionMock } = vi.hoisted(() => ({
  engineRead: vi.fn(),
  sessionMock: vi.fn(),
  routeSessionMock: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/inventory",
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  notFound: () => {
    throw new Error("notFound");
  },
}));
vi.mock("../../src/lib/engine.ts", () => ({
  engineBaseUrl: () => "http://engine.example.test",
  engineOrgFetch: engineRead,
}));
vi.mock("../../src/lib/principal.ts", () => ({
  requireServerSession: sessionMock,
  routeSession: routeSessionMock,
}));
vi.mock("../../src/lib/views.ts", () => ({
  savedViewsFor: async () => [],
}));

const ArchwaySettingsPage = (await import("../../src/app/(admin)/settings/archway/[page]/page.tsx")).default;
const InventoryPage = (await import("../../src/app/(admin)/inventory/page.tsx")).default;

const OWNER_PRINCIPAL: Principal = {
  id: "owner-1",
  name: "Olive Owner",
  kind: "person",
  role: "owner",
  orgId: "00000000-0000-4000-8000-000000000001",
  orgName: "Fieldwork Goods",
  currency: "USD",
  timezone: "UTC",
};

beforeEach(() => {
  engineRead.mockReset();
  sessionMock.mockResolvedValue({ key: "k", sid: "sid-1", principal: OWNER_PRINCIPAL });
  routeSessionMock.mockResolvedValue({ key: "k", sid: "sid-1", principal: OWNER_PRINCIPAL });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Task 1: GitHub monorepo app upgrades preserve subpaths", () => {
  it("preserves monorepo subpaths, plain GitHub specs, repo fallbacks, and manifest URLs", () => {
    expect(
      candidateAppSource(
        {
          kind: "github",
          spec: "github:Archway-AI/archway-growth-kit/examples/app-starters/function@main",
          repo: "Archway-AI/archway-growth-kit",
          ref: "main",
        },
        "v1.4.0",
      ),
    ).toBe("github:Archway-AI/archway-growth-kit/examples/app-starters/function@v1.4.0");

    expect(
      candidateAppSource(
        {
          kind: "github",
          spec: "github:Archway-AI/archway-growth-kit/examples/app-starters/function@main",
          repo: "Archway-AI/archway-growth-kit",
          ref: "main",
        },
        "   ",
      ),
    ).toBe("github:Archway-AI/archway-growth-kit/examples/app-starters/function@HEAD");

    expect(
      candidateAppSource(
        {
          kind: "github",
          spec: "github:northwind/vip-discount@main",
          repo: "northwind/vip-discount",
          ref: "main",
        },
        "release/v2",
      ),
    ).toBe("github:northwind/vip-discount@release/v2");

    expect(
      candidateAppSource(
        {
          kind: "github",
          spec: null,
          repo: "northwind/vip-discount",
          ref: "main",
        },
        "v2.0.0",
      ),
    ).toBe("github:northwind/vip-discount@v2.0.0");

    expect(
      candidateAppSource(
        {
          kind: "url",
          spec: "https://apps.example.com/archway-app.json",
          repo: null,
          ref: null,
        },
        "v9.9.9",
      ),
    ).toBe("https://apps.example.com/archway-app.json");
  });

  it("builds upgrade body with pinned digests and without unused ref field", () => {
    const manifestSha256 = "a".repeat(64);
    expect(
      buildSourceUpgradeBody(
        "github:Archway-AI/archway-growth-kit/examples/app-starters/function@v1.4.0",
        { pinnedSha: "b".repeat(40), manifestSha256, diffHash: "c".repeat(64) },
      ),
    ).toEqual({
      source: "github:Archway-AI/archway-growth-kit/examples/app-starters/function@v1.4.0",
      expectedSha: "b".repeat(40),
      expectedManifestSha256: manifestSha256,
      acknowledgeDiffHash: "c".repeat(64),
    });
  });

  it("renders the full monorepo source spec in AppSourcePanel", () => {
    const out = html(
      createElement(AppSourcePanel, {
        owner: true,
        app: {
          id: "app-1",
          appId: "gid://shopify/App/1",
          kind: "custom",
          title: "Starter Function",
          handle: "starter-fn",
          clientId: "cid-1",
          appUrl: null,
          developerName: "Northwind",
          redirectUrls: [],
          requestedScopes: [],
          version: 1,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          installation: null,
          source: {
            kind: "github",
            spec: "github:Archway-AI/archway-growth-kit/examples/app-starters/function@main",
            repo: "Archway-AI/archway-growth-kit",
            ref: "main",
            pinnedSha: "1".repeat(40),
            manifestSha256: "2".repeat(64),
            version: "1.0.0",
            syncedAt: "2026-01-01T00:00:00Z",
          },
        },
      }),
    );
    expect(out).toContain("github:Archway-AI/archway-growth-kit/examples/app-starters/function@main");
    expect(out).not.toContain("<h1");
  });
});

describe("Task 2: Storefront Access Token UI, proxy gate, and Sales channels link", () => {
  it("opens only POST /storefront-token/rotate in the admin proxy to owners", () => {
    expect(proxyPathProblem(["storefront-token", "rotate"], "POST", "owner")).toBeNull();
    expect(proxyPathProblem(["storefront-token"], "GET", "owner")?.status).toBe(403);
    expect(proxyPathProblem(["storefront-token"], "GET", "staff")?.status).toBe(403);
    expect(proxyPathProblem(["storefront-token", "rotate"], "POST", "staff")?.status).toBe(403);
    expect(proxyPathProblem(["storefront-token", "rotate"], "POST", "agent")?.status).toBe(403);
    expect(proxyPathProblem(["storefront-token"], "DELETE", "owner")?.status).toBe(403);
  });

  it("renders StorefrontTokenCard states for owners and non-owners without drawing h1", () => {
    const configured = html(
      createElement(StorefrontTokenCard, {
        isOwner: true,
        initial: {
          configured: true,
          endpointUrl: "https://shop.example.com/api/2026-10/graphql.json",
          apiVersion: "2026-10",
        },
      }),
    );
    expect(configured).toContain("https://shop.example.com/api/2026-10/graphql.json");
    expect(configured).toContain("Configured");
    expect(configured).toContain("Rotate token");
    expect(configured).toContain('data-archway-action="cm.shop.rotate_storefront_token"');
    expect(configured).not.toContain("<h1");

    const unconfigured = html(
      createElement(StorefrontTokenCard, {
        isOwner: true,
        initial: {
          configured: false,
          endpointUrl: null,
          apiVersion: "2026-10",
        },
      }),
    );
    expect(unconfigured).toContain("Not configured");
    expect(unconfigured).toContain("Generate token");
    expect(unconfigured).toContain("/settings/archway/hosting");

    const staff = html(
      createElement(StorefrontTokenCard, {
        isOwner: false,
        initial: null,
        fallbackEndpointUrl: "https://shop.example.com/api/2026-10/graphql.json",
      }),
    );
    expect(staff).toContain("storefront-token-owner-note");
    expect(staff).not.toContain("Rotate token");
    expect(staff).not.toContain("Generate token");
  });

  it("fetches GET /storefront-token on /settings/archway/api-access for owners only", async () => {
    const pageView = {
      id: "api-access",
      group: "platform",
      title: "API and MCP access",
      hint: "API keys, MCP servers and signing keys",
      href: "/settings/archway/api-access",
      settings: {},
      secrets: {},
      destinations: {},
      destinationFields: {},
      sections: [],
      status: {
        endpoints: {
          adminApi: "https://shop.example.com/admin/v1",
          adminGraphql: "https://shop.example.com/admin/api/2026-10/graphql.json",
          customerAccountMcp: "https://shop.example.com/customer/api/mcp",
          ucpMcp: "https://shop.example.com/api/ucp/mcp",
        },
      },
    };
    engineRead.mockImplementation(async (_session: unknown, path: string) => {
      if (path === "/settings-pages/api-access") return { ok: true, data: pageView };
      if (path === "/storefront-token") {
        return {
          ok: true,
          data: {
            configured: true,
            endpointUrl: "https://shop.example.com/api/2026-10/graphql.json",
            apiVersion: "2026-10",
          },
        };
      }
      return { ok: false, status: 404, error: "not found" };
    });

    const ownerOut = html(await ArchwaySettingsPage({ params: Promise.resolve({ page: "api-access" }) }));
    expect(ownerOut).toContain("Storefront API access token");
    expect(ownerOut).toContain("https://shop.example.com/api/2026-10/graphql.json");
    expect(ownerOut).toContain("Rotate token");

    engineRead.mockClear();
    sessionMock.mockResolvedValue({
      key: "staff-k",
      sid: "sid-2",
      principal: { ...OWNER_PRINCIPAL, id: "staff-1", role: "staff", name: "Sam Staff" },
    });
    const staffOut = html(await ArchwaySettingsPage({ params: Promise.resolve({ page: "api-access" }) }));
    expect(engineRead).not.toHaveBeenCalledWith(expect.anything(), "/storefront-token");
    expect(staffOut).toContain("storefront-token-owner-note");
  });

  it("links to /settings/archway/api-access from Sales channels wherever X-Shopify-Storefront-Access-Token is shown", () => {
    const out = html(
      createElement(ChannelsManager, {
        initialChannels: [],
        storefrontDomain: "shop.example.com",
        canEdit: true,
      }),
    );
    expect(out).toContain("X-Shopify-Storefront-Access-Token");
    expect(out).toContain('href="/settings/archway/api-access"');
  });
});

describe("Task 4: ADMIN_SESSION_SECRET minimum length in production", () => {
  it("fails closed in production when ADMIN_SESSION_SECRET is missing, whitespace, or shorter than 32 chars", () => {
    const weakToken = sealSession({ key: "cmk_test", principal: OWNER_PRINCIPAL }, 1_000_000, "x".repeat(31));

    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ADMIN_SESSION_SECRET", "");
    expect(() => sealSession({ key: "cmk_test", principal: OWNER_PRINCIPAL })).toThrow(/must be set in production/);

    vi.stubEnv("ADMIN_SESSION_SECRET", "   ");
    expect(() => sealSession({ key: "cmk_test", principal: OWNER_PRINCIPAL })).toThrow(/must be set in production/);

    vi.stubEnv("ADMIN_SESSION_SECRET", "x");
    expect(() => sealSession({ key: "cmk_test", principal: OWNER_PRINCIPAL })).toThrow(/at least 32 characters/);

    vi.stubEnv("ADMIN_SESSION_SECRET", "x".repeat(MIN_PRODUCTION_SESSION_SECRET_LENGTH - 1));
    expect(() => sealSession({ key: "cmk_test", principal: OWNER_PRINCIPAL })).toThrow(/at least 32 characters/);
    expect(unsealSession(weakToken, 1_001_000)).toBeNull();

    const validSecret = "s".repeat(MIN_PRODUCTION_SESSION_SECRET_LENGTH);
    vi.stubEnv("ADMIN_SESSION_SECRET", validSecret);
    const sealed = sealSession({ key: "cmk_test", principal: OWNER_PRINCIPAL }, 1_000_000);
    expect(unsealSession(sealed, 1_001_000)?.principal.id).toBe(OWNER_PRINCIPAL.id);
  });
});

describe("Task 5: Media and content-preview proxy timeouts and redirect controls", () => {
  const ORG = "00000000-0000-4000-8000-0000000000a1";
  const FILE = "00000000-0000-4000-8000-0000000000b2.png";

  it("media proxy passes redirect: 'error' and AbortSignal timeout and returns 503 on failure", async () => {
    const upstream = vi.fn<typeof fetch>(async () => new Response("png", { status: 200, headers: { "content-type": "image/png" } }));
    vi.stubGlobal("fetch", upstream);
    const ok = await getMedia(new Request(`https://admin.example.test/api/media/${ORG}/${FILE}`), {
      params: Promise.resolve({ orgId: ORG, filename: FILE }),
    });
    expect(ok.status).toBe(200);
    expect(upstream.mock.calls[0]![1]?.redirect).toBe("error");
    expect(upstream.mock.calls[0]![1]?.signal).toBeInstanceOf(AbortSignal);

    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => { throw new DOMException("Timed out", "TimeoutError"); }));
    const failed = await getMedia(new Request(`https://admin.example.test/api/media/${ORG}/${FILE}`), {
      params: Promise.resolve({ orgId: ORG, filename: FILE }),
    });
    expect(failed.status).toBe(503);
  });

  it("content-preview route passes redirect: 'error' and AbortSignal timeout and returns 503 on failure", async () => {
    engineRead.mockResolvedValue({ ok: true, pendingApproval: false, data: { token: "preview-tok" } });
    const upstream = vi.fn<typeof fetch>(async () => Response.json({ title: "Hello" }));
    vi.stubGlobal("fetch", upstream);
    const req = () =>
      new Request("https://admin.example.test/api/content-preview", {
        method: "POST",
        headers: { origin: "https://admin.example.test", "content-type": "application/json" },
        body: JSON.stringify({ kind: "page", id: "page-1" }),
      });

    const ok = await postContentPreview(req());
    expect(ok.status).toBe(200);
    expect(upstream.mock.calls[0]![1]?.redirect).toBe("error");
    expect(upstream.mock.calls[0]![1]?.signal).toBeInstanceOf(AbortSignal);

    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => { throw new TypeError("redirect error"); }));
    const failed = await postContentPreview(req());
    expect(failed.status).toBe(503);
  });
});

describe("Task 6: Customer Account OAuth clients CRUD and clientId display", () => {
  it("validates redirect URIs and builds exact POST/PATCH payloads", () => {
    expect(parseCustomerRedirectUris("   ").ok).toBe(false);
    expect(parseCustomerRedirectUris("http://shop.example.com/cb").ok).toBe(false);
    expect(parseCustomerRedirectUris("https://shop.example.com/cb#frag").ok).toBe(false);
    expect(parseCustomerRedirectUris("https://user:pass@shop.example.com/cb").ok).toBe(false);
    expect(parseCustomerRedirectUris("http://localhost:3000/cb\nhttps://shop.example.com/cb")).toEqual({
      ok: true,
      redirectUris: ["http://localhost:3000/cb", "https://shop.example.com/cb"],
    });

    expect(
      buildCreateCustomerClientPayload({
        kind: "confidential",
        redirectUrisText: "https://shop.example.com/account/callback",
        clientId: "shp_storefront_01",
        optionalScopes: ["customer-account-mcp-api:full"],
      }),
    ).toEqual({
      ok: true,
      body: {
        public: false,
        redirectUris: ["https://shop.example.com/account/callback"],
        clientId: "shp_storefront_01",
        scopes: ["openid", "email", "customer-account-api:full", "customer-account-mcp-api:full"],
      },
    });

    expect(
      buildCreateCustomerClientPayload({
        kind: "public",
        redirectUrisText: "https://shop.example.com/cb",
        clientId: "bad",
      }).ok,
    ).toBe(false);

    expect(buildUpdateCustomerClientPayload("https://next.example.com/cb")).toEqual({
      ok: true,
      body: { redirectUris: ["https://next.example.com/cb"] },
    });
  });

  it("renders clientId, copy button, Add storefront client, Edit redirects, and zero radio inputs", () => {
    const out = html(
      createElement(CustomerAccountsForm, {
        settings: {
          customerAccounts: "OPTIONAL",
          customerAccountsVersion: "NEW_CUSTOMER_ACCOUNTS",
          signInMethods: ["email_code"],
          loginRequiredAtCheckout: false,
          version: 3,
        },
        clients: [
          {
            clientId: "shp_0123456789abcdef",
            redirectUris: ["https://shop.example.com/callback"],
            scopes: ["openid", "email", "customer-account-api:full"],
            public: true,
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    );
    expect(out).toContain("shp_0123456789abcdef");
    expect(out).toContain("Copy ID");
    expect(out).toContain("Add storefront client");
    expect(out).toContain("Edit redirects");
    expect(out).not.toContain('type="radio"');
    expect(out).not.toContain("<h1");
  });
});

describe("Task 7: /inventory server-side search, true unavailable stock, and item drill-down links", () => {
  it("builds server-side inventory query with q and cursor", () => {
    expect(inventoryListQuery({ q: "  mug  ", cursor: "v-10" }).toString()).toBe("first=20&after=v-10&q=mug");
    expect(inventoryListQuery({ q: "   " }).toString()).toBe("first=20");
  });

  it("derives full unavailable stock without mislabelling reserved holds as unavailable", () => {
    expect(unavailableCount({ onHand: 14, available: 7, committed: 2, reserved: 1 })).toBe(4);
    expect(unavailableCount({ onHand: 10, available: 7, committed: 0, reserved: 3 })).toBe(0);
    expect(unavailableCount({ onHand: 3, available: -2, committed: 2, reserved: 0 })).toBe(3);
  });

  it("passes q to GET /inventory, links each row to /inventory/items/:variantId, and shows true unavailable stock", async () => {
    engineRead.mockResolvedValue({
      ok: true,
      data: {
        inventory: [
          {
            variantId: "var-99",
            productId: "prod-99",
            productTitle: "Ceramic Mug",
            variantTitle: "12oz",
            sku: "MUG-12",
            tracked: true,
            onHand: 14,
            committed: 2,
            reserved: 3,
            available: 5,
            version: 4,
          },
        ],
        pageInfo: { hasNextPage: false, nextCursor: null },
      },
    });

    const page = await InventoryPage({ searchParams: Promise.resolve({ q: "mug" }) });
    const out = html(createElement(TooltipProvider, null, page));
    expect(engineRead).toHaveBeenCalledWith(expect.anything(), "/inventory?first=20&q=mug");
    expect(out).toContain('href="/inventory/items/var-99"');
    expect(out).toContain("Ceramic Mug");
    expect(out).toContain(">4<");
    expect(out).toContain("3 held");
    expect(out).not.toContain("<h1");
  });
});

describe("Task 8: Storefront Filters custom filter builder and delete controls", () => {
  it("builds category, option, product metafield, and variant metafield filters and rejects invalid or duplicate entries", () => {
    expect(buildCustomFilter({ kind: "category" }, ["availability"])).toEqual({
      ok: true,
      filter: { key: "category", label: "Category", enabled: true },
    });
    expect(buildCustomFilter({ kind: "option", optionName: "Color", label: "Shade" }, [])).toEqual({
      ok: true,
      filter: { key: "option:Color", label: "Shade", enabled: true },
    });
    expect(buildCustomFilter({ kind: "metafield", namespace: "custom", metafieldKey: "fabric" }, [])).toEqual({
      ok: true,
      filter: { key: "metafield:custom.fabric", label: "custom.fabric", enabled: true },
    });
    expect(
      buildCustomFilter({ kind: "variant_metafield", namespace: "spec", metafieldKey: "finish", label: "Finish" }, []),
    ).toEqual({
      ok: true,
      filter: { key: "variant_metafield:spec.finish", label: "Finish", enabled: true },
    });

    expect(buildCustomFilter({ kind: "option", optionName: "color" }, ["option:Color"]).ok).toBe(false);
    expect(buildCustomFilter({ kind: "metafield", namespace: "a", metafieldKey: "fabric" }, []).ok).toBe(false);
    expect(buildCustomFilter({ kind: "metafield", namespace: "custom", metafieldKey: "bad key!" }, []).ok).toBe(false);
    expect(buildCustomFilter({ kind: "category" }, Array.from({ length: 25 }, (_, i) => `option:o${i}`)).ok).toBe(false);
  });

  it("renders Add filter and Delete filter buttons in FilterList", () => {
    const out = html(
      createElement(
        FilterEditsProvider,
        { digest: "0".repeat(64) },
        createElement(FilterList, {
          filters: [
            { key: "availability", label: "Availability", enabled: true },
            { key: "category", label: "Category", enabled: true },
          ],
        }),
      ),
    );
    expect(out).toContain("Add filter");
    expect(out).toContain('aria-label="Delete Availability"');
    expect(out).toContain('aria-label="Delete Category"');
    expect(out).not.toContain("<h1");
  });
});

describe("Task 9: Standalone Wasm function delete action", () => {
  const baseFn = (over: Partial<ShopFunctionView> = {}): ShopFunctionView => ({
    id: "fn-1",
    appId: null,
    handle: "vip-discount",
    title: "VIP discount",
    apiType: "discounts",
    apiVersion: "2026-10",
    target: "cart.lines.discounts.generate.run",
    enabled: false,
    startsAt: null,
    endsAt: null,
    version: 2,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...over,
  });

  it("allows delete only on standalone functions and hides it on app-owned functions and read-only views", () => {
    expect(canDeleteStandaloneFunction({ appId: null })).toBe(true);
    expect(canDeleteStandaloneFunction({ appId: undefined })).toBe(true);
    expect(canDeleteStandaloneFunction({ appId: "app-1" })).toBe(false);

    const out = html(
      createElement(FunctionsManager, {
        canWrite: true,
        functions: [
          baseFn({ id: "fn-standalone", appId: null, title: "Standalone Discount" }),
          baseFn({ id: "fn-owned", appId: "app-1", title: "App Owned Discount" }),
        ],
      }),
    );
    expect(out).toContain('aria-label="Delete Standalone Discount"');
    expect(out).toContain('data-archway-action="cm.function.delete"');
    expect(out).not.toContain('aria-label="Delete App Owned Discount"');

    const readOnlyOut = html(
      createElement(FunctionsManager, {
        canWrite: false,
        functions: [baseFn({ id: "fn-standalone", appId: null, title: "Standalone Discount" })],
      }),
    );
    expect(readOnlyOut).not.toContain('aria-label="Delete Standalone Discount"');
  });
});
