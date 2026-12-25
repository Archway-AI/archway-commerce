import type { Metadata } from "next";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { SalesChannel } from "../../../../lib/channels.ts";
import type { DomainAddresses } from "../../../../lib/settings-types.ts";
import { ChannelsManager } from "./channels-manager.tsx";

export const metadata: Metadata = { title: "Sales channels" };
export const dynamic = "force-dynamic";

/** The channels the catalog is published to: the Online Store, the feed channels (Google, Meta, TikTok, Pinterest, agents) and custom headless ones. */
export default async function SalesChannelsPage() {
  const gate = await settingsSession("Sales channels");
  if (gate.denied) return gate.denied;
  const [channels, domains] = await Promise.all([
    engineOrgFetch<{ channels: SalesChannel[] }>(gate.session, "/channels"),
    engineOrgFetch<DomainAddresses>(gate.session, "/domains?view=summary"),
  ]);
  const role = gate.session.principal.role;

  return (
    <SettingsFrame title="Sales channels">
      {!channels.ok ? (
        <LoadError what="Sales channels" />
      ) : (
        <ChannelsManager
          initialChannels={channels.data.channels}
          storefrontDomain={domains.ok ? domains.data.primary ?? null : null}
          canEdit={role === "owner" || role === "staff"}
        />
      )}
    </SettingsFrame>
  );
}
