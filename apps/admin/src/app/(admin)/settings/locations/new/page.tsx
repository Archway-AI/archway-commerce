import type { Metadata } from "next";
import { PageFrame } from "../../../../../components/inv-ui/page-frame.tsx";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { LocationForm } from "../location-form.tsx";

export const metadata: Metadata = { title: "Add location" };
export const dynamic = "force-dynamic";

export default async function NewLocationPage() {
  await requireServerSession();
  return (
    <PageFrame title="Add location" back={{ href: "/settings/locations", label: "Locations" }}>
      <LocationForm mode="create" />
    </PageFrame>
  );
}
