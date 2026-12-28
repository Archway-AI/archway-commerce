import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "../../src/app/api/admin/[...path]/route.ts";
import { financeExportHref } from "../../src/lib/export.ts";
import { breadcrumbsForPath, navForRole } from "../../src/lib/nav.ts";

vi.mock("../../src/lib/principal.ts", () => ({
  getServerSession: async () => ({ key: "test-key", principal: { orgId: "fixture-org" } }),
  routeSession: async () => ({ key: "test-key", principal: { orgId: "fixture-org" } }),
}));

afterEach(() => vi.unstubAllGlobals());

const ids = (role: "owner" | "staff" | "agent", scopes?: string[]) => navForRole(role, scopes).flatMap((g) => g.items.flatMap((i) => [i.id, ...(i.children ?? []).map((c) => c.id)]));

describe("Finance in the sidebar", () => {
  it("shows an owner Finance with its three detail tabs", () => {
    const finance = navForRole("owner")[0]!.items.find((i) => i.id === "finance");
    expect(finance?.children?.map((c) => c.label)).toEqual(["Payouts", "Transactions", "Chargebacks"]);
    expect(finance?.children?.[0]?.href).toBe("/finance/payouts");
  });
  it("hides it from staff and agents until /me reports the finance scope", () => {
    expect(ids("staff")).not.toContain("finance");
    expect(ids("agent")).not.toContain("finance");
    expect(ids("staff", [])).not.toContain("finance");
    expect(ids("staff", ["customer_pii"])).not.toContain("finance");
    expect(ids("staff", ["finance"])).toContain("finance");
    expect(ids("agent", ["finance"])).toContain("finance");
  });
  it("names the finance pages in the breadcrumb", () => {
    expect(breadcrumbsForPath("/finance/disputes").map((c) => c.label)).toEqual(["Home", "Finance", "Chargebacks and inquiries"]);
    expect(breadcrumbsForPath("/finance/payouts/7").at(-1)?.label).toBe("7");
  });
});

describe("finance CSV links and the proxy", () => {
  it("keeps the list's filters and drops paging", () => {
    expect(financeExportHref("payouts/export.csv", { status: "PAID", from: "2026-11-01", cursor: "c" })).toBe("/api/admin/finance/payouts/export.csv?status=PAID&from=2026-11-01");
    expect(financeExportHref("payouts/7/transactions.csv")).toBe("/api/admin/finance/payouts/7/transactions.csv");
  });

  const get = (path: string[]) => GET(new Request(`https://admin.example.test/api/admin/${path.join("/")}`), { params: Promise.resolve({ path }) });

  it("streams the two finance CSVs with the engine's headers", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      seen.push(url);
      return new Response("a,b\n", { headers: { "content-type": "text/csv", "content-disposition": "attachment; filename=payouts.csv" } });
    }));
    for (const path of [["finance", "payouts", "export.csv"], ["finance", "payouts", "7", "transactions.csv"]]) {
      const res = await get(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/csv");
      expect(await res.text()).toBe("a,b\n");
    }
    expect(seen.map((u) => new URL(u).pathname)).toEqual([
      "/admin/v1/orgs/fixture-org/finance/payouts/export.csv",
      "/admin/v1/orgs/fixture-org/finance/payouts/7/transactions.csv",
    ]);
  });

  it("refuses every other finance path: the pages read the engine on the server", async () => {
    vi.stubGlobal("fetch", vi.fn());
    for (const path of [["finance", "summary"], ["finance", "payouts"], ["finance", "disputes", "export.csv"]]) {
      expect((await get(path)).status).toBe(403);
    }
  });
});
