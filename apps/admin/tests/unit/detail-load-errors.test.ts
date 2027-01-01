import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import ProductPage from "../../src/app/(admin)/products/[id]/page.tsx";
import CustomerPage from "../../src/app/(admin)/customers/[id]/page.tsx";
import AppPage from "../../src/app/(admin)/settings/apps/[id]/page.tsx";
import AnalyticsPage from "../../src/app/(admin)/analytics/page.tsx";

const read = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch: read }));
vi.mock("../../src/lib/principal.ts", () => ({
  requireServerSession: async () => ({ principal: { role: "owner", currency: "USD", timezone: "America/Chicago" } }),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  notFound: () => { throw new Error("not found"); },
}));

const props = { params: Promise.resolve({ id: "42" }), searchParams: Promise.resolve({}) };
for (const [name, page] of [["Product", ProductPage], ["Customer", CustomerPage], ["App", AppPage]] as const) {
  it(`${name} returns a missing page for a missing record`, async () => {
    read.mockResolvedValue({ ok: false, status: 404, error: "missing" });
    await expect(page(props)).rejects.toThrow("not found");
  });

  it(`${name} shows a recoverable alert on an engine outage`, async () => {
    read.mockResolvedValue({ ok: false, status: 503, error: "internal details" });
    const html = renderToStaticMarkup(await page(props));
    expect(html).toContain('role="alert"');
    expect(html).toContain("Reload the page");
    expect(html).not.toContain("internal details");
  });
}

it("requests analytics for the selected dates in the shop timezone", async () => {
  read.mockClear().mockResolvedValue({ ok: false, status: 503, error: "unavailable" });
  await AnalyticsPage({ searchParams: Promise.resolve({ preset: "custom", from: "2026-03-08", to: "2026-03-10" }) });
  expect(read.mock.calls.some(([, url]) => url === "/shop")).toBe(false);
  const path = read.mock.calls.find(([, url]) => url.startsWith("/reports/overview?"))?.[1];
  expect(Object.fromEntries(new URL(path, "https://shop.example").searchParams)).toMatchObject({
    timezone: "America/Chicago", from: "2026-03-08", to: "2026-03-10",
  });
});
