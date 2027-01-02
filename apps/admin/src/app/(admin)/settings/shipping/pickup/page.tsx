import type { Metadata } from "next";
import { LoadError, settingsSession } from "../../../../../components/settings-gate.tsx";
import { EmptyNote, SectionCard, SettingsFrame } from "../../../../../components/settings-screen.tsx";
import { loadShipping } from "../shipping-data.ts";
import { AddPickupButton, RateRow } from "../zone-cards.tsx";

export const metadata: Metadata = { title: "Pickup in store" };
export const dynamic = "force-dynamic";

/** Pickup in store is on while at least one pickup option is active. A pickup option belongs to no zone: customers see it wherever they are. */
export default async function PickupPage() {
  const gate = await settingsSession("Pickup in store");
  if (gate.denied) return gate.denied;
  const { shipping, currency } = await loadShipping(gate.session);
  const back = { label: "Shipping and delivery", href: "/settings?section=shipping" };
  if (!shipping.ok) return <SettingsFrame title="Pickup in store" back={back}><LoadError what="The pickup options" /></SettingsFrame>;
  const pickup = shipping.data.pickup;
  const description = pickup.some((r) => r.active)
    ? "On. Active pickup options apply to the whole store."
    : pickup.length > 0
      ? "Off. Edit an option to turn it on or add a new one for the whole store."
      : "Off. Add a pickup option for the whole store.";
  return (
    <SettingsFrame title="Pickup in store" back={back}>
      <SectionCard title="Pickup options" description={description}
        actions={<AddPickupButton currency={currency} />}>
        {pickup.length === 0 ? (
          <EmptyNote title="No pickup options">Add an option to let customers collect their orders from you.</EmptyNote>
        ) : (
          <ul className="divide-y divide-line overflow-hidden rounded-[var(--radius-md)] border border-line">
            {pickup.map((rate) => <RateRow key={rate.id} rate={rate} currency={currency} zoneId={null} />)}
          </ul>
        )}
      </SectionCard>
    </SettingsFrame>
  );
}
