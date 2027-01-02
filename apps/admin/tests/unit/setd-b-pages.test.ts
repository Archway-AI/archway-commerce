// Check section headings, rows and actions in server-rendered settings pages with a fake engine.
import { renderToStaticMarkup as html } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import SettingsPage from "../../src/app/(admin)/settings/page.tsx";
import GeneralProfilePage from "../../src/app/(admin)/settings/shipping/profiles/general/page.tsx";
import PickupPage from "../../src/app/(admin)/settings/shipping/pickup/page.tsx";
import LocationPage from "../../src/app/(admin)/settings/locations/[id]/page.tsx";
import MarketsPage from "../../src/app/(admin)/markets/page.tsx";
import BrandPage from "../../src/app/(admin)/settings/general/branding/page.tsx";

const { read, session } = vi.hoisted(() => ({ read: vi.fn(), session: vi.fn() }));
vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }), notFound: () => { throw new Error("notFound"); } }));
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch: read }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: session }));

const rate = (over: object) => ({ id: "r1", version: 1, zoneId: "z1", name: "Standard", kind: "flat", amountMinor: "999", minWeightGrams: null, maxWeightGrams: null, minSubtotalMinor: null, maxSubtotalMinor: null, freeOverMinor: null, position: 0, active: true, ...over });
const zone = { id: "z1", version: 1, name: "North America", position: 0, countries: ["US", "CA", "MX"], regions: [], active: true, rates: [rate({})] };
const location = { id: "l1", name: "East dock", isDefault: true, active: true, fulfillsOnlineOrders: true, address: { city: "Toronto", countryCode: "CA", phone: "private phone" } };

/** Server components are async functions: await each one down to plain elements, then render. */
async function render(node: unknown): Promise<string> {
  let el = node as { type?: unknown; props?: unknown };
  while (el && typeof el.type === "function" && el.type.constructor.name === "AsyncFunction") el = await (el.type as (p: unknown) => Promise<typeof el>)(el.props);
  return html(el as never);
}

/** Answers each engine path with the fake data a page asks for. */
function engine(extra: Record<string, unknown> = {}) {
  const answers: Record<string, unknown> = {
    "/shipping": { fallbackFlatMinor: "500", zones: [zone], pickup: [rate({ id: "p1", zoneId: null, kind: "pickup", name: "Pickup in store", amountMinor: "0" })] },
    "/shop": { name: "Shop", currencyCode: "USD", brand: { slogan: "Made to last", shortDescription: null, logoUrl: "https://cdn.example.com/logo.png" }, version: 1 },
    "/locations?first=100": { locations: [location] },
    "/tax": { taxMode: "stripe_tax" },
    "/tax/stripe-status": { configured: true, livemode: false, settings: { status: "active", missingFields: [] }, registrations: [{ id: "g1", country: "US", state: "CA", type: "state_sales_tax", status: "active", activeFrom: 0, expiresAt: null }], registrationsTruncated: false },
    "/markets?first=50": { markets: [{ name: "Canada", enabled: true, priceInclusions: { taxPricingStrategy: "INCLUDES_TAXES_IN_PRICE" } }] },
    "/filters/settings": { filters: [{ key: "availability", label: "Availability", position: 0, enabled: true }, { key: "option:Color", label: "Color", position: 1, enabled: false }] },
    "/locations/l1": { location },
    ...extra,
  };
  read.mockImplementation(async (_s: unknown, path: string) => (path in answers ? { ok: true, data: answers[path] } : { ok: false, status: 404, error: `no ${path}` }));
}

beforeEach(() => {
  read.mockReset();
  session.mockResolvedValue({ principal: { role: "owner", currency: "USD" } });
});

describe("group b pages", () => {
  it("Shipping and delivery: the profile row and the pickup row, with no inline zone form", async () => {
    engine();
    const out = await render(await SettingsPage({ searchParams: Promise.resolve({ section: "shipping" }) }));
    for (const text of ["Store default", "General profile", "All products · 1 of 1 location · 1 zone", "Additional delivery methods", "Pickup in store"]) expect(out).toContain(text);
    expect(out).toContain('href="/settings/shipping/profiles/general"');
    expect(out).not.toContain("Add shipping zone");
    expect(out).not.toContain("cm.tax.set_mode");
  });

  it("General profile: Fulfill from, Ship to, zone cards with rates, and the real action names only", async () => {
    engine();
    const out = html(await GeneralProfilePage());
    for (const text of ["Fulfill from", "East dock", "Ship to", "Create zone", "North America", "United States, Canada +1 more", "Standard", "Flat rate", "$9.99", "Add rate"]) expect(out).toContain(text);
    expect(out).not.toContain("private phone");
    expect(out).not.toContain("flat shipping rate");
  });

  it("General profile: with no active zone, says what orders are charged", async () => {
    engine({ "/shipping": { fallbackFlatMinor: "500", zones: [], pickup: [] } });
    const out = html(await GeneralProfilePage());
    expect(out).toContain("No shipping zones");
    expect(out).toContain("While no shipping zone is active, every order is charged a flat rate of $5.00.");
  });

  it("Pickup in store: On while an option is active", async () => {
    engine();
    const out = html(await PickupPage());
    expect(out).toContain("On. Active pickup options apply to the whole store.");
    expect(out).toContain("Add pickup option");
  });

  it("Pickup in store: Off while every option is inactive", async () => {
    engine({ "/shipping": { fallbackFlatMinor: "500", zones: [zone], pickup: [rate({ id: "p1", zoneId: null, kind: "pickup", name: "Pickup in store", amountMinor: "0", active: false })] } });
    const out = html(await PickupPage());
    expect(out).toContain("Off. Edit an option to turn it on or add a new one for the whole store.");
  });

  it("Pickup in store: Off with no options", async () => {
    engine({ "/shipping": { fallbackFlatMinor: "500", zones: [zone], pickup: [] } });
    const out = html(await PickupPage());
    expect(out).toContain("Off. Add a pickup option for the whole store.");
  });

  it("Taxes and duties: Tax service row, Tax regions table, per-market tax display, no Save tax mode", async () => {
    engine();
    const out = await render(await SettingsPage({ searchParams: Promise.resolve({ section: "taxes" }) }));
    for (const text of ["Tax service", "Stripe Tax", "Active", "Tax regions", "Where you collect and remit tax from customers.", "CA, United States", "Taxes", "Additional configuration", "Canada", "Prices include tax"]) expect(out).toContain(text);
    expect(out).not.toContain("Save tax mode");
    expect(out).not.toContain("Shopify");
  });

  it("Taxes and duties: empty regions and an unset service say so", async () => {
    engine({ "/tax": { taxMode: "none" }, "/tax/stripe-status": { configured: false }, "/markets?first=50": { markets: [] } });
    const out = await render(await SettingsPage({ searchParams: Promise.resolve({ section: "taxes" }) }));
    expect(out).toContain("Off");
    expect(out).toContain("No tax regions");
    expect(out).not.toContain("Additional configuration");
  });

  it("Storefront filters: labels and sources, never the raw key", async () => {
    engine();
    const out = await render(await SettingsPage({ searchParams: Promise.resolve({ section: "filters" }) }));
    for (const text of ["Whether products are in stock", "Product option: Color", "Enabled", "More actions"]) expect(out).toContain(text);
    expect(out).not.toContain(">availability<");
    expect(out).not.toContain("Position");
  });

  it("Storefront filters: the empty state has Add default filters", async () => {
    engine({ "/filters/settings": { filters: [] } });
    const out = await render(await SettingsPage({ searchParams: Promise.resolve({ section: "filters" }) }));
    expect(out).toContain("No filters yet");
    expect(out).toContain("Add default filters");
  });

  it("the Markets section and the General page still render where they did", async () => {
    engine();
    expect(((await SettingsPage({ searchParams: Promise.resolve({ section: "markets" }) })) as { type: unknown }).type).toBe(MarketsPage);
    await expect(SettingsPage({ searchParams: Promise.resolve({ section: "nope" }) })).rejects.toThrow("notFound");
  });

  it("Location detail: name, address row, fulfillment switch, More actions for a location that is not the default", async () => {
    engine({ "/locations/l2": { location: { ...location, id: "l2", isDefault: false } } });
    const out = html(await LocationPage({ params: Promise.resolve({ id: "l2" }) }));
    for (const text of ["Name", "Address", "Fulfill online orders from this location", "Use inventory at this location to fulfill online orders", "More actions"]) expect(out).toContain(text);
    expect(out).not.toContain("private phone");
    const dflt = html(await LocationPage({ params: Promise.resolve({ id: "l1" }) }));
    expect(dflt).toContain("Default");
    expect(dflt).not.toContain("More actions");
  });

  it("Brand shows the saved logo and uses one save bar across sections", async () => {
    engine();
    const out = html(await BrandPage());
    const order = ["What should you add?", "Logos", "Cover image", "Slogan", "Short description"].map((t) => out.indexOf(`>${t}</h2>`));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(out).toContain('src="https://cdn.example.com/logo.png"');
    expect(out).toContain("PNG, JPG, WEBP, GIF or AVIF, up to 5 MB.");
    expect(out).not.toContain("Save brand");
    expect(out).not.toContain("Store time zone");
  });
});
