import { createElement } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { RESOURCE_SCOPES } from "../../../../src/governance/staff-roles.ts";
import type { KeyRecord } from "../../src/lib/engine-types.ts";
import { ACCESS_CHOICES, RESOURCE_ROWS, SENSITIVE_ROWS, accessBody, accessSummary, canWrite, choiceOf, customRefusal, toggleScope } from "../../src/lib/staff-roles.ts";

vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ refresh: () => {} }) }));

it("distinguishes staff return and shipping grants while retaining legacy and owner access", () => {
  expect(canWrite("staff", ["read_orders"], "write_orders")).toBe(false);
  expect(canWrite("staff", ["read_orders", "write_fulfillments"], "write_orders")).toBe(false);
  expect(canWrite("staff", ["write_orders"], "write_orders")).toBe(true);
  expect(canWrite("staff", ["write_orders"], "write_fulfillments")).toBe(false);
  expect(canWrite("staff", ["finance"], "write_orders")).toBe(true);
  expect(canWrite("owner", ["read_orders"], "write_orders")).toBe(true);
});

const base = { principalId: "p", kind: "person" as const, onBehalfOf: null, status: "active" as const, keyPrefix: "cmk_", expiresAt: null, revokedAt: null, createdAt: "2026-01-01T00:00:00Z" };
const rec = (over: Partial<KeyRecord> & Pick<KeyRecord, "id" | "role" | "display">): KeyRecord => ({ ...base, scopes: [], ...over });

describe("staff roles (db/0868)", () => {
  it("offers every engine preset and custom scopes, and the grid covers every resource scope once", () => {
    expect(ACCESS_CHOICES.map((c) => c.label)).toEqual([
      "Full staff access", "Orders & fulfillment packer", "Catalog manager", "Customer support (read-only)", "Marketing & discounts", "Finance analyst", "Custom scopes",
    ]);
    const gridScopes = RESOURCE_ROWS.flatMap((r) => [r.read, ...(r.write ? [r.write] : [])]);
    expect([...gridScopes].sort()).toEqual([...RESOURCE_SCOPES].sort());
    expect(SENSITIVE_ROWS.map((r) => [r.scope, r.staff])).toEqual([["finance", true], ["customer_pii", false]]);
  });

  it("ticking edit ticks view, and unticking view unticks edit", () => {
    expect(toggleScope([], "write_orders", true).sort()).toEqual(["read_orders", "write_orders"]);
    expect(toggleScope(["read_orders", "write_orders"], "read_orders", false)).toEqual([]);
    expect(toggleScope(["read_orders", "write_orders"], "write_orders", false)).toEqual(["read_orders"]);
    expect(toggleScope([], "finance", true)).toEqual(["finance"]);
  });

  it("recognises a preset from its scopes, in any order, and sends a preset by name or custom scopes in scoped mode", () => {
    expect(choiceOf("scoped", ["read_inventory", "write_fulfillments", "read_fulfillments", "write_orders", "read_orders"])).toBe("orders_fulfillment");
    expect(choiceOf("legacy_all", [])).toBe("full_staff");
    expect(choiceOf("scoped", ["read_orders"])).toBe("custom");
    expect(accessBody("support_readonly", [])).toEqual({ preset: "support_readonly" });
    expect(accessBody("custom", ["read_orders"])).toEqual({ permissionMode: "scoped", scopes: ["read_orders"] });
    expect(customRefusal("custom", ["finance"])).toBe("Choose at least one resource.");
    expect(customRefusal("custom", ["read_orders"])).toBeNull();
  });

  it("summarises an owner, a legacy staff key and a scoped key", () => {
    expect(accessSummary(rec({ id: "o", role: "owner", display: "O" })).label).toBe("Full access");
    expect(accessSummary(rec({ id: "s", role: "staff", display: "S" }))).toEqual({ label: "Full staff access", scopes: [] });
    expect(accessSummary(rec({ id: "f", role: "staff", display: "F", scopes: ["finance"] }))).toEqual({ label: "Full staff access", scopes: ["finance"] });
    expect(accessSummary(rec({ id: "p", role: "staff", display: "P", permissionMode: "scoped", scopes: ["read_orders", "read_customers", "read_products", "read_fulfillments"] })).label).toBe("Customer support (read-only)");
    expect(accessSummary(rec({ id: "c", role: "staff", display: "C", permissionMode: "scoped", scopes: ["read_reports"] }))).toEqual({ label: "Custom scopes", scopes: ["read_reports"] });
  });

  it("shows each member's permission mode and scopes in a horizontally scrollable table", async () => {
    const { StaffManager } = await import("../../src/app/(admin)/users/staff-manager.tsx");
    const out = html(createElement(StaffManager, {
      records: [
        rec({ id: "k1", principalId: "p1", role: "owner", display: "Olive Owner" }),
        rec({ id: "k2", principalId: "p2", role: "staff", display: "Lee Legacy" }),
        rec({ id: "k3", principalId: "p3", role: "staff", display: "Pat Packer", permissionMode: "scoped", scopes: ["read_orders", "write_orders", "read_fulfillments", "write_fulfillments", "read_inventory"] }),
      ],
      currentPrincipalId: "p1", currentUserName: "Olive Owner", currentUserRole: "owner", storeName: "Archway Goods",
    }));
    expect(out).toMatch(/<div class="[^"]*\boverflow-x-auto\b[^"]*" data-testid="staff-table-scroll"><table[^>]*data-testid="staff-table"/);
    expect(out).toContain(">Access</th>");
    expect(out).toContain("Full access");
    expect(out).toContain("Full staff access</span><span class=\"ml-1 text-xs text-muted\">(All staff areas)");
    expect(out).toContain("Orders &amp; fulfillment packer</span><span class=\"ml-1 text-xs text-muted\">(Scoped)");
    expect(out).toContain("Fulfillments and shipping labels: edit");
    expect(out).toContain('aria-label="Scopes for Pat Packer"');
    expect(out).toContain("Manage store owners, staff roles, and access keys for this store.");
    expect(out).not.toContain("invitations");
  });

  it("wires CopyButton next to the newly minted staff key in StaffManager", async () => {
    const { readFileSync } = await import("node:fs");
    const path = await import("node:path");
    const src = readFileSync(
      path.resolve(import.meta.dirname, "../../src/app/(admin)/users/staff-manager.tsx"),
      "utf8",
    );
    expect(src).toContain('import { CopyButton } from "../../../components/shown-once.tsx"');
    expect(src).toContain("<CopyButton value={secret.key}");
    const { CopyButton } = await import("../../src/components/shown-once.tsx");
    const btnHtml = html(createElement(CopyButton, { value: "cmk_test_123", label: "Copy" }));
    expect(btnHtml).toContain('aria-label="Copy to clipboard"');
    expect(btnHtml).toContain(">Copy<");
  });
});
