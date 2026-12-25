import type { ReactNode } from "react";
import { engineOrgFetch } from "../../../lib/engine.ts";
import { requireServerSession } from "../../../lib/principal.ts";
import { buildSettingsMenuItems } from "../../../lib/settings-scope.ts";
import type { DomainAddresses, SettingsIndexView, ShopDetailsResponse } from "../../../lib/settings-types.ts";
import { SettingsMenu } from "./settings-menu.tsx";

export default async function SettingsLayout({ children }: { children: ReactNode }) {
  const session = await requireServerSession();
  const { principal } = session;
  if (principal.role === "agent") return children;

  const [index, shop, domains] = await Promise.all([
    engineOrgFetch<SettingsIndexView>(session, "/settings-pages"),
    engineOrgFetch<ShopDetailsResponse>(session, "/shop"),
    engineOrgFetch<DomainAddresses>(session, "/domains?view=summary"),
  ]);

  const items = buildSettingsMenuItems(index.ok ? index.data.groups : [], principal.role);

  return (
    <SettingsMenu
      items={items}
      loadFailed={!index.ok}
      storeName={shop.ok ? shop.data.name : principal.orgName}
      domain={domains.ok ? domains.data.primary ?? domains.data.shopDomain : null}
    >
      {children}
    </SettingsMenu>
  );
}
