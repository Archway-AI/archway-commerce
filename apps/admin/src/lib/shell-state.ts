import type { Principal, Role } from "./session.ts";

export function storeSwitcherAction(role: Role, via?: Principal["via"], switcherUrl?: string): { label: string; href: string } {
  if (process.env.CONSOLE_OIDC_ENABLED === "true" && via === "console" && switcherUrl) {
    return { label: "Switch store in Console", href: switcherUrl };
  }
  return role === "owner"
    ? { label: "Organization & stores", href: "/settings/organization" }
    : { label: "Switch store key", href: "/sign-in" };
}
