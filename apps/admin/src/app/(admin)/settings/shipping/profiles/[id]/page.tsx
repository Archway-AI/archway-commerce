import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { LoadError, settingsSession } from "../../../../../../components/settings-gate.tsx";
import { SummaryList, SummaryRow } from "../../../../../../components/settings-patterns.tsx";
import { EmptyNote, SectionCard, SettingsFrame } from "../../../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../../../lib/engine.ts";
import type { ShippingZoneView } from "../../../../../../lib/engine-types.ts";
import { addressLine } from "../../../locations/location-values.ts";
import { countryNames, loadShipping } from "../../shipping-data.ts";
import { UUID, type ProfileView } from "../../shipping-profiles-model.ts";
import { ZoneCard } from "../../zone-cards.tsx";
import { ProfileProductsButton } from "./profile-products-button.tsx";
import { CreateProfileZoneButton } from "./profile-zone-button.tsx";

export const metadata: Metadata = { title: "Shipping profile" };
export const dynamic = "force-dynamic";

type ProfileDetailResponse = {
  shippingProfile: {
    id: string;
    name: string;
    isDefault: boolean;
    productIds: string[];
    zoneIds: string[];
    version: number;
  };
};

type ZoneWithProfile = ShippingZoneView & { profileId?: string | null };

const BACK = { label: "Shipping and delivery", href: "/settings?section=shipping" };
const plural = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

export default async function CustomShippingProfilePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const gate = await settingsSession("Shipping profile");
  if (gate.denied) return gate.denied;

  const { id } = await params;
  if (!UUID.test(id)) notFound();

  const [profileRes, { shipping, currency, locations }] = await Promise.all([
    engineOrgFetch<ProfileDetailResponse>(gate.session, `/shipping-profiles/${encodeURIComponent(id)}`),
    loadShipping(gate.session),
  ]);

  if (!profileRes.ok) {
    if (profileRes.status === 404 || profileRes.status === 400) notFound();
    return (
      <SettingsFrame title="Shipping profile" back={BACK}>
        <LoadError what="The shipping profile" />
      </SettingsFrame>
    );
  }

  const detail = profileRes.data.shippingProfile;
  if (detail.isDefault) {
    redirect("/settings/shipping/profiles/general");
  }

  if (!shipping.ok) {
    return (
      <SettingsFrame title={detail.name} back={BACK}>
        <LoadError what="The shipping zones" />
      </SettingsFrame>
    );
  }

  const zoneIdSet = new Set(detail.zoneIds);
  const profileZones = (shipping.data.zones as ZoneWithProfile[]).filter(
    (z) => z.profileId === detail.id || zoneIdSet.has(z.id),
  );
  const names = countryNames(profileZones.flatMap((z) => z.countries));
  const fulfilling = (locations ?? []).filter((l) => l.active && l.fulfillsOnlineOrders);
  const canWrite = gate.session.principal.role === "owner" || gate.session.principal.role === "staff";
  const profileSummary: ProfileView = {
    id: detail.id,
    name: detail.name,
    isDefault: false,
    version: detail.version,
    productCount: detail.productIds.length,
    zoneCount: profileZones.length,
  };

  return (
    <SettingsFrame
      title={detail.name}
      subtitle={`${plural(detail.productIds.length, "product")} · ${plural(profileZones.length, "zone")}`}
      back={BACK}
    >
      <SectionCard
        title="Products"
        description="Products assigned to this profile use these zones and rates at checkout instead of the general profile."
        actions={canWrite ? <ProfileProductsButton profile={profileSummary} /> : undefined}
      >
        <p className="text-sm text-fg tabular-nums">
          {detail.productIds.length === 0
            ? "No products assigned yet."
            : `${plural(detail.productIds.length, "product")} assigned to ${detail.name}.`}
        </p>
      </SectionCard>

      <SectionCard
        title="Fulfill from"
        description="Locations that use their inventory to fulfill online orders"
        actions={
          <Link href="/settings/locations" className="text-xs font-medium text-fg underline underline-offset-4">
            Manage locations
          </Link>
        }
      >
        {locations === null ? (
          <LoadError what="The locations" />
        ) : fulfilling.length === 0 ? (
          <EmptyNote title="No location fulfills online orders">Turn on fulfillment for a location on its page.</EmptyNote>
        ) : (
          <SummaryList>
            {fulfilling.map((l) => (
              <SummaryRow key={l.id} label={l.name} value={addressLine(l.address)} href={`/settings/locations/${l.id}`} />
            ))}
          </SummaryList>
        )}
      </SectionCard>

      <SectionCard
        id="shipping-zones"
        title="Ship to"
        description="Zones are the countries this profile ships to, each with its own rates."
        actions={canWrite ? <CreateProfileZoneButton profileId={detail.id} existingZones={profileZones} /> : undefined}
      >
        {profileZones.length === 0 ? (
          <EmptyNote title="No shipping zones">
            Create a zone to set rates for the countries this profile ships to. Products in this profile cannot ship to countries without an active zone.
          </EmptyNote>
        ) : (
          <div className="space-y-3">
            {profileZones.map((zone) => (
              <ZoneCard key={zone.id} zone={zone} currency={currency} names={names} existingZones={profileZones} />
            ))}
          </div>
        )}
      </SectionCard>
    </SettingsFrame>
  );
}
