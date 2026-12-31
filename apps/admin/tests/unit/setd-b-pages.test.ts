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
vi.mock("../../src/app/(admin)/settings/general/page.tsx", () => ({ default: () => "Store contact details" }));
vi.mock("../../src/components/editor-panel.tsx", () => ({ EditorPanel: ({ children, footer }: { children: unknown; footer: unknown }) => [children, footer] }));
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
    "/tax/registrations?status=all": { configured: true, registrations: [{ id: "g1", country: "US", state: "CA", type: "state_sales_tax", status: "active", activeFrom: 0, expiresAt: null }] },
    "/tax": { taxMode: "stripe_tax" },
    "/tax/stripe-status": { configured: true, livemode: false, settings: { status: "active", missingFields: [] }, registrations: [{ id: "g1", country: "US", state: "CA", type: "state_sales_tax", status: "active", activeFrom: 0, expiresAt: null }], registrationsTruncated: false },
    "/markets": { markets: [{ name: "Canada", enabled: true, priceInclusions: { taxPricingStrategy: "INCLUDES_TAXES_IN_PRICE" } }] },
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
    for (const text of ["Store default", "General profile", "All products. 1 zone, 1 fulfillment location", "Local delivery", "Pickup in store"]) expect(out).toContain(text);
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
    expect(out).toContain("On. Customers can choose these options at checkout.");
    expect(out).toContain("Add pickup option");
  });

  it("Taxes and duties: Tax service row, Tax regions table, per-market tax display, no Save tax mode", async () => {
    engine();
    const out = await render(await SettingsPage({ searchParams: Promise.resolve({ section: "taxes" }) }));
    for (const text of ["Tax service", "Stripe Tax", "Active", "Tax regions", "Works out tax at checkout.", "Where you collect and remit tax", "California", "US-CA", "Set for each market", "Canada", "Prices include tax"]) expect(out).toContain(text);
    expect(out).toContain("All prices include tax");
    expect(out.split(">More<")[0]).toMatch(/Prices include tax<\/span>.*This is set for each market.*Markets/);
    expect(out).not.toContain("All prices exclude tax");
    expect(out).not.toContain("Save tax mode");
    expect(out).not.toContain("Shopify");
  });

  it("Taxes and duties: empty regions and an unset service say so", async () => {
    engine({ "/tax/registrations?status=all": { configured: false, registrations: [] }, "/tax": { taxMode: "none" }, "/tax/stripe-status": { configured: false }, "/markets": { markets: [] } });
    const out = await render(await SettingsPage({ searchParams: Promise.resolve({ section: "taxes" }) }));
    expect(out).toContain("Off");
    expect(out).toContain("No tax registrations yet");
    expect(out).not.toContain("Set for each market");
  });

  it("Storefront filters: labels and sources, never the raw key", async () => {
    engine();
    const out = await render(await SettingsPage({ searchParams: Promise.resolve({ section: "filters" }) }));
    for (const text of ["Whether products are in stock", "Product option: Color", "Move Availability", "Move Color"]) expect(out).toContain(text);
    expect(out).toMatch(/aria-checked="true"[^>]*aria-label="Availability enabled"/);
    expect(out).toMatch(/aria-checked="false"[^>]*aria-label="Color enabled"/);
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

  it("shows Make default and Deactivate only for a non-default location", async () => {
    engine({ "/locations/l2": { location: { ...location, id: "l2", isDefault: false } } });
    const out = html(await LocationPage({ params: Promise.resolve({ id: "l2" }) }));
    for (const text of ["Location name", "Address", "Fulfills online orders", "Stock here can be sold online.", "Make default", "Deactivate"]) expect(out).toContain(text);
    expect(out).not.toContain("More actions");
    expect(out).not.toContain("private phone");
    const dflt = html(await LocationPage({ params: Promise.resolve({ id: "l1" }) }));
    expect(dflt).toContain("This is the default");
    expect(dflt).toContain("Used when no other location is chosen.");
    expect(dflt).toContain("Country or region");
    expect(dflt).toContain("Phone");
    expect(dflt).not.toContain("private phone");
    expect(dflt).toContain("Default");
    expect(dflt).not.toMatch(/Make default|Deactivate/);
  });

  it("Brand shows the saved logo and uses one save action across sections", async () => {
    engine();
    const out = html(await BrandPage());
    const order = ["Default logo address", "Square logo address", "Cover image", "Slogan", "Short description", "Upload images"].map((t) => out.indexOf(t));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(out).toContain('src="https://cdn.example.com/logo.png"');
    expect(out).toContain("PNG, JPG, WEBP, GIF or AVIF, up to 5 MB.");
    expect(out.match(/data-archway-action="cm.brand.set"/g)).toHaveLength(1);
    expect(out).toContain("Save brand");
    expect(out).toContain(">Cancel</button>");
    expect(out).not.toContain("Store time zone");
  });
});

it("uses the flat rate for active markets with every zone off", async () => {
  engine({
    "/shipping": { fallbackFlatMinor: "500", zones: [{ ...zone, active: false }], pickup: [] },
    "/markets": { markets: [{ enabled: true, regions: [{ countryCode: "CA" }, { countryCode: "FR" }] }] },
  });
  const out = html(await GeneralProfilePage());
  expect(out).toContain("flat rate of $5.00");
  expect(out).not.toContain("Customers there cannot check out");
});

it("offers profile creation from General only after loading the custom profiles", async () => {
  engine({ "/shipping-profiles": { shippingProfiles: [] } });
  expect(html(await GeneralProfilePage())).toContain("Add shipping profile");
  engine({});
  expect(html(await GeneralProfilePage())).not.toContain("Add shipping profile");
});

it("points a merchant from the missing-rate warning to the shipping zones", async () => {
  engine({ "/markets": { markets: [{ enabled: true, regions: [{ countryCode: "GB" }] }] } });
  const out = html(await GeneralProfilePage());
  expect(out).toContain("United Kingdom has no shipping rates");
  expect(out).toContain("Customers there cannot check out");
  expect(out).toContain('href="#shipping-zones"');
  expect(out.indexOf("Create zone")).toBeGreaterThan(out.indexOf("North America"));
});
