// Server render of Shipping and delivery with a fake engine: the fulfillment services card, and the link to the shipping providers page.
import { createElement } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionData } from "../../../../lib/session.ts";

const { read } = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("../../../../lib/engine.ts", () => ({ engineOrgFetch: read }));
vi.mock("../../../../lib/principal.ts", () => ({ getServerSession: vi.fn(), SessionCheckUnavailable: class extends Error {} }));

const { ShippingAndDelivery } = await import("./shipping-page.tsx");
const { FulfillmentServicesCard } = await import("./fulfillment-services-card.tsx");
const { loadFulfillmentServices } = await import("./fulfillment-services-data.ts");
const { toServiceView } = await import("./fulfillment-services-model.ts");

const session = { key: "k", sid: "s", exp: 0, principal: { role: "owner", orgId: "o", currency: "USD" } } as unknown as SessionData;
const SVC = { id: "0190f5a2-3333-7222-8333-944455556666", name: "Acme 3PL", handle: "acme-3pl", callbackUrl: "https://3pl.example.com/hook?token=CB_TOKEN", trackingSupport: true,
  inventoryManagement: false, fulfillmentOrdersOptIn: true, locationId: "0190f5a2-2222-7222-8333-944455556666", appId: null, active: true, version: 2 };

function engine(services: unknown) {
  const all: Record<string, unknown> = { "/shipping": { fallbackFlatMinor: "500", zones: [], pickup: [] }, "/shop": { currencyCode: "USD" }, "/locations?first=100": { locations: [] } };
  read.mockImplementation(async (_s: unknown, path: string) => {
    if (path === "/fulfillment-services") return services === 403 ? { ok: false, status: 403, error: "forbidden" } : { ok: true, status: 200, data: services, pendingApproval: null };
    return path in all ? { ok: true, status: 200, data: all[path], pendingApproval: null } : { ok: false, status: 404, error: `no ${path}` };
  });
}

beforeEach(() => read.mockReset());

describe("fulfillment services on Shipping and delivery", () => {
  it("strips the raw callback URL and unknown engine fields before the client boundary", async () => {
    const extra = { legacyId: "LEGACY_77", admin_graphql_api_id: "gid://shopify/FulfillmentService/LEGACY_77", serviceName: "SERVICE_NAME_X", type: "THIRD_PARTY_X",
      inventoryManagement: true, created: "2026-01-01T00:00:00Z", updated: "2026-01-02T00:00:00Z", unexpectedEngineField: "UNEXPECTED_X" };
    engine({ fulfillmentServices: [{ ...SVC, ...extra }] });
    const loaded = await loadFulfillmentServices(session);
    expect(loaded.ok).toBe(true);
    const props = JSON.stringify(loaded);
    for (const leak of ["CB_TOKEN", "token=", "?token", "/hook", ...Object.keys(extra), "LEGACY_77", "SERVICE_NAME_X", "THIRD_PARTY_X", "UNEXPECTED_X", "appId"]) {
      expect(props).not.toContain(leak);
    }
    expect(loaded).toEqual({ ok: true, data: [{ id: SVC.id, name: "Acme 3PL", handle: "acme-3pl", maskedCallbackUrl: "https://3pl.example.com/…", hasCallback: true,
      trackingSupport: true, fulfillmentOrdersOptIn: true, locationId: SVC.locationId, managedByApp: false, active: true, version: 2 }] });
    const page = html(await ShippingAndDelivery({ session }));
    for (const leak of ["CB_TOKEN", "token=", "LEGACY_77", "UNEXPECTED_X"]) expect(page).not.toContain(leak);
  });

  it("lists services with a masked callback, and says when one is not set", async () => {
    engine({ fulfillmentServices: [SVC, { ...SVC, id: "0190f5a2-4444-7222-8333-944455556666", name: "Bare 3PL", handle: "bare-3pl", callbackUrl: null, trackingSupport: false, appId: "app-1" }] });
    const out = html(await ShippingAndDelivery({ session }));
    expect(out).toContain("Custom fulfillment services");
    expect(out).toContain("Acme 3PL");
    expect(out).toContain("acme-3pl");
    expect(out).toContain("Callback: https://3pl.example.com/…");
    expect(out).not.toContain("CB_TOKEN");
    expect(out).toContain("Callback: Not set<");
    expect(out).not.toContain("hidden for your role");
    expect(out).toContain('data-callback="none"');
    expect(out).toContain("Tracking not provided");
    expect(out).toContain("Managed by an app");
    expect(out).toContain(`href="/settings/locations/${SVC.locationId}"`);
    expect(out).toContain("Add fulfillment service");
    expect(out).toContain('aria-label="Actions for Acme 3PL"');
  });

  it("links to the shipping providers page and reads no settings or secrets itself", async () => {
    engine({ fulfillmentServices: [] });
    const out = html(await ShippingAndDelivery({ session }));
    expect(out).toContain('href="/settings/archway/shipping-providers#shipping-providers"');
    expect(out).toContain("General profile");
    expect(read.mock.calls.map((c) => c[1]).sort()).toEqual(["/fulfillment-services", "/locations?first=100", "/packages", "/shipping", "/shipping-profiles", "/shipping/managed", "/shop"]);
  });

  it("still renders the page when services cannot be read", async () => {
    engine(403);
    const out = html(await ShippingAndDelivery({ session }));
    expect(out).toContain("Fulfillment services could not be loaded, or your role cannot see them.");
    expect(out).toContain("General profile");
    expect(out).not.toContain("Add fulfillment service");
  });

  it("shows an empty state, and no actions for a reader who cannot write", () => {
    expect(html(createElement(FulfillmentServicesCard, { services: [], canWrite: true }))).toContain("No fulfillment services yet.");
    const reader = html(createElement(FulfillmentServicesCard, { services: [toServiceView(SVC)], canWrite: false }));
    expect(reader).toContain("Acme 3PL");
    expect(reader).not.toContain("Add fulfillment service");
    expect(reader).not.toContain("Actions for");
  });
});
