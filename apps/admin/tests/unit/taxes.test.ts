import { describe, expect, it } from "vitest";
import { breadcrumbsForPath, commandsForRole } from "../../src/lib/nav.ts";
import {
  CA_PROVINCES,
  CA_REGISTRATION_HELP,
  TAX_COUNTRIES,
  US_STATES,
  collectingBadge,
  formatEffectiveDate,
  formatRegionName,
  formatRegistrationType,
  getCountryConfig,
  getRegistrationSubdivisions,
  getSubdivisionsForCountry,
  registrationStateFor,
} from "../../src/app/(admin)/settings/taxes/regions-data.ts";

describe("tax regions domain helpers", () => {
  it("contains all 50 US states plus DC and all 13 Canadian provinces/territories", () => {
    expect(US_STATES).toHaveLength(51);
    expect(US_STATES.some((s) => s.code === "DC" && s.name === "District of Columbia")).toBe(true);
    expect(CA_PROVINCES).toHaveLength(13);
    expect(CA_PROVINCES.some((p) => p.code === "BC" && p.name === "British Columbia")).toBe(true);
    expect(TAX_COUNTRIES.some((c) => c.code === "US" && c.stateMode === "required")).toBe(true);
    expect(TAX_COUNTRIES.some((c) => c.code === "CA" && c.stateMode === "optional")).toBe(true);
  });

  it("formats region names cleanly for countries and subdivisions", () => {
    expect(formatRegionName("US", "CA")).toBe("United States, California");
    expect(formatRegionName("us", "ny")).toBe("United States, New York");
    expect(formatRegionName("CA", null)).toBe("Canada");
    expect(formatRegionName("CA", "BC")).toBe("Canada, British Columbia");
    expect(formatRegionName("DE", null)).toBe("Germany");
    expect(formatRegionName("GB", null)).toBe("United Kingdom");
    expect(formatRegionName("ZZ", "XX")).toBe("ZZ, XX");
  });

  it("formats registration types into plain merchant labels", () => {
    expect(formatRegistrationType("state_sales_tax")).toBe("State sales tax");
    expect(formatRegistrationType("simplified")).toBe("Simplified GST/HST");
    expect(formatRegistrationType("province_standard")).toBe("Provincial sales tax");
    expect(formatRegistrationType("standard")).toBe("Standard");
    expect(formatRegistrationType("oss_union")).toBe("EU OSS (Union)");
    expect(formatRegistrationType("oss_non_union")).toBe("EU OSS (Non-Union)");
    expect(formatRegistrationType("ioss")).toBe("IOSS");
    expect(formatRegistrationType(null)).toBe("Standard");
    expect(formatRegistrationType("custom_tax_scheme")).toBe("Custom tax scheme");
  });

  it("maps registration statuses to collecting badge label and tone", () => {
    expect(collectingBadge("active")).toEqual({ label: "Collecting", tone: "success" });
    expect(collectingBadge("scheduled")).toEqual({ label: "Scheduled", tone: "info" });
    expect(collectingBadge("expired")).toEqual({ label: "Not collecting", tone: "neutral" });
    expect(collectingBadge("unknown")).toEqual({ label: "Not collecting", tone: "neutral" });
  });

  it("formats effective unix timestamps as relative or short calendar dates", () => {
    const nowMs = Date.UTC(2026, 11, 7, 15, 0, 0);
    const todaySec = Math.floor(Date.UTC(2026, 11, 7, 9, 0, 0) / 1000);
    const yesterdaySec = Math.floor(Date.UTC(2026, 11, 6, 12, 0, 0) / 1000);
    const olderSec = Math.floor(Date.UTC(2026, 10, 7, 12, 0, 0) / 1000);

    expect(formatEffectiveDate(todaySec, nowMs)).toBe("Today");
    expect(formatEffectiveDate(yesterdaySec, nowMs)).toBe("Yesterday");
    const formatted = formatEffectiveDate(olderSec, nowMs);
    expect(formatted).toBe("Nov 7, 2026");
    expect(formatted).not.toContain("T");
    expect(formatted).not.toContain("Z");
  });

  it("returns country configs and subdivisions for US and CA", () => {
    expect(getCountryConfig("us")?.name).toBe("United States");
    expect(getSubdivisionsForCountry("US")).toHaveLength(51);
    expect(getSubdivisionsForCountry("CA")).toHaveLength(13);
    expect(getSubdivisionsForCountry("GB")).toEqual([]);
  });

  it("offers only the provinces with their own sales tax for a Canadian provincial registration", () => {
    expect(getRegistrationSubdivisions("CA", "province_standard").map((p) => p.code)).toEqual(["BC", "MB", "SK", "QC"]);
    expect(getRegistrationSubdivisions(" ca ", "province_standard")).toHaveLength(4);
    expect(getRegistrationSubdivisions("CA", "standard")).toHaveLength(13);
    expect(getRegistrationSubdivisions("US", "state_sales_tax")).toHaveLength(51);
  });

  it("replaces a province the registration type does not offer", () => {
    for (const code of ["ON", "NS", "NB", "NL", "PE", "AB", "NT", "NU", "YT"]) expect(registrationStateFor("CA", "province_standard", code)).toBe("BC");
    expect(registrationStateFor("CA", "province_standard", "QC")).toBe("QC");
    expect(registrationStateFor("DE", "standard")).toBe("");
  });

  it("explains which Canadian registration covers which tax", () => {
    for (const name of ["Ontario", "Nova Scotia", "New Brunswick", "Newfoundland and Labrador", "Prince Edward Island", "British Columbia", "Manitoba", "Saskatchewan", "Quebec"]) {
      expect(CA_REGISTRATION_HELP).toContain(name);
    }
  });

  it("wires Taxes and duties into breadcrumbs and role commands", () => {
    expect(breadcrumbsForPath("/settings/taxes")).toEqual([
      { label: "Home", href: "/" },
      { label: "Settings", href: "/settings" },
      { label: "Taxes and duties" },
    ]);

    const ownerTaxCmd = commandsForRole("owner").find((c) => c.id === "cmd-tax-settings");
    expect(ownerTaxCmd).toEqual({
      id: "cmd-tax-settings",
      label: "Taxes and duties",
      href: "/settings/taxes",
      group: "Operations",
    });
  });
});
