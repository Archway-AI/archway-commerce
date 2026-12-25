import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DomainManager, hostInput } from "../../src/app/(admin)/settings/domains/domain-manager.tsx";
import type { DomainsView } from "../../src/lib/settings-types.ts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

type Row = DomainsView["domains"][number];
const row = (over: Partial<Row>): Row => ({
  host: "shop.example.com", primary: false, status: "awaiting_verification", verified: false, records: [{ type: "CNAME", name: "shop.example.com", value: "engine.example.net" }],
  challenge: { type: "TXT", name: "_archway-verify.shop.example.com", value: "archway-verify=0123456789abcdef0123456789abcdef" }, removable: true, checkedAt: null, verifiedAt: null, ...over,
});
const render = (domains: Row[], isOwner = true) => renderToStaticMarkup(createElement(DomainManager, { domains, isOwner }));

describe("Settings > Domains self-serve", () => {
  it("offers an owner Connect existing domain, and for a waiting domain the TXT record, Verify connection and Remove", () => {
    const html = render([row({})]);
    for (const text of ["Connect existing domain", "_archway-verify.shop.example.com", "archway-verify=0123456789abcdef0123456789abcdef", "TXT",
      "Verify connection", "Remove"]) expect(html).toContain(text);
  });

  it("lets an owner remove a connected domain but never offers it for the permanent or storefront domain", () => {
    const html = render([row({ host: "ok.example.com", verified: true, status: "connected", records: [], challenge: null }), row({ host: "store.example.com", verified: true, status: "connected", records: [], challenge: null, removable: false, primary: true })]);
    expect(html).toContain("ok.example.com");
    expect(html).not.toContain("store.example.com");
    expect(html).toContain("Connected domains you can remove");
  });

  it("shows staff nothing to act on", () => {
    expect(render([row({ verified: true, status: "connected", records: [], challenge: null })], false)).toBe("");
    const staff = render([row({})], false);
    expect(staff).toContain("Only a store owner can connect, verify or remove a domain");
    expect(staff).not.toContain("Verify connection");
    expect(staff).not.toContain("Connect existing domain");
  });

  it("reads what an owner typed as a host name, and refuses what is not one", () => {
    expect(hostInput(" HTTPS://Shop.Example.com/path?x=1 ")).toBe("shop.example.com");
    expect(hostInput("shop.example.com.")).toBe("shop.example.com");
    for (const bad of ["", "localhost", "a b.example.com", "127.0.0.1x", "-bad.example.com", "x.c"]) expect(hostInput(bad)).toBeNull();
  });
});
