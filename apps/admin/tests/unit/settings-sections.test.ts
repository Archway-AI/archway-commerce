import { describe, expect, it } from "vitest";
import { isSettingsSection, SETTINGS_SECTIONS, unknownSettingsSection } from "../../src/lib/settings-sections.ts";

const unknown = (query: string) => unknownSettingsSection(new URLSearchParams(query));

describe("unknownSettingsSection", () => {
  it("accepts no section, an empty one, and every listed one", () => {
    expect(unknown("")).toBe(false);
    expect(unknown("section=")).toBe(false);
    expect(unknown("selected=payments")).toBe(false);
    for (const section of SETTINGS_SECTIONS) expect(unknown(`section=${section}`), section).toBe(false);
  });
  it("refuses a value that is not listed, whatever its case or spacing", () => {
    for (const query of ["section=bogus", "section=Shipping", "section=shipping%20", "section=brand", "section=__proto__", "section=toString"]) {
      expect(unknown(query), query).toBe(true);
    }
  });
  it("refuses more than one value, as the page does", () => {
    expect(unknown("section=shipping&section=shipping")).toBe(true);
    expect(unknown("section=&section=")).toBe(true);
  });
});

describe("isSettingsSection", () => {
  it("is false for anything that is not one listed string", () => {
    expect(isSettingsSection(undefined)).toBe(false);
    expect(isSettingsSection(["shipping"])).toBe(false);
    expect(isSettingsSection("constructor")).toBe(false);
  });
});
