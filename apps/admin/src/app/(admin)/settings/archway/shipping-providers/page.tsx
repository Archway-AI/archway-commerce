import { ShippingAndDelivery } from "../../shipping/shipping-page.tsx";
import type { Metadata } from "next";
import { LoadError, settingsSession } from "../../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../../components/settings-screen.tsx";
import { ProvidersCard } from "./providers-card.tsx";
import { loadProviders } from "./providers-data.ts";

export const metadata: Metadata = { title: "Shipping providers" };
export const dynamic = "force-dynamic";

const TITLE = "Shipping providers";
const HINT = "Shipment tracking and fulfilment provider credentials";

/**
 * Settings > Archway Commerce > Shipping providers: the shop's own carrier tracking and 3PL accounts (BYOK). It has its own screen rather than the
 * registry's generic form so it can show each provider's inbound webhook address and check what the engine checks before a save.
 */
export default async function ShippingProvidersPage() {
  const gate = await settingsSession(TITLE);
  if (gate.denied) return gate.denied;
  const providers = await loadProviders(gate.session);
  if (!providers.ok) {
    return (
      <SettingsFrame title={TITLE} subtitle={HINT}>
        {providers.status === 403
          ? <div role="alert" className="banner banner-warn">Your role cannot see shipping provider settings.</div>
          : <LoadError what="Shipping provider settings" />}
      </SettingsFrame>
    );
  }
  // Settings are a person's screens (settingsSession refuses agents); the engine has the last word on each write.
  const role = gate.session.principal.role;
  return (
    <ShippingAndDelivery session={gate.session} providers={
      <ProvidersCard view={providers.data} canWrite={role === "owner" || role === "staff"} />
    } />
  );
}
