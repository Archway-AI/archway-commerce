import type { Metadata } from "next";
import { SettingsFrame } from "../../../../../components/settings-screen.tsx";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { LocationForm } from "../location-form.tsx";

export const metadata: Metadata = { title: "New location" };
export const dynamic = "force-dynamic";

export default async function NewLocationPage() {
  await requireServerSession();
  return (
    <SettingsFrame title="New location" back={{ href: "/settings/shipping", label: "Shipping and locations" }}>
      <LocationForm mode="create" />
    </SettingsFrame>
  );
}
