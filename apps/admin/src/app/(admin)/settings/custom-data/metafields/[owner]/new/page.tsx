import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { settingsSession } from "../../../../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../../../../components/settings-screen.tsx";
import { ownerBySlug } from "../../../../../../../lib/custom-data.ts";
import { MetafieldDefinitionForm } from "../../../metafield-definition-form.tsx";

export const metadata: Metadata = { title: "Add metafield definition" };
export const dynamic = "force-dynamic";

export default async function NewMetafieldDefinitionPage({ params }: { params: Promise<{ owner: string }> }) {
  const { owner: slug } = await params;
  const owner = ownerBySlug(slug);
  if (!owner) notFound();
  const gate = await settingsSession("Add metafield definition");
  if (gate.denied) return gate.denied;
  return (
    <SettingsFrame title="Add definition" back={{ href: `/settings/custom-data/metafields/${owner.slug}`, label: `${owner.label} metafield definitions` }}>
      <MetafieldDefinitionForm owner={owner} />
    </SettingsFrame>
  );
}
