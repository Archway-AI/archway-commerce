import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { LoadError, settingsSession } from "../../../../../components/settings-gate.tsx";
import { Pill, SettingsFrame } from "../../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import { countryOptions } from "../../../../../lib/general-form.ts";
import { LocationActions, LocationDetailForm, type LocationRecord } from "../location-detail.tsx";

export const metadata: Metadata = { title: "Location" };
export const dynamic = "force-dynamic";

export default async function LocationPage({ params }: { params: Promise<{ id: string }> }) {
  const gate = await settingsSession("Location");
  if (gate.denied) return gate.denied;
  const { id } = await params;
  const result = await engineOrgFetch<{ location: LocationRecord }>(gate.session, `/locations/${encodeURIComponent(id)}`);
  if (!result.ok && (result.status === 404 || result.status === 400)) notFound();
  const back = { label: "Locations", href: "/settings/locations" };
  if (!result.ok) return <SettingsFrame title="Location" back={back}><LoadError what="The location" /></SettingsFrame>;
  const location = result.data.location;
  // Where the stock of this location can move when it is deactivated: the other active locations.
  const all = await engineOrgFetch<{ locations: { id: string; name: string; active: boolean }[] }>(gate.session, "/locations");
  const targets = all.ok ? all.data.locations.filter((l) => l.active && l.id !== location.id).map((l) => ({ id: l.id, name: l.name })) : [];
  return (
    <SettingsFrame
      title={location.name}
      back={back}
      actions={<LocationActions location={location} targets={targets} targetsUnavailable={!all.ok} />}
    >
      <div className="flex items-center gap-1.5">
        <Pill tone={location.active ? "success" : "neutral"}>{location.active ? "Active" : "Inactive"}</Pill>
        {location.isDefault && <Pill>Default</Pill>}
      </div>
      <LocationDetailForm location={location} countries={countryOptions(location.address.countryCode ?? "")} />
    </SettingsFrame>
  );
}
