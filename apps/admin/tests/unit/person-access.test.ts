import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { PersonAccess } from "../../src/app/(admin)/users/[id]/person-access.tsx";
import type { KeyRecord } from "../../src/lib/engine-types.ts";

vi.mock("next/navigation", () => ({ usePathname: () => "/users/a", useSearchParams: () => new URLSearchParams(), useRouter: () => ({ refresh: vi.fn() }) }));

it("shows individual staff permissions and protects the current person", () => {
  const person: KeyRecord = { id: "a", principalId: "p", kind: "person", onBehalfOf: null, status: "active", expiresAt: null, revokedAt: null, createdAt: "2025-01-01", keyPrefix: "test", role: "staff", scopes: [], permissionMode: "scoped", display: "A" };
  const render = (protectedReason: string) => renderToStaticMarkup(createElement(PersonAccess, { person, protectedReason }));
  expect(render("")).toContain("Orders");
  expect(render("")).toContain("You can grant only access you have yourself.");
  expect(render("Own access")).toContain("Own access");
  expect(render("Own access")).not.toContain("Remove access");
});

const read = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch: read }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: () => ({ principal: { role: "owner", id: "self" } }) }));

it.each([
  ["missing", "This person was not found among the first 100 credentials."],
  ["mine", "You cannot remove or edit your own access."],
  ["last", "The last owner must keep access."],
  ["other", "Remove access"],
])("resolves the requested credential and protects access for %s", async (id, message) => {
  const { default: PersonPage } = await import("../../src/app/(admin)/users/[id]/page.tsx");
  const keys = ["mine", "last", "other"].map(key => ({
    id: key, principalId: key === "mine" ? "self" : key, display: key, kind: "person",
    role: key === "last" ? "owner" : "staff", status: "active", scopes: [],
  }));
  read.mockResolvedValue({ ok: true, data: { keys } });
  const out = renderToStaticMarkup(await PersonPage({ params: Promise.resolve({ id }) }));
  expect(read).toHaveBeenLastCalledWith(expect.anything(), "/keys?first=100");
  expect(out).toContain(message);
  if (id !== "other") expect(out).not.toContain("Remove access");
  else expect(out).toMatch(/<button[^>]*>Remove access/);
});
