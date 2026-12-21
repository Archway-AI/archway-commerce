import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Billing from "../../src/app/(admin)/settings/billing/page.tsx";
import Organization from "../../src/app/(admin)/settings/organization/page.tsx";
import PartnerBilling from "../../src/app/(admin)/settings/partner-billing/page.tsx";
import Payouts from "../../src/app/(admin)/settings/payouts/page.tsx";
import Plan from "../../src/app/(admin)/settings/plan/page.tsx";
import { requireServerSession } from "../../src/lib/principal.ts";
import type { SessionData } from "../../src/lib/session.ts";

vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: vi.fn() }));

const session: SessionData = {
  principal: {
    id: "owner", name: "Store owner", kind: "person", role: "owner", orgId: "org-1",
    orgName: "Former store name", organizationName: "Harbor Group", currency: "CAD",
  },
  key: "fixture", exp: 1800000000, sid: "fixture-session-id-0001",
};

beforeEach(() => { vi.mocked(requireServerSession).mockResolvedValue(session); });
afterEach(() => { vi.unstubAllGlobals(); });

it("shows the scoped organization and store, and links to the store settings", async () => {
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/org-1/shop")) return Response.json({ name: "Harbor Goods", email: "private@example.test" });
    if (url.endsWith("/org-1/domains?view=summary")) return Response.json({ shopDomain: "harbor.example", primary: "retail.example" });
    throw Error("unexpected request");
  });
  const html = renderToStaticMarkup(await Organization());
  for (const text of ["Harbor Group", "Harbor Goods", "harbor.example", 'href="/settings/general"']) expect(html).toContain(text);
  expect(html).not.toContain("private@example.test");
  expect(html).not.toContain("Former store name");
});

it("reports a failed store lookup without inventing an empty store list", async () => {
  vi.stubGlobal("fetch", async () => Response.json({}, { status: 503 }));
  const html = renderToStaticMarkup(await Organization());
  expect(html).toContain('role="alert"');
  expect(html).toContain("Harbor Group");
});

it("loads the organization name for an owner with an older session", async () => {
  const { organizationName, ...principal } = session.principal;
  vi.mocked(requireServerSession).mockResolvedValue({ ...session, principal });
  vi.stubGlobal("fetch", async (url: URL | string) => {
    if (new URL(url).pathname === "/admin/v1/me") {
      return Response.json({ id: "owner", role: "owner", orgId: "org-1", org: { name: organizationName, shopName: "Harbor Goods" } });
    }
    if (String(url).endsWith("/shop")) return Response.json({ name: "Harbor Goods" });
    return Response.json({ shopDomain: null });
  });
  const html = renderToStaticMarkup(await Organization());
  expect(html).toContain("Harbor Group");
  expect(html).not.toContain("Former store name");
});

it.each([
  ["Next payout", Payouts],
  ["Partner expenses", PartnerBilling],
  ["Plan details", Plan],
  ["Current billing cycle", Billing],
] as const)("shows %s as unavailable without a payment action", async (section, page) => {
  const html = renderToStaticMarkup(await page());
  expect(html).toContain(section);
  expect(html).toMatch(/not available yet/i);
  expect(html).not.toMatch(/<(?:button|form|input)\b/);
});
