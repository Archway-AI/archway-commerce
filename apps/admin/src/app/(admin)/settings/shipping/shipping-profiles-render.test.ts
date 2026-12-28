// Server render of the shipping profiles and saved packages cards on Shipping and delivery, with a fake engine.
import { createElement } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionData } from "../../../../lib/session.ts";

const { read } = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("../../../../lib/engine.ts", () => ({ engineOrgFetch: read }));
vi.mock("../../../../lib/principal.ts", () => ({ getServerSession: vi.fn(), SessionCheckUnavailable: class extends Error {} }));

const { ShippingAndDelivery } = await import("./shipping-page.tsx");
const { ShippingProfilesCard } = await import("./shipping-profiles-card.tsx");
const { SavedPackagesCard } = await import("./saved-packages-card.tsx");
const { loadSavedPackages, loadShippingProfiles } = await import("./shipping-profiles-data.ts");

const session = { key: "k", sid: "s", exp: 0, principal: { role: "owner", orgId: "o", currency: "USD" } } as unknown as SessionData;
const GENERAL = { id: "0190f5a2-0000-7222-8333-944455556666", name: "General", isDefault: true, version: 1, zoneCount: 1, productCount: 0 };
const FRAGILE = { id: "0190f5a2-1111-7222-8333-944455556666", name: "Fragile", isDefault: false, version: 4, zoneCount: 2, productCount: 3, created: "2026-01-01T00:00:00Z" };
const BOX = { id: "0190f5a2-2222-7222-8333-944455556666", name: "Small box", kind: "box", lengthMm: 200, widthMm: 150, heightMm: 100, emptyWeightGrams: 80, isDefault: true, version: 2 };
const MAILER = { ...BOX, id: "0190f5a2-3333-7222-8333-944455556666", name: "Mailer", kind: "soft_package", isDefault: false };

function engine(answers: { profiles?: unknown; packages?: unknown }) {
  const all: Record<string, unknown> = { "/shipping": { fallbackFlatMinor: "500", zones: [], pickup: [] }, "/shop": { currencyCode: "USD" }, "/locations?first=100": { locations: [] },
    "/fulfillment-services": { fulfillmentServices: [] }, "/shipping-profiles": answers.profiles, "/packages": answers.packages };
  read.mockImplementation(async (_s: unknown, path: string) => (all[path] === undefined ? { ok: false, status: 403, error: "forbidden" } : { ok: true, status: 200, data: all[path], pendingApproval: null }));
}

beforeEach(() => read.mockReset());

describe("shipping profiles and saved packages on Shipping and delivery", () => {
  it("lists custom profiles with counts, leaves out the general profile, and drops unknown fields", async () => {
    engine({ profiles: { shippingProfiles: [GENERAL, FRAGILE] }, packages: { packages: [BOX, MAILER] } });
    const loaded = await loadShippingProfiles(session);
    expect(JSON.stringify(loaded)).not.toContain("created");
    const out = html(await ShippingAndDelivery({ session }));
    expect(out).toContain("Custom shipping profiles");
    expect(out).toContain("Fragile");
    expect(out).toContain("3 products · 2 zones");
    expect(out).not.toContain("1 zone");
    expect(out).toContain('aria-label="Actions for Fragile"');
    expect(out).toContain("Add shipping profile");
    expect(out).toContain("Saved packages");
    expect(out).toContain("Small box");
    expect(out).toContain("Box · 200 × 150 × 100 mm · 80 g empty");
    expect(out).toContain("Soft package");
    expect(out).toContain("Default");
    expect(out).toContain("Add package");
    expect(out).not.toContain("<h1");
  });

  it("shows empty states and no actions for a reader who cannot write", () => {
    expect(html(createElement(ShippingProfilesCard, { profiles: [], canWrite: true }))).toContain("No custom profiles yet.");
    expect(html(createElement(SavedPackagesCard, { packages: [], canWrite: true }))).toContain("No saved packages yet.");
    const profiles = html(createElement(ShippingProfilesCard, { profiles: [{ id: FRAGILE.id, name: "Fragile", isDefault: false, version: 4, zoneCount: 1, productCount: 1 }], canWrite: false }));
    expect(profiles).toContain("1 product · 1 zone");
    expect(profiles).not.toContain("Add shipping profile");
    expect(profiles).not.toContain("Actions for");
    expect(html(createElement(SavedPackagesCard, { packages: [BOX as never], canWrite: false }))).not.toContain("Actions for");
  });

  it("still renders the page when the lists cannot be read", async () => {
    engine({});
    expect(await loadShippingProfiles(session)).toEqual({ ok: false, status: 403 });
    expect(await loadSavedPackages(session)).toEqual({ ok: false, status: 403 });
    const out = html(await ShippingAndDelivery({ session }));
    expect(out).toContain("Shipping profiles could not be loaded");
    expect(out).toContain("Packages could not be loaded");
    expect(out).toContain("General profile");
    expect(out).not.toContain("Add shipping profile");
  });
});

it("shows Free only for an actual zero rate in the profile", async () => {
  const { ProfileRates } = await import("./profile-rates.tsx");
  const markup = html(createElement(ProfileRates, { currency: "USD", names: {}, zones: [{
    id: "home", name: "Home", version: 1, countries: ["US"], regions: [], position: 0, active: true,
    rates: ["0", "500", ""].map((amountMinor, position) => ({
      id: String(position), name: "Standard", zoneId: "home", version: 1, position, active: true, kind: "flat" as const,
      minWeightGrams: null, maxWeightGrams: null, minSubtotalMinor: null, maxSubtotalMinor: null, freeOverMinor: null, amountMinor,
    })),
  }] }));
  expect(markup.match(/value="Free"/g)).toHaveLength(1);
  expect(markup).toContain('value="$5.00"');
});
