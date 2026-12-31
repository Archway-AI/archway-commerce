import { renderToStaticMarkup as html } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import LocationsPage from "../../src/app/(admin)/settings/locations/page.tsx";
import LanguagesPage from "../../src/app/(admin)/settings/languages/page.tsx";
import SalesChannelsPage from "../../src/app/(admin)/settings/sales-channels/page.tsx";
import PreferencesPage from "../../src/app/(admin)/settings/sales-channels/preferences/page.tsx";
import CustomerPrivacyPage from "../../src/app/(admin)/settings/customer-privacy/page.tsx";
import PlatformSettingsPage from "../../src/app/(admin)/settings/archway/[page]/page.tsx";

const { read, session } = vi.hoisted(() => ({ read: vi.fn(), session: vi.fn() }));
vi.mock("../../src/app/(admin)/settings/apps/page.tsx", () => ({ default: () => "Installed apps" }));
vi.mock("../../src/app/(admin)/settings/general/page.tsx", () => ({ default: () => "Store contact details" }));
vi.mock("../../src/components/editor-panel.tsx", () => ({ EditorPanel: ({ children, footer }: { children: unknown; footer: unknown }) => [children, footer] }));
vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch: read }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: session }));

beforeEach(() => {
  read.mockReset();
  session.mockResolvedValue({ principal: { role: "owner" } });
});

describe("store settings", () => {
  it("shows each inventory location's address and status without its contact phone", async () => {
    read.mockResolvedValue({ ok: true, data: { locations: [
      { id: "a", name: "East dock", isDefault: true, active: true, fulfillsOnlineOrders: true, address: { city: "Toronto", countryCode: "CA", phone: "private phone" } },
      { id: "b", name: "West dock", isDefault: false, active: false, fulfillsOnlineOrders: false, address: {} },
    ] } });
    const out = html(await LocationsPage());
    for (const value of ["East dock", "Toronto", "Default", "Active", "West dock", "Inactive"]) expect(out).toContain(value);
    expect(out).not.toContain("private phone");
  });

  it("lists each language once with its default and published state, with market names", async () => {
    read.mockResolvedValue({ ok: true, data: { markets: [
      { uuid: "a", version: 1, name: "Canada", enabled: true, webPresence: { defaultLocale: "FR", alternateLocales: ["EN"] } },
      { uuid: "b", version: 3, name: "Mexico", enabled: false, webPresence: { defaultLocale: "ES", alternateLocales: [] } },
    ] } });
    const out = html(await LanguagesPage());
    for (const value of ["French", "Default", "English", "Spanish", "Also shown", "Unpublished"]) expect(out).toContain(value);
    for (const value of ["Canada", "Mexico"]) expect(out).toContain(value);
    expect(out).not.toContain("Draft");
  });

  it("shows cursor navigation for /settings/locations", async () => {
    read.mockResolvedValue({ ok: true, data: { locations: [], pageInfo: { nextCursor: "next" } } });
    const out = html(await LocationsPage({ searchParams: Promise.resolve({ cursor: "current" }) }));
    expect(out).toContain('href="/settings/locations?cursor=next&amp;back=current"');
    expect(out).toContain('href="/settings/locations"');
    expect(read.mock.calls[0]?.[1]).toBe("/locations?first=20&after=current");
  });

  it("reads the languages table from the markets in pages of 50 and has no cursor links", async () => {
    read.mockResolvedValue({ ok: true, data: { markets: [], pageInfo: { nextCursor: "next" } } });
    const out = html(await LanguagesPage());
    expect(read.mock.calls[0]?.[1]).toBe("/markets?first=50");
    expect(read.mock.calls[1]?.[1]).toBe("/markets?first=50&after=next");
    expect(out).not.toContain("cursor=");
  });

  it("offers adding a language and can display older stored locale tags", async () => {
    read.mockResolvedValue({ ok: true, data: { markets: [{
      uuid: "a", version: 3, name: "Canada", enabled: true, webPresence: { defaultLocale: "zh-Hant-TW", alternateLocales: ["old_locale"] },
    }] } });
    const out = html(await LanguagesPage());
    expect(out).toContain("Chinese (Traditional, Taiwan)");
    expect(out).toContain("old_locale");
    expect(out).toContain("Add language");
  });

  it("shows the configured storefront address on the Online Store row", async () => {
    read.mockImplementation(async (_session: unknown, path: string) => path.startsWith("/channels")
      ? { ok: true, data: { channels: [{ id: null, handle: "online_store", name: "Online Store", kind: "online_store", enabled: true, autoPublish: true, builtIn: true, publishedProductCount: 3, feed: null }] } }
      : { ok: true, data: { primary: "store.example.com", domains: [] } });
    const out = html(await SalesChannelsPage());
    expect(out).toContain("store.example.com");
    expect(out).toContain("View domains");
    expect(out).toContain('href="/settings/sales-channels/preferences"');
  });

  it.each([
    ["https://cdn.example.com", "https://cdn.example.com"],
    ["http://images.example.com", "http://images.example.com"],
    ["http://127.0.0.1:4713", "/api"],
    ["", "/api"],
  ])("renders the social sharing image preview for origin '%s'", async (origin, previewOrigin) => {
    const path = "/media/12345678-abcd-4533-9123-123456789abc/23456789-abcd-4533-9123-123456789abc.png";
    read.mockResolvedValue({ ok: true, data: { settings: { "onlineStore.socialSharingImageUrl": origin + path } } });
    expect(html(await PreferencesPage())).toContain(">Cancel</button>");
    expect(html(await PreferencesPage())).toContain(`src="${previewOrigin}${path}"`);
  });

  it("links the privacy policy row to the policy and shows only its status", async () => {
    read.mockResolvedValue({ ok: true, data: { policies: [{ type: "PRIVACY_POLICY", bodyHtml: "<p>Private draft body</p>" }] } });
    const out = html(await CustomerPrivacyPage());
    const rows = out.split("</li>");
    const policy = rows.find((row) => row.includes(">Privacy policy<"));
    expect(policy).toContain("Published");
    expect(policy).not.toContain('href="/customers"');
    expect(policy).toContain('href="/settings/policies#policy-privacy_policy"');
    expect(rows.find((row) => row.includes(">Customer data requests<"))).toContain('href="/customers"');
    expect(out).not.toContain("Private draft body");
  });

  it("distinguishes a missing policy and storefront address from a failed read", async () => {
    read.mockResolvedValueOnce({ ok: true, data: { policies: [] } });
    read.mockResolvedValueOnce({ ok: true, data: {} });
    expect(html(await CustomerPrivacyPage())).toContain("Not published");
    read.mockReset();
    read.mockImplementation(async (_session: unknown, path: string) => path.startsWith("/channels")
      ? { ok: true, data: { channels: [{ id: null, handle: "online_store", name: "Online Store", kind: "online_store", enabled: true, autoPublish: true, builtIn: true, publishedProductCount: 3, feed: null }] } }
      : { ok: true, data: { primary: null, shopDomain: "api.example.com", domains: [] } });
    const out = html(await SalesChannelsPage());
    expect(out).toContain("Storefront domain not set");
    expect(out).not.toContain("api.example.com");
  });

  it("shows media storage readiness on the Media settings page", async () => {
    const base = {
      id: "media", group: "platform", title: "Media", hint: "", href: "/settings/archway/media",
      settings: { "media.storage": "vercel_blob" }, secrets: {}, destinations: {}, destinationFields: {}, sections: [],
    };
    read.mockResolvedValueOnce({
      ok: true,
      data: { ...base, status: { usesDeploymentDefault: false, storage: "vercel_blob", problem: "Media storage vercel_blob is chosen but media.blobToken is not set (docs/media.md)." } },
    });
    const bad = html(await PlatformSettingsPage({ params: Promise.resolve({ page: "media" }) }));
    expect(bad).toContain("Needs attention");
    expect(bad).toContain("media.blobToken is not set");

    read.mockResolvedValueOnce({
      ok: true,
      data: { ...base, status: { usesDeploymentDefault: false, storage: "vercel_blob", problem: null } },
    });
    const ok = html(await PlatformSettingsPage({ params: Promise.resolve({ page: "media" }) }));
    expect(ok).toContain("Ready");
    expect(ok).toContain("Uploads go to vercel_blob.");
  });

  for (const page of [LocationsPage, LanguagesPage, SalesChannelsPage, PreferencesPage, CustomerPrivacyPage]) {
    it(`reports a failed ${page.name} read`, async () => {
      read.mockResolvedValue({ ok: false, status: 503 });
      expect(html(await page())).toContain('role="alert"');
    });
    it(`denies an agent access to ${page.name} before reading shop data`, async () => {
      session.mockResolvedValue({ principal: { role: "agent" } });
      expect(html(await page())).toContain('role="alert"');
      expect(read).not.toHaveBeenCalled();
    });
  }
});

it("summarizes the current banner and opt-out page", async () => {
  read.mockResolvedValueOnce({ ok: true, data: { policies: [] } });
  read.mockResolvedValueOnce({ ok: true, data: { bannerEnabled: true, bannerRegions: ["CA"], optOutEnabled: true, optOutPageSlug: "choices" } });
  const out = html(await CustomerPrivacyPage());
  expect(out).toContain("Canada");
  expect(out).toMatch(/aria-checked="true"[^>]*aria-label="Show cookie banner on storefront"/);
  expect(out).toMatch(/aria-checked="true"[^>]*aria-label="Enable data sharing opt-out page"/);
  expect(out).toContain("/pages/choices");
});
