import { createElement } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  PRIVACY_DEFAULTS,
  bannerPreviewColors,
  normalizePrivacySettings,
  privacyPatch,
  summarizeRegions,
  toggleRegion,
  validatePrivacyDraft,
} from "../../src/lib/privacy-settings.ts";
import { PrivacySettingsClient } from "../../src/app/(admin)/settings/customer-privacy/privacy-settings-client.tsx";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

describe("privacy settings helpers", () => {
  it("normalizes partial payloads with defaults", () => {
    const normalized = normalizePrivacySettings({ bannerEnabled: true, bannerRegions: ["UK", "EEA"] });
    expect(normalized.bannerEnabled).toBe(true);
    expect(normalized.bannerRegions).toEqual(["EEA", "UK"]);
    expect(normalized.checkoutEmailMarketingEnabled).toBe(true);
    expect(normalized.optOutPageSlug).toBe("do-not-sell");
  });

  it("summarizes and toggles region lists cleanly", () => {
    expect(summarizeRegions([])).toBe("No regions selected");
    expect(summarizeRegions(["ALL"])).toBe("All regions");
    expect(summarizeRegions(["EEA", "UK"])).toContain("United Kingdom");
    expect(summarizeRegions(["EEA", "UK", "CA"])).toContain("+1 more");

    expect(toggleRegion(["EEA"], "ALL")).toEqual(["ALL"]);
    expect(toggleRegion(["ALL"], "US_CA")).toEqual(["US_CA"]);
    expect(toggleRegion(["EEA", "UK"], "UK")).toEqual(["EEA"]);
  });

  it("computes preview colors for light, dark, and custom themes", () => {
    expect(bannerPreviewColors({ ...PRIVACY_DEFAULTS, bannerTheme: "light" }).bg).toBe("#ffffff");
    expect(bannerPreviewColors({ ...PRIVACY_DEFAULTS, bannerTheme: "dark" }).bg).toBe("#111827");
    const customLight = bannerPreviewColors({
      bannerTheme: "custom",
      bannerBgHex: "#fafafa",
      bannerTextHex: "#101010",
      bannerButtonHex: "#facc15",
    });
    expect(customLight.buttonText).toBe("#111827");
    const customDark = bannerPreviewColors({
      bannerTheme: "custom",
      bannerBgHex: "#fafafa",
      bannerTextHex: "#101010",
      bannerButtonHex: "#1d4ed8",
    });
    expect(customDark.buttonText).toBe("#ffffff");
  });

  it("validates custom hex colors and slug format", () => {
    const bad = validatePrivacyDraft({
      ...PRIVACY_DEFAULTS,
      bannerTheme: "custom",
      bannerBgHex: "not-a-hex",
      optOutPageSlug: "Invalid Slug!",
    });
    expect(bad.bannerBgHex).toBeTruthy();
    expect(bad.optOutPageSlug).toBeTruthy();
    expect(Object.keys(validatePrivacyDraft(PRIVACY_DEFAULTS))).toEqual([]);
  });

  it("produces minimal patches with expectedVersion", () => {
    expect(privacyPatch(PRIVACY_DEFAULTS, PRIVACY_DEFAULTS)).toBeNull();
    const patch = privacyPatch(PRIVACY_DEFAULTS, {
      ...PRIVACY_DEFAULTS,
      bannerEnabled: true,
      checkoutEmailMarketingEnabled: false,
      optOutPageSlug: " privacy-choices ",
    });
    expect(patch).toEqual({
      bannerEnabled: true,
      checkoutEmailMarketingEnabled: false,
      optOutPageSlug: "privacy-choices",
      expectedVersion: 1,
    });
  });

  it("renders cookie banner, opt-out page, and checkout marketing controls with live preview", () => {
    const out = html(
      createElement(PrivacySettingsClient, {
        initial: { ...PRIVACY_DEFAULTS, bannerEnabled: true, optOutEnabled: true },
        policyPublished: true,
        readOnly: false,
      }),
    );
    expect(out).toContain("Cookie banner");
    expect(out).toContain("Page address");
    expect(out).toContain("Background color picker");
    expect(out).toContain('aria-label="Regions"');
    expect(out).not.toContain("<details");
    expect(out).toContain("Data sharing opt-out page");
    expect(out).toContain("Show email marketing sign-up checkbox at checkout");
    expect(out).toContain('data-testid="cookie-banner-preview"');
    expect(out).not.toContain("Not available yet");
  });
});
