import type { Principal, Role } from "./session.ts";

export type ShellViewport = "desktop" | "tablet" | "mobile" | string;

/**
 * Exactly one visible Search (Cmd/Ctrl+K) button at any time:
 * - In the sidebar when the full sidebar is open on non-mobile viewports.
 * - In the top header when the sidebar is collapsed to an icon rail, in Settings rail mode, or on mobile.
 */
export function searchTriggerPlacement({
  viewport,
  rail,
  settingsRail,
}: {
  viewport: ShellViewport;
  rail: boolean;
  settingsRail: boolean;
}): "sidebar" | "header" {
  return !rail && !settingsRail && viewport !== "mobile" ? "sidebar" : "header";
}

/**
 * Whether a sidebar nav item's submenu should be expanded.
 * Hidden in icon rail / Settings rail; otherwise honors manual toggle state and defaults to active branch expansion.
 */
export function resolveSubmenuExpanded({
  itemId,
  hasChildren,
  isActiveBranch,
  manualState,
  rail,
  settingsRail,
}: {
  itemId: string;
  hasChildren: boolean;
  isActiveBranch: boolean;
  manualState: Readonly<Record<string, boolean | undefined>>;
  rail: boolean;
  settingsRail: boolean;
}): boolean {
  if (!hasChildren || rail || settingsRail) return false;
  const override = manualState[itemId];
  return override !== undefined ? override : isActiveBranch;
}

export function storeSwitcherAction(role: Role, via?: Principal["via"], switcherUrl?: string): { label: string; href: string } {
  if (process.env.CONSOLE_OIDC_ENABLED === "true" && via === "console" && switcherUrl) {
    return { label: "Switch store in Console", href: switcherUrl };
  }
  return role === "owner"
    ? { label: "Organization & stores", href: "/settings/organization" }
    : { label: "Switch store key", href: "/sign-in" };
}
