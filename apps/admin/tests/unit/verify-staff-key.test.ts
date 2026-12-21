import { afterEach, expect, it, vi } from "vitest";
import { verifyStaffKey } from "../../src/lib/engine.ts";

const me = (org: Record<string, unknown>) => vi.stubGlobal("fetch", async () => Response.json({
  id: "owner", name: "Olive Owner", kind: "person", role: "owner", orgId: "org-1", org: { id: "org-1", currency: "CAD", ...org },
}));
const principalOf = async () => {
  const result = await verifyStaffKey("key");
  if (!result.ok) throw new Error(result.error);
  return result.principal;
};

afterEach(() => { vi.unstubAllGlobals(); });

it("takes the organization's name from org.name and the store's name from org.shopName", async () => {
  me({ name: "Harbor Group", shopName: "Harbor Goods" });
  expect(await principalOf()).toMatchObject({ orgName: "Harbor Goods", organizationName: "Harbor Group" });
});

it("treats org.name as the store's name when an older engine sends no shopName", async () => {
  me({ name: "Harbor Goods" });
  const principal = await principalOf();
  expect(principal.orgName).toBe("Harbor Goods");
  expect(principal).not.toHaveProperty("organizationName");
});
