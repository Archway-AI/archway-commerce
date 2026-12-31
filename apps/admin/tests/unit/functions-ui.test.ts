import { createElement } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  canToggleFunctionDirectly,
  formatFuelUsage,
  formatFunctionSchedule,
  functionRunTone,
  functionTargetLabel,
  registrationManagementHint,
  type ShopFunctionView,
} from "../../src/app/(admin)/settings/apps/functions/functions-model.ts";
import { FunctionsManager } from "../../src/app/(admin)/settings/apps/functions/functions-manager.tsx";

const { read, session } = vi.hoisted(() => ({ read: vi.fn(), session: vi.fn() }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/settings/apps/functions",
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  notFound: () => { throw new Error("notFound"); },
}));
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch: read }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: session }));

const FunctionsPage = (await import("../../src/app/(admin)/settings/apps/functions/page.tsx")).default;
const AppDetailPage = (await import("../../src/app/(admin)/settings/apps/[id]/page.tsx")).default;

const sampleFn = (over: Partial<ShopFunctionView> = {}): ShopFunctionView => ({
  id: "0190f5a2-aaaa-7222-8333-944455556666",
  appId: "0190f5a2-bbbb-7222-8333-944455556666",
  handle: "vip-discount",
  title: "VIP tier discount",
  description: "10% off orders for VIP members.",
  apiType: "discounts",
  apiVersion: "2026-10",
  target: "cart.lines.discounts.generate.run",
  enabled: false,
  startsAt: "2026-12-01T00:00:00.000Z",
  endsAt: "2026-12-31T23:59:59.000Z",
  version: 2,
  createdAt: "2026-11-30T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  ...over,
});

const sampleApp = {
  id: "0190f5a2-bbbb-7222-8333-944455556666",
  appId: "gid://shopify/App/1000000000000042",
  kind: "custom",
  title: "Northwind VIP",
  handle: "northwind-vip",
  clientId: "client-1",
  appUrl: null,
  developerName: "Northwind",
  redirectUrls: [],
  requestedScopes: ["read_products"],
  version: 1,
  createdAt: "2026-11-30T10:00:00.000Z",
  updatedAt: "2026-11-30T10:00:00.000Z",
  installation: {
    id: "inst-1",
    installationId: "gid://shopify/AppInstallation/1",
    grantedScopes: ["read_products"],
    installedBy: "Owner",
    installedAt: "2026-11-30T10:00:00.000Z",
    tokens: [],
  },
  source: {
    kind: "github",
    spec: "github:northwind/vip@main",
    repo: "northwind/vip",
    ref: "main",
    pinnedSha: "abcdef1234567890abcdef1234567890abcdef12",
    manifestSha256: "0".repeat(64),
    version: "1.0.0",
    syncedAt: "2026-12-01T10:00:00.000Z",
  },
  ownedResources: { functions: 1, pixels: 0, checkoutBlocks: 0, metafieldDefinitions: 0 },
};

beforeEach(() => {
  read.mockReset();
  session.mockResolvedValue({
    key: "k",
    principal: { id: "owner-1", kind: "person", role: "owner", name: "Owner", orgId: "org-1", orgName: "Fieldwork Goods", currency: "USD", timezone: "UTC" },
  });
});

describe("Wasm Functions UI model helpers", () => {
  it("labels all 8 supported targets and distinguishes direct toggle vs GraphQL registration targets", () => {
    const direct = [
      "cart.lines.discounts.generate.run",
      "cart.delivery-options.discounts.generate.run",
      "purchase.delivery-customization.run",
      "purchase.payment-customization.run",
    ];
    const registrationManaged = [
      "cart.transform.run",
      "cart.validations.generate.run",
      "cart.delivery-options.transform.run",
      "cart.payment-methods.transform.run",
    ];
    for (const target of direct) {
      expect(functionTargetLabel(target)).not.toBe(target);
      expect(canToggleFunctionDirectly(target)).toBe(true);
      expect(registrationManagementHint(target)).toBeNull();
    }
    for (const target of registrationManaged) {
      expect(functionTargetLabel(target)).not.toBe(target);
      expect(canToggleFunctionDirectly(target)).toBe(false);
      expect(registrationManagementHint(target)).toMatch(/Admin GraphQL/);
    }
  });

  it("formats schedule windows, fuel usage, and run status tones", () => {
    expect(formatFunctionSchedule(null, null, "UTC")).toBeNull();
    expect(formatFunctionSchedule("2026-12-01T00:00:00.000Z", null, "UTC")).toBe("Starts Dec 1, 2026");
    expect(formatFunctionSchedule(null, "2026-12-31T00:00:00.000Z", "UTC")).toBe("Ends Dec 31, 2026");
    expect(formatFunctionSchedule("2026-12-01T00:00:00.000Z", "2026-12-31T00:00:00.000Z", "UTC")).toBe("Dec 1, 2026 – Dec 31, 2026");
    expect(formatFuelUsage(1_100_000, 11_000_000)).toBe("1,100,000 / 11,000,000 (10%)");
    expect(functionRunTone("success")).toBe("success");
    expect(functionRunTone("failure")).toBe("danger");
    expect(functionRunTone("timeout")).toBe("danger");
    expect(functionRunTone("skipped")).toBe("warning");
  });
});

describe("Settings > Apps > Functions page and App detail integration", () => {
  it("lists installed functions with status, version, schedule, owning app link, toggle action, and recent runs trigger", async () => {
    const enabledFn = sampleFn({
      id: "0190f5a2-cccc-7222-8333-944455556666",
      appId: null,
      handle: "free-express",
      title: "Free express shipping",
      target: "cart.delivery-options.discounts.generate.run",
      enabled: true,
      startsAt: null,
      endsAt: null,
      version: 5,
    });
    const cartTransform = sampleFn({
      id: "0190f5a2-dddd-7222-8333-944455556666",
      handle: "bundle-expand",
      title: "Bundle expander",
      target: "cart.transform.run",
      enabled: true,
      startsAt: null,
      endsAt: null,
      version: 1,
    });
    read.mockImplementation(async (_s: unknown, path: string) => {
      if (path === "/functions") return { ok: true, data: { functions: [sampleFn(), enabledFn, cartTransform] } };
      if (path === "/apps") return { ok: true, data: { apps: [sampleApp] } };
      return { ok: false, status: 404, error: "not found" };
    });

    const out = html(await FunctionsPage());
    expect(out).not.toContain("<h1");
    expect(out).toContain("VIP tier discount");
    expect(out).toContain("vip-discount");
    expect(out).toContain("Product &amp; order discounts");
    expect(out).toContain("Disabled");
    expect(out).toContain("v2");
    expect(out).toContain("Dec 1, 2026 – Dec 31, 2026");
    expect(out).toContain('href="/settings/apps/1000000000000042"');
    expect(out).toContain("Northwind VIP");
    expect(out).toContain('data-archway-action="cm.function.enable"');
    expect(out).toContain('data-archway-action="cm.function.disable"');
    expect(out).toContain("Recent runs");
    expect(out).toContain("cartTransformCreate");
  });

  it("blocks agent credentials from opening Settings > Apps > Functions", async () => {
    session.mockResolvedValue({
      key: "agent-key",
      principal: { id: "agent-1", kind: "agent", role: "agent", name: "Bot", orgId: "org-1", orgName: "Fieldwork Goods", currency: "USD" },
    });
    const out = html(await FunctionsPage());
    expect(out).toContain("Agent credentials cannot open store settings");
    expect(out).not.toContain("<h1");
  });

  it("renders app-owned functions on the App detail page with a 1-click Enable button and link to all functions", async () => {
    read.mockImplementation(async (_s: unknown, path: string) => {
      if (path === "/apps/1000000000000042") return { ok: true, data: { app: sampleApp } };
      if (path === "/scopes") return { ok: true, data: { scopes: [] } };
      if (path === "/functions") return { ok: true, data: { functions: [sampleFn(), sampleFn({ id: "other", appId: "other-app", title: "Unrelated fn" })] } };
      return { ok: false, status: 404, error: "not found" };
    });

    const out = html(await AppDetailPage({
      params: Promise.resolve({ id: "1000000000000042" }),
      searchParams: Promise.resolve({}),
    }));
    expect(out).not.toContain("<h1");
    expect(out).toContain("Wasm functions");
    expect(out).toContain("VIP tier discount");
    expect(out).toContain('data-archway-action="cm.function.enable"');
    expect(out).toContain('href="/settings/apps/functions"');
    expect(out).not.toContain("Unrelated fn");
  });

  it("renders empty state cleanly when no functions are installed", () => {
    const out = html(createElement(FunctionsManager, { functions: [], canWrite: true }));
    expect(out).toContain("No functions installed");
    expect(out).not.toContain("<h1");
  });
});
