import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { LoadError, settingsSession } from "../../../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../../../components/settings-screen.tsx";
import type { MetaobjectDefinitionView } from "../../../../../../lib/custom-data.ts";
import { engineOrgFetch } from "../../../../../../lib/engine.ts";
import { MetaobjectDefinitionForm } from "../../metaobject-definition-form.tsx";

export const metadata: Metadata = { title: "Metaobject definition" };
export const dynamic = "force-dynamic";

export default async function MetaobjectDefinitionPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const gate = await settingsSession("Metaobject definition");
  if (gate.denied) return gate.denied;
  const back = { href: "/settings/custom-data", label: "Metafields and metaobjects" };
  // The engine has no single-definition read, so the list is read and filtered.
  const res = await engineOrgFetch<{ definitions: MetaobjectDefinitionView[] }>(gate.session, "/metaobject-definitions");
  if (!res.ok) return <SettingsFrame title="Metaobject definition" back={back}><LoadError what="The definition" /></SettingsFrame>;
  const definition = res.data.definitions.find((d) => d.id === id);
  if (!definition) notFound();
  return (
    <SettingsFrame title={definition.name} subtitle={definition.type} back={back}>
      <MetaobjectDefinitionForm initial={definition} />
    </SettingsFrame>
  );
}
