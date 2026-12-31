import { createElement } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ShippingProfilesCard } from "../../src/app/(admin)/settings/shipping/shipping-profiles-card.tsx";

const { read, session, notFound, redirect } = vi.hoisted(() => ({
  read: vi.fn(),
  session: vi.fn(),
  notFound: vi.fn(() => { throw new Error("NEXT_NOT_FOUND"); }),
  redirect: vi.fn((href: string) => { throw new Error(`NEXT_REDIRECT:${href}`); }),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/settings/shipping/profiles",
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  notFound,
  redirect,
}));
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch: read }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: session }));

const CustomShippingProfilePage = (await import("../../src/app/(admin)/settings/shipping/profiles/[id]/page.tsx")).default;
const GeneralProfilePage = (await import("../../src/app/(admin)/settings/shipping/profiles/general/page.tsx")).default;
const { ShippingAndDelivery } = await import("../../src/app/(admin)/settings/shipping/shipping-page.tsx");

const PROFILE_ID = "0190f5a2-1111-7222-8333-944455556666";
const OTHER_PROFILE_ID = "0190f5a2-2222-7222-8333-944455556666";

const rate = (over: object = {}) => ({
  id: "r1",
  version: 1,
  zoneId: "z-fragile",
  name: "Fragile insured",
  kind: "flat",
  amountMinor: "1800",
  minWeightGrams: null,
  maxWeightGrams: null,
  minSubtotalMinor: null,
  maxSubtotalMinor: null,
  freeOverMinor: null,
  position: 0,
  active: true,
  ...over,
});

const fragileZone = {
  id: "z-fragile",
  version: 2,
  name: "US Fragile",
  position: 0,
  countries: ["US"],
  regions: [],
  active: true,
  profileId: PROFILE_ID,
  rates: [rate()],
};

const generalZone = {
  id: "z-general",
  version: 1,
  name: "General Worldwide",
  position: 1,
  countries: ["*"],
  regions: [],
  active: true,
  profileId: null,
  rates: [rate({ id: "r-gen", zoneId: "z-general", name: "Standard", amountMinor: "500" })],
};

const otherProfileZone = {
  id: "z-other",
  version: 1,
  name: "Oversized Freight",
  position: 2,
  countries: ["CA"],
  regions: [],
  active: true,
  profileId: OTHER_PROFILE_ID,
  rates: [],
};

const location = {
  id: "loc-1",
  name: "Main Warehouse",
  active: true,
  fulfillsOnlineOrders: true,
  address: { city: "Austin", provinceCode: "TX", countryCode: "US" },
};

beforeEach(() => {
  read.mockReset();
  notFound.mockClear();
  redirect.mockClear();
  session.mockResolvedValue({
    key: "k",
    principal: { id: "owner-1", kind: "person", role: "owner", name: "Owner", orgId: "org-1", orgName: "Fieldwork Goods", currency: "USD" },
  });
});

describe("Custom shipping profiles card and detail editor", () => {
  it("wires each custom profile row with a Manage zones & rates link to /settings/shipping/profiles/:id", () => {
    const out = html(createElement(ShippingProfilesCard, {
      profiles: [{ id: PROFILE_ID, name: "Fragile ceramics", isDefault: false, version: 3, zoneCount: 1, productCount: 4 }],
      canWrite: true,
    }));
    expect(out).toContain(`href="/settings/shipping/profiles/${PROFILE_ID}"`);
    expect(out).toContain("Manage zones &amp; rates");
    expect(out).toContain("Fragile ceramics");
    expect(out).toContain("4 products · 1 zone");
    expect(out).not.toContain("<h1");
  });

  it("renders only the custom profile's own zones, rates, products summary, and locations", async () => {
    read.mockImplementation(async (_s: unknown, path: string) => {
      if (path === `/shipping-profiles/${PROFILE_ID}`) {
        return {
          ok: true,
          data: {
            shippingProfile: {
              id: PROFILE_ID,
              name: "Fragile ceramics",
              isDefault: false,
              productIds: ["p1", "p2", "p3"],
              zoneIds: ["z-fragile"],
              version: 3,
            },
          },
        };
      }
      if (path === "/shipping") {
        return { ok: true, data: { fallbackFlatMinor: "500", zones: [fragileZone, generalZone, otherProfileZone], pickup: [] } };
      }
      if (path === "/shop") return { ok: true, data: { currencyCode: "USD" } };
      if (path === "/locations?first=100") return { ok: true, data: { locations: [location] } };
      return { ok: false, status: 404, error: "not found" };
    });

    const out = html(await CustomShippingProfilePage({ params: Promise.resolve({ id: PROFILE_ID }) }));
    expect(out).not.toContain("<h1");
    expect(out).toContain("3 products assigned to Fragile ceramics.");
    expect(out).toContain("Manage products");
    expect(out).toContain("Main Warehouse");
    expect(out).toContain("US Fragile");
    expect(out).toContain("Fragile insured");
    expect(out).toContain("$18.00");
    expect(out).toContain("Create zone");
    expect(out).toContain("Add rate");
    // Zones from general or another custom profile must not bleed in.
    expect(out).not.toContain("General Worldwide");
    expect(out).not.toContain("Oversized Freight");
  });

  it("shows an empty zone state when the custom profile has no zones yet", async () => {
    read.mockImplementation(async (_s: unknown, path: string) => {
      if (path === `/shipping-profiles/${PROFILE_ID}`) {
        return {
          ok: true,
          data: {
            shippingProfile: { id: PROFILE_ID, name: "Heavy goods", isDefault: false, productIds: [], zoneIds: [], version: 1 },
          },
        };
      }
      if (path === "/shipping") return { ok: true, data: { fallbackFlatMinor: "500", zones: [generalZone], pickup: [] } };
      if (path === "/shop") return { ok: true, data: { currencyCode: "USD" } };
      if (path === "/locations?first=100") return { ok: true, data: { locations: [] } };
      return { ok: false, status: 404, error: "not found" };
    });

    const out = html(await CustomShippingProfilePage({ params: Promise.resolve({ id: PROFILE_ID }) }));
    expect(out).toContain("No shipping zones");
    expect(out).toContain("No products assigned yet.");
  });

  it("calls notFound for an invalid profile UUID or missing profile, and redirects the default profile to /general", async () => {
    await expect(CustomShippingProfilePage({ params: Promise.resolve({ id: "not-a-uuid" }) })).rejects.toThrow("NEXT_NOT_FOUND");
    expect(notFound).toHaveBeenCalledTimes(1);

    read.mockImplementation(async (_s: unknown, path: string) => {
      if (path === `/shipping-profiles/${PROFILE_ID}`) {
        return {
          ok: true,
          data: {
            shippingProfile: { id: PROFILE_ID, name: "General", isDefault: true, productIds: [], zoneIds: [], version: 1 },
          },
        };
      }
      if (path === "/shipping") return { ok: true, data: { fallbackFlatMinor: "500", zones: [], pickup: [] } };
      if (path === "/shop") return { ok: true, data: { currencyCode: "USD" } };
      if (path === "/locations?first=100") return { ok: true, data: { locations: [] } };
      return { ok: false, status: 404, error: "not found" };
    });

    await expect(CustomShippingProfilePage({ params: Promise.resolve({ id: PROFILE_ID }) })).rejects.toThrow(
      "NEXT_REDIRECT:/settings/shipping/profiles/general",
    );
  });

  it("isolates GeneralProfilePage and ShippingAndDelivery from custom profile zones", async () => {
    const usGeneralZone = { ...generalZone, name: "US General", countries: ["US"] };
    const caCustomZone = { ...otherProfileZone, name: "CA Fragile Only", countries: ["CA"], profileId: OTHER_PROFILE_ID };

    read.mockImplementation(async (_s: unknown, path: string) => {
      if (path === "/shipping") {
        return { ok: true, data: { fallbackFlatMinor: "500", zones: [usGeneralZone, fragileZone, caCustomZone], pickup: [] } };
      }
      if (path === "/shop") return { ok: true, data: { currencyCode: "USD" } };
      if (path === "/locations?first=100") return { ok: true, data: { locations: [location] } };
      if (path === "/markets") {
        return {
          ok: true,
          data: {
            markets: [
              { enabled: true, regions: [{ countryCode: "US" }, { countryCode: "CA" }] },
            ],
          },
        };
      }
      if (path === "/fulfillment-services") return { ok: true, data: { fulfillmentServices: [] } };
      if (path === "/shipping/managed") return { ok: false, status: 404, error: "not configured" };
      if (path === "/shipping-profiles") {
        return {
          ok: true,
          data: {
            shippingProfiles: [
              { id: PROFILE_ID, name: "Fragile ceramics", isDefault: false, version: 1, zoneCount: 2, productCount: 1 },
            ],
          },
        };
      }
      if (path === "/packages") return { ok: true, data: { packages: [] } };
      return { ok: false, status: 404, error: "not found" };
    });

    const generalOut = html(await GeneralProfilePage());
    expect(generalOut).toContain("US General");
    expect(generalOut).not.toContain("US Fragile");
    expect(generalOut).not.toContain("CA Fragile Only");
    // Because CA is only in a custom profile zone, General profile must still warn that active market Canada lacks a General zone.
    expect(generalOut).toContain("Active market countries without shipping rates");
    expect(generalOut).toContain("Canada");

    const overviewOut = html(await ShippingAndDelivery({
      session: {
        key: "k",
        sid: "s",
        exp: 0,
        principal: { id: "owner-1", kind: "person", role: "owner", name: "Owner", orgId: "org-1", orgName: "Fieldwork Goods", currency: "USD" },
      },
    }));
    // General profile counts only the 1 general zone, not the 2 custom profile zones.
    expect(overviewOut).toContain("All products · 1 of 1 location · 1 zone");
    expect(overviewOut).not.toContain("3 zones");
  });
});
