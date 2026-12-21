import type { ReactNode } from "react";
import { engineOrgFetch, organizationNameFor } from "../../../lib/engine.ts";
import { roleLabel } from "../../../lib/nav.ts";
import { requireServerSession } from "../../../lib/principal.ts";
import { menuScope, settingsMenuHref } from "../../../lib/settings-scope.ts";
import type { DomainAddresses, SettingsIndexView, ShopDetailsResponse } from "../../../lib/settings-types.ts";
import { SettingsMenu, type MenuItem } from "./settings-menu.tsx";

// Markets has its own section in the main navigation.
const NOT_IN_MENU = new Set(["brand", "markets"]);

const MENU_TITLES: Record<string, string> = {
  apps: "Apps",
  "custom-data": "Metafields and metaobjects",
};

export default async function SettingsLayout({ children }: { children: ReactNode }) {
  const session = await requireServerSession();
  const { principal } = session;
  if (principal.role === "agent") return children;

  const [index, shop, domains, organizationName] = await Promise.all([
    engineOrgFetch<SettingsIndexView>(session, "/settings-pages"),
    engineOrgFetch<ShopDetailsResponse>(session, "/shop"),
    engineOrgFetch<DomainAddresses>(session, "/domains?view=summary"),
    organizationNameFor(session),
  ]);

  const items: MenuItem[] = [];
  for (const group of index.ok ? index.data.groups : []) {
    for (const page of group.pages) {
      if (!page.href || NOT_IN_MENU.has(page.id) || (page.ownerOnly && principal.role !== "owner")) continue;
      items.push({ id: page.id, scope: menuScope(page.id, group.group), label: MENU_TITLES[page.id] ?? page.title, href: settingsMenuHref(page.id, page.href) });
    }
  }

  return (
    <SettingsMenu
      items={items}
      loadFailed={!index.ok}
      organizationName={organizationName ?? "Organization"}
      storeName={shop.ok ? shop.data.name : principal.orgName}
      domain={domains.ok ? domains.data.primary ?? domains.data.shopDomain : null}
      userName={principal.name}
      userRole={roleLabel(principal.role)}
    >
      {children}
    </SettingsMenu>
  );
}
