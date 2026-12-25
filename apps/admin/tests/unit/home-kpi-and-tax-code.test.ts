import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import HomePage from "../../src/app/(admin)/page.tsx";
import { TaxShippingCard } from "../../src/app/(admin)/products/[id]/tax-shipping-card.tsx";
import { homeReportDays } from "../../src/lib/home-range.ts";
import { taxCodePayload, taxCodeProblem } from "../../src/lib/inv/tax-code.ts";

const { read, session, zone } = vi.hoisted(() => ({ read: vi.fn(), session: vi.fn(), zone: { tz: "UTC" } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }), usePathname: () => "/" }));
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch: read }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: session }));
vi.mock("../../src/lib/shop-timezone.ts", () => ({ getShopTimezone: async () => zone.tz }));

const order = (n: number) => ({ id: `o${n}`, number: n, email: "a@b.co", lineCount: 1, financialStatus: "paid", currency: "USD", totals: { totalMinor: "1000" } });

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The /reports/overview query the Home page sent. */
async function overviewQuery(range?: string): Promise<URLSearchParams> {
  read.mockClear();
  html(await HomePage({ searchParams: Promise.resolve(range ? { range } : {}) }));
  const path = read.mock.calls.map((c) => c[1] as string).find((p) => p.startsWith("/reports/overview?"));
  expect(path).toBeDefined();
  return new URLSearchParams(path!.slice("/reports/overview?".length));
}

beforeEach(() => {
  zone.tz = "UTC";
  read.mockReset();
  session.mockResolvedValue({ principal: { role: "owner", currency: "USD", orgName: "Shop", name: "Ada" } });
  read.mockImplementation(async (_s: unknown, path: string) => {
    if (path.startsWith("/reports/overview")) return { ok: true, data: { currency: "USD", metrics: { total_sales: 2_500_000, orders: 250 } } };
    if (path.startsWith("/orders")) return { ok: true, data: { orders: Array.from({ length: path.includes("limit=6") ? 6 : 100 }, (_, i) => order(i + 1)) } };
    if (path.startsWith("/approvals")) return { ok: true, data: { approvals: [] } };
    if (path.startsWith("/metrics")) return { ok: true, data: { metrics: [] } };
    return { ok: false, error: "unexpected", status: 404 };
  });
});

describe("Home KPIs", () => {
  it("reads total sales and orders from /reports/overview, not a 100-order page", async () => {
    const out = html(await HomePage({ searchParams: Promise.resolve({}) }));
    const paths = read.mock.calls.map((c) => c[1] as string);
    const overview = paths.find((p) => p.startsWith("/reports/overview"));
    expect(overview).toMatch(/compare=none/);
    expect(overview).toMatch(/interval=day/);
    expect(overview).toMatch(/from=/);
    expect(paths).toContain("/orders?limit=6");
    expect(paths.some((p) => p.startsWith("/orders?limit=100"))).toBe(false);
    expect(out).toContain("$25,000.00");
    expect(out).toMatch(/Orders<\/[^>]+>.*?>250</s);
    expect(out).not.toMatch(/>100</);
  });

  it("sends from and to as YYYY-MM-DD calendar days with no comparison, bucketed by day", async () => {
    for (const range of [undefined, "today", "7d", "30d", "90d"]) {
      const q = await overviewQuery(range);
      expect(q.get("from")).toMatch(DAY);
      expect(q.get("to")).toMatch(DAY);
      expect(q.get("timezone")).toBe("UTC");
      expect(q.get("compare")).toBe("none");
      expect(q.get("interval")).toBe("day");
    }
  });

  it("counts the days in the shop's zone and shows the same days in the nav", async () => {
    zone.tz = "Pacific/Kiritimati";
    const q = await overviewQuery("7d");
    const want = homeReportDays("7d", new Date(), "Pacific/Kiritimati");
    expect(q.get("timezone")).toBe("Pacific/Kiritimati");
    expect({ from: q.get("from"), to: q.get("to") }).toEqual(want);
  });
});

describe("homeReportDays", () => {
  const NOW = new Date("2026-12-06T23:30:00Z");
  it("ends today in the shop's zone and counts the preset days inclusively", () => {
    expect(homeReportDays("today", NOW, "UTC")).toEqual({ from: "2026-12-06", to: "2026-12-06" });
    expect(homeReportDays("7d", NOW, "UTC")).toEqual({ from: "2026-11-30", to: "2026-12-06" });
    expect(homeReportDays("30d", NOW, "UTC")).toEqual({ from: "2026-11-07", to: "2026-12-06" });
    expect(homeReportDays("today", NOW, "Pacific/Auckland")).toEqual({ from: "2026-12-07", to: "2026-12-07" });
    expect(homeReportDays("today", NOW, "America/Los_Angeles")).toEqual({ from: "2026-12-06", to: "2026-12-06" });
    expect(homeReportDays("7d", NOW, "Pacific/Kiritimati")).toEqual({ from: "2026-12-01", to: "2026-12-07" });
  });
});

function findAll(node: ReactNode, test: (el: ReactElement<Record<string, unknown>>) => boolean, out: ReactElement<Record<string, unknown>>[] = []) {
  if (Array.isArray(node)) node.forEach((n) => findAll(n, test, out));
  else if (isValidElement(node)) {
    const el = node as ReactElement<Record<string, unknown>>;
    if (test(el)) out.push(el);
    findAll(el.props.children as ReactNode, test, out);
  }
  return out;
}

describe("Tax code", () => {
  const card = (taxCode: string, onTaxCode = vi.fn()) =>
    TaxShippingCard({ variants: [], drafts: {}, isGiftCard: false, onGiftCard: vi.fn(), taxCode, onTaxCode, onChange: vi.fn() });

  it("renders the Tax code input with help text", () => {
    const out = html(card("txcd_99999999"));
    expect(out).toContain("Tax code");
    expect(out).toContain('value="txcd_99999999"');
    expect(out).toContain("Leave empty to use the provider");
    expect(out).toContain("P0000000");
    expect(out).not.toContain('role="alert"');
  });

  it("calls onTaxCode when the input changes", () => {
    const onTaxCode = vi.fn();
    const [field] = findAll(card("", onTaxCode), (el) => el.props.id === "product-tax-code" && el.type === "input");
    (field?.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: "P0000000" } });
    expect(onTaxCode).toHaveBeenCalledWith("P0000000");
  });

  it("shows an inline error for an invalid code", () => {
    expect(html(card("bad code!"))).toContain('role="alert"');
  });

  it("builds the save value: trimmed, or null when emptied", () => {
    expect(taxCodePayload("  txcd_99999999 ")).toBe("txcd_99999999");
    expect(taxCodePayload("   ")).toBeNull();
    expect(taxCodePayload("")).toBeNull();
    expect(taxCodePayload(null)).toBeNull();
  });

  it("accepts the documented formats and rejects the rest", () => {
    for (const ok of ["txcd_99999999", "P0000000", "PC040100", " a.b:c-d_1 ", ""]) expect(taxCodeProblem(ok)).toBeNull();
    for (const bad of ["has space", "x".repeat(65), "semi;colon"]) expect(taxCodeProblem(bad)).not.toBeNull();
  });
});
