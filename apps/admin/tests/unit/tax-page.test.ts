import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import TaxesPage from "../../src/app/(admin)/settings/taxes/page.tsx";

let unknownMarkets = false;
vi.mock("next/navigation", () => ({ useRouter: () => ({}), usePathname: () => "/settings/taxes", useSearchParams: () => new URLSearchParams() }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: async () => ({ principal: { role: "owner" } }) }));
vi.mock("../../src/lib/engine.ts", () => ({
  engineOrgFetch: async (_session: unknown, path: string) => {
    if (path === "/tax") return { ok: true, data: { taxMode: "none" } };
    if (path === "/tax/origin") return { ok: true, data: { configured: true, origin: null } };
    if (path === "/markets" && unknownMarkets) return { ok: false };
    if (path === "/markets") return { ok: true, data: { markets: [
      { name: "Canada", enabled: true, priceInclusions: { taxPricingStrategy: "ADD_TAXES_AT_CHECKOUT" } },
    ] } };
    return { ok: false };
  },
}));

test("Taxes shows tax added at checkout outside the market details", async () => {
  const html = renderToStaticMarkup(await TaxesPage());
  expect(html.split(">More<")[0]).toMatch(/href="\/markets"[^>]*><span><span[^>]*>Tax added at checkout<\/span>.*This is set for each market.*Markets/);
  expect(html).toContain("Tax on prices");
  expect(html).not.toContain("Prices include tax");
});

test("unknown markets keep the price label and the service shows Off once", async () => {
  unknownMarkets = true;
  const html = renderToStaticMarkup(await TaxesPage()).split(">More<")[0]!;
  expect(html).toContain("Tax on prices");
  expect(html.match(/>Off</g)).toHaveLength(1);
});
