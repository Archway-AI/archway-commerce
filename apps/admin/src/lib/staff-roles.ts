// A staff key's access as the staff screen shows and edits it: the engine's own presets and scopes (src/governance/staff-roles.ts), grouped by resource.
import { isResourceScope, isScope, ROLE_PRESETS, type PermissionMode, type ResourceScope, type RolePresetName, type Scope } from "../../../../src/governance/staff-roles.ts";
import type { KeyRecord } from "./engine-types.ts";
import type { Role } from "./session.ts";

export { ROLE_PRESETS, type PermissionMode, type RolePresetName, type Scope };

/** Staff without resource scopes retain legacy access. The engine checks the current grants on every write. */
export function canWrite(role: Role, scopes: readonly string[] | undefined, needed: ResourceScope, settingsPage = false): boolean {
  if (role === "owner") return true;
  if (role === "agent") return !settingsPage;
  const scoped = scopes?.some((scope) => isScope(scope) && isResourceScope(scope));
  return !scoped || (scopes ?? []).includes(needed);
}

export type AccessChoice = RolePresetName | "custom";
export const ACCESS_CHOICES: readonly { value: AccessChoice; label: string }[] = [
  ...(Object.keys(ROLE_PRESETS) as RolePresetName[]).map((value) => ({ value, label: ROLE_PRESETS[value].label })),
  { value: "custom", label: "Custom scopes" },
];

/** One row of the scope grid: a resource and its read and write scopes. Reports are read only. */
export type ResourceRow = { label: string; read: Scope; write?: Scope };
export const RESOURCE_ROWS: readonly ResourceRow[] = [
  { label: "Orders, drafts and returns", read: "read_orders", write: "write_orders" },
  { label: "Fulfillments and shipping labels", read: "read_fulfillments", write: "write_fulfillments" },
  { label: "Products and collections", read: "read_products", write: "write_products" },
  { label: "Inventory and locations", read: "read_inventory", write: "write_inventory" },
  { label: "Customers", read: "read_customers", write: "write_customers" },
  { label: "Discounts and gift cards", read: "read_discounts", write: "write_discounts" },
  { label: "Content and online store", read: "read_content", write: "write_content" },
  { label: "Reports and analytics", read: "read_reports" },
  { label: "Store settings", read: "read_settings", write: "write_settings" },
  { label: "Apps and webhooks", read: "read_apps", write: "write_apps" },
];

export type PermissionGroup = {
  id: string;
  label: string;
  rows: readonly ResourceRow[];
};

export const PERMISSION_GROUPS: readonly PermissionGroup[] = [
  { id: "orders", label: "Orders and fulfillment", rows: RESOURCE_ROWS.slice(0, 2) },
  { id: "catalog", label: "Catalog and inventory", rows: RESOURCE_ROWS.slice(2, 4) },
  { id: "customers", label: "Customers and promotions", rows: RESOURCE_ROWS.slice(4, 6) },
  { id: "content", label: "Content and analytics", rows: RESOURCE_ROWS.slice(6, 8) },
  { id: "admin", label: "Administration", rows: RESOURCE_ROWS.slice(8, 10) },
];

export function groupScopes(group: PermissionGroup): Scope[] {
  return group.rows.flatMap((r) => (r.write ? [r.read, r.write] : [r.read]));
}

export function groupSelectionCount(
  group: PermissionGroup,
  scopes: readonly Scope[],
  fullStaff: boolean,
): { selected: number; total: number } {
  const all = groupScopes(group);
  if (fullStaff) return { selected: all.length, total: all.length };
  const selected = all.filter((s) => scopes.includes(s)).length;
  return { selected, total: all.length };
}

/** Scopes outside the resource grid. `customer_pii` is an agent key's: staff already see customer details wherever their scopes reach. */
export const SENSITIVE_ROWS: readonly { scope: Scope; label: string; hint: string; staff: boolean }[] = [
  { scope: "finance", label: "Finance", hint: "Balance, payouts, transactions and disputes.", staff: true },
  { scope: "customer_pii", label: "Customer personal data", hint: "Agent keys only: staff see customer details on the pages their scopes open.", staff: false },
];

const SCOPE_LABEL: Readonly<Record<string, string>> = Object.fromEntries([
  ...RESOURCE_ROWS.flatMap((r) => [[r.read, `${r.label}: view`], ...(r.write ? [[r.write, `${r.label}: edit`]] : [])]),
  ...SENSITIVE_ROWS.map((r) => [r.scope, r.label]),
]);
export const scopeLabel = (scope: string): string => SCOPE_LABEL[scope] ?? scope;

/** Turning on a write scope turns on its read scope; turning off a read scope turns off its write scope. */
export function toggleScope(scopes: readonly Scope[], scope: Scope, on: boolean): Scope[] {
  const row = RESOURCE_ROWS.find((r) => r.read === scope || r.write === scope);
  const next = new Set(scopes);
  if (on) {
    next.add(scope);
    if (row && scope === row.write) next.add(row.read);
  } else {
    next.delete(scope);
    if (row?.write && scope === row.read) next.delete(row.write);
  }
  return [...next];
}

/** The preset a mode and scopes match, or "custom". */
export function choiceOf(permissionMode: PermissionMode, scopes: readonly string[]): AccessChoice {
  const same = (a: readonly string[]) => a.length === scopes.length && a.every((s) => scopes.includes(s));
  const found = (Object.keys(ROLE_PRESETS) as RolePresetName[]).find((name) => ROLE_PRESETS[name].permissionMode === permissionMode && same(ROLE_PRESETS[name].scopes));
  return found ?? "custom";
}

/** What a person's key reaches, in a few words, for the staff table. */
export function accessSummary(k: Pick<KeyRecord, "role" | "scopes" | "permissionMode">): { label: string; scopes: string[] } {
  if (k.role === "owner") return { label: "Full access", scopes: [] };
  const mode = k.permissionMode ?? "legacy_all";
  const choice = choiceOf(mode, k.scopes);
  const scopes = [...k.scopes];
  if (mode === "legacy_all") return { label: "Admin", scopes };
  if (choice !== "custom") return { label: ROLE_PRESETS[choice].label, scopes };
  const areas = new Set(scopes.map(scope => scope === "read_orders" || scope === "write_orders" ? "sales" : scope.replace(/^(read|write)_/, "").replaceAll("_", " ")));
  return { label: ["Custom", ...areas].join(", "), scopes };
}

/** The request body that sets an access choice: a preset by name, or the custom scopes in scoped mode. */
export function accessBody(choice: AccessChoice, scopes: readonly Scope[]): { preset: RolePresetName } | { permissionMode: "scoped"; scopes: Scope[] } {
  return choice === "custom" ? { permissionMode: "scoped", scopes: [...scopes] } : { preset: choice };
}

/** Why the custom scopes cannot be saved, or null. */
export const customRefusal = (choice: AccessChoice, scopes: readonly Scope[]): string | null =>
  choice === "custom" && !scopes.some((s) => RESOURCE_ROWS.some((r) => r.read === s || r.write === s)) ? "Choose at least one resource." : null;
