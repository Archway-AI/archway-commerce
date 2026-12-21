import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AppsTable } from "../../src/app/(admin)/settings/apps/apps-table.tsx";
import { buildRows, marketCount, pickerOptions, webPresenceAfter, type MarketLanguages } from "../../src/app/(admin)/settings/languages/languages-model.ts";

const market = (over: Partial<MarketLanguages> = {}): MarketLanguages => ({
  uuid: "m1", version: 1, name: "Canada", enabled: true, primary: true, defaultLocale: "EN", alternateLocales: ["FR"], ...over,
});

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));

describe("the Languages table is one row per language across markets", () => {
  it("puts the store's default language first and counts the markets of each language", () => {
    const rows = buildRows([
      market(),
      market({ uuid: "m2", name: "Mexico", enabled: false, primary: false, defaultLocale: "ES", alternateLocales: ["EN"] }),
    ]);
    expect(rows.map((r) => [r.name, r.isDefault, r.published, r.markets.length])).toEqual([
      ["English", true, true, 2],
      ["French", false, true, 1],
      ["Spanish", false, false, 1],
    ]);
  });

  it("lists the primary market's language first when markets arrive in id order and the primary market is not the first one", () => {
    const rows = buildRows([
      market({ uuid: "a-mexico", name: "Mexico", primary: false, defaultLocale: "ES", alternateLocales: ["EN"] }),
      market({ uuid: "b-germany", name: "Germany", primary: false, defaultLocale: "DE", alternateLocales: [] }),
      market({ uuid: "c-canada" }),
    ]);
    expect(rows.map((r) => [r.name, r.isDefault])).toEqual([["English", true], ["French", false], ["German", false], ["Spanish", false]]);
  });

  it("flags a language as the default of a market, so it cannot be removed", () => {
    const [english] = buildRows([market()]);
    expect(english?.markets).toEqual([{ uuid: "m1", name: "Canada", isDefault: true }]);
  });

  it("takes the first market's default when no market is primary, and nothing when there are no markets", () => {
    expect(buildRows([market({ primary: false, defaultLocale: "FR", alternateLocales: [] })])[0]?.isDefault).toBe(true);
    expect(buildRows([])).toEqual([]);
  });

  it("names a language it does not know by its code", () => {
    expect(buildRows([market({ alternateLocales: ["XX1"] })].map((m) => ({ ...m })))[1]?.name).toBe("XX1");
  });
});

describe("adding and dropping a language changes only the alternates", () => {
  it("adds, drops and leaves the default alone", () => {
    expect(webPresenceAfter(market(), "ES", true)).toEqual({ defaultLocale: "EN", alternateLocales: ["FR", "ES"] });
    expect(webPresenceAfter(market(), "FR", false)).toEqual({ defaultLocale: "EN", alternateLocales: [] });
    expect(webPresenceAfter(market(), "EN", false)).toBeNull();
    expect(webPresenceAfter(market(), "EN", true)).toBeNull();
  });
  it("returns nothing when the market already is as wanted", () => {
    expect(webPresenceAfter(market(), "FR", true)).toBeNull();
    expect(webPresenceAfter(market(), "DE", false)).toBeNull();
  });
});

describe("the language picker", () => {
  it("leaves out languages already on the page and lists the rest by name", () => {
    const options = pickerOptions(new Set(["EN", "FR"]));
    expect(options.some((o) => o.value === "EN" || o.value === "FR")).toBe(false);
    expect(options.find((o) => o.value === "ES")?.label).toBe("Spanish");
    const labels = options.map((o) => o.label);
    expect(labels).toEqual([...labels].sort((a, b) => a.localeCompare(b)));
  });
  it("says 1 market and 2 markets", () => {
    expect([marketCount(1), marketCount(2)]).toEqual(["1 market", "2 markets"]);
  });
});

describe("the apps table renders one row per app with a row menu", () => {
  it("shows the app, who made it, when it was installed, and a menu button per row", () => {
    const out = renderToStaticMarkup(createElement(AppsTable, { rows: [
      { id: "1", title: "Stock sync", href: "/settings/apps/1", byline: "Custom app by Acme", detail: "Installed Dec 3", accessChanged: true, canUninstall: true },
    ] }));
    for (const text of ["App", "Stock sync", "Custom app by Acme", "Installed Dec 3", "Access changed", "More actions for Stock sync"]) expect(out).toContain(text);
    expect(out).not.toContain("permission");
  });
});
