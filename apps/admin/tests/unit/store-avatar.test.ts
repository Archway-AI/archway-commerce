import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { StoreAvatar, storeInitials } from "../../src/components/store-avatar.tsx";

describe("StoreAvatar and storeInitials", () => {
  it("strips parenthetical suffixes and punctuation before computing initials", () => {
    expect(storeInitials("Storybook Press (Shadow)")).toBe("SP");
    expect(storeInitials("Storybook (Shadow)")).toBe("ST");
    expect(storeInitials("Fieldwork Goods")).toBe("FG");
    expect(storeInitials("Northwind & Co. (Staging)")).toBe("NC");
    expect(storeInitials("\"Quoted\" Store")).toBe("QS");
    expect(storeInitials("(Shadow)")).toBe("SH");
    expect(storeInitials("   ")).toBe("?");
    expect(storeInitials("---")).toBe("?");
  });

  it("renders cleaned initials inside StoreAvatar", () => {
    const html = renderToStaticMarkup(createElement(StoreAvatar, { name: "Storybook Press (Shadow)" }));
    expect(html).toContain(">SP<");
    expect(html).not.toContain("S(");
  });
});

describe("programmatic heading focus ring suppression", () => {
  it("defines an unlayered h1[tabindex=\"-1\"] focus suppression rule after @archwayai/ui/shell.css", () => {
    const globalsPath = path.resolve(import.meta.dirname, "../../src/app/globals.css");
    const css = readFileSync(globalsPath, "utf8");
    const shellImport = css.indexOf('@import "@archwayai/ui/shell.css";');
    const layerBase = css.indexOf("@layer base");
    const ruleStart = css.indexOf('h1[tabindex="-1"]:focus');
    expect(shellImport).toBeGreaterThan(-1);
    expect(ruleStart).toBeGreaterThan(shellImport);
    expect(ruleStart).toBeLessThan(layerBase);
    const ruleBlock = css.slice(ruleStart, css.indexOf("}", ruleStart) + 1);
    expect(ruleBlock).toContain('h1[tabindex="-1"]:focus-visible');
    expect(ruleBlock).toContain("outline: none;");
    expect(ruleBlock).toContain("box-shadow: none;");
  });
});
