import DomainsPage from "../../src/app/(admin)/settings/domains/page.tsx";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import DomainPage from "../../src/app/(admin)/settings/domains/[host]/page.tsx";

vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: async () => ({ principal: { role: "owner" } }) }));
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch: async () => ({ ok: true, data: {
  shopDomain: "store.example.org",
  domains: [{ host: "pending.example.org", records: [{ type: "CNAME", name: "pending.example.org", value: "target.example.org" }], removable: true, verified: false, challenge: { type: "TXT", name: "proof.example.org", value: "proof" } }, { host: "shop.example.org", records: [], primary: true, verified: true, verifiedAt: "2025-01-01T00:00:00Z", removable: false }],
} }) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({}), usePathname: () => "/settings/domains/shop.example.org" }));

it("shows the verification time only for the requested domain", async () => {
  const view = async (host: string) => renderToStaticMarkup(await DomainPage({ params: Promise.resolve({ host }) }));
  expect(await view("shop.example.org")).toContain("01 Jan 2025");
  expect(await view("other.example.org")).toContain("no longer listed");
});

it("separates the permanent address and opens only the selected DNS proof", async () => {
  const list = renderToStaticMarkup(await DomainsPage());
  expect(list).toMatch(/pending.example.org.*Store address.*Your store is always reachable here.*store.example.org/s);
  const html = renderToStaticMarkup(await DomainPage({ params: Promise.resolve({ host: "pending.example.org" }) }));
  expect(html).toMatch(/Copy CNAME value.*Copy TXT value.*Not known.*Starts after the records are found.*For developers.*Check DNS/s);
  expect(html).not.toContain("Check all domains");
  expect(html).not.toContain("Add this TXT record");
});
