import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { SectionCard, SettingsFrame } from "../../../../components/settings-screen.tsx";
import { StoreAvatar } from "../../../../components/store-avatar.tsx";
import { engineOrgFetch, organizationNameFor } from "../../../../lib/engine.ts";
import type { DomainAddresses, ShopDetailsResponse } from "../../../../lib/settings-types.ts";

export const metadata = { title: "Organization" };

export default async function OrganizationPage() {
  const gate = await settingsSession("Organization", { ownerOnly: true });
  if (gate.denied) return gate.denied;
  const { session } = gate;
  const [shop, domains, name] = await Promise.all([
    engineOrgFetch<ShopDetailsResponse>(session, "/shop"),
    engineOrgFetch<DomainAddresses>(session, "/domains?view=summary"),
    organizationNameFor(session),
  ]);
  return (
    <SettingsFrame title="Organization">
      <SectionCard title="Organization details">
        <SummaryList>
          <SummaryRow label="Organization name" value={name ?? "Name unavailable"} />
        </SummaryList>
      </SectionCard>
      <SectionCard title="Stores">
        {shop.ok ? (
          <SummaryList>
            <SummaryRow
              label={shop.data.name}
              value={domains.ok ? domains.data.shopDomain : null}
              icon={<StoreAvatar name={shop.data.name} />}
              href="/settings/general"
            />
          </SummaryList>
        ) : <LoadError what="The store" />}
        {shop.ok && !domains.ok && <LoadError what="The store address" />}
      </SectionCard>
    </SettingsFrame>
  );
}
