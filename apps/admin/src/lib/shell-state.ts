import { consoleStoresUrl, consoleSwitcherUrl, consoleUrl } from "./console-login.ts";
import type { Principal, Role } from "./session.ts";

/** A staff key is bound to one store. Reopening sign-in with that key just returns to it. */
export function storeSwitcherAction(role: Role, via?: Principal["via"]): { label: string; href: string } | null {
  if (via === "console") {
    const configured = consoleSwitcherUrl();
    const issuer = configured ? undefined : consoleUrl();
    const href = configured ?? (issuer && consoleStoresUrl(issuer));
    if (href) return { label: "Switch store in Console", href };
  }
  return role === "owner" ? { label: "Store settings", href: "/settings/general" } : null;
}
