import { renderToStaticMarkup as html } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { splitAccessRecords } from "../../src/lib/access-directory.ts";
import { breadcrumbsForPath } from "../../src/lib/nav.ts";
import { settingsMenuHref } from "../../src/lib/settings-scope.ts";

const { session } = vi.hoisted(() => ({ session: vi.fn() }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: session }));

describe("Users and permissions vs API keys separation (Item 15)", () => {
  it("routes Users and permissions in Settings to /users instead of /keys", () => {
    expect(settingsMenuHref("users", "/keys")).toBe("/users");
    expect(settingsMenuHref("api-access", "/settings/archway/api-access")).toBe("/settings/archway/api-access");
    expect(settingsMenuHref("shipping", "/settings#shipping")).toBe("/settings/shipping");
  });

  it("separates staff/owner people from programmatic agent/API keys cleanly", () => {
    const base = { scopes: [] as string[], keyPrefix: "cmk_test", expiresAt: null, revokedAt: null, createdAt: "2026-01-01T00:00:00Z" };
    const records = [
      { ...base, id: "k1", principalId: "p1", kind: "person" as const, role: "owner" as const, display: "Olive Owner", status: "active" as const, onBehalfOf: null },
      { ...base, id: "k2", principalId: "p2", kind: "person" as const, role: "staff" as const, display: "Sam Staff", status: "active" as const, onBehalfOf: null },
      { ...base, id: "k3", principalId: "p3", kind: "agent" as const, role: "agent" as const, display: "Ops Bot", status: "active" as const, onBehalfOf: "k2" },
    ];
    const split = splitAccessRecords(records);
    expect(split.people.map((r) => r.id)).toEqual(["k1", "k2"]);
    expect(split.agents.map((r) => r.id)).toEqual(["k3"]);
    expect(split.activePeople.map((r) => r.id)).toEqual(["k1", "k2"]);
    expect(split.ownerCount).toBe(1);
    expect(split.staffCount).toBe(1);
  });

  it("uses distinct breadcrumb labels for /users and /keys", () => {
    expect(breadcrumbsForPath("/users").map((c) => c.label)).toEqual(["Home", "Users and permissions"]);
    expect(breadcrumbsForPath("/keys").map((c) => c.label)).toEqual(["Home", "API and agent keys"]);
  });

  it("renders an informative denied notice with displayed identity and store scope for staff on owner-only pages", async () => {
    session.mockResolvedValue({
      principal: { id: "k2", orgId: "org-1", orgName: "Archway Goods", name: "Sam Staff", role: "staff", currency: "USD" },
      key: "secret",
    });
    const { settingsSession } = await import("../../src/components/settings-gate.tsx");
    const gate = await settingsSession("Users and permissions", { ownerOnly: true });
    expect(gate.denied).toBeTruthy();
    const out = html(gate.denied!);
    expect(out).toContain('data-testid="owner-access-denied"');
    expect(out).toContain("Owner access required");
    expect(out).toContain("Sam Staff");
    expect(out).toContain("Archway Goods");
    expect(out).toContain('href="/"');
    expect(out).toContain("Back to Commerce");
    expect(out).toContain("Ask the store owner to open these settings.");
  });
});
