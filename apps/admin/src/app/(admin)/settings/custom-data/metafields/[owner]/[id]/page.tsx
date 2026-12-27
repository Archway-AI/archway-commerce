import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { LoadError, settingsSession } from "../../../../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../../../../components/settings-screen.tsx";
import { canWrite } from "../../../../../../../lib/staff-roles.ts";
import { canWriteOwnerDefinition, ownerBySlug, type MetafieldDefinitionView } from "../../../../../../../lib/custom-data.ts";
import { engineOrgFetch } from "../../../../../../../lib/engine.ts";
import { MetafieldDefinitionForm } from "../../../metafield-definition-form.tsx";

export const metadata: Metadata = { title: "Metafield definition" };
export const dynamic = "force-dynamic";

export default async function MetafieldDefinitionPage({ params }: { params: Promise<{ owner: string; id: string }> }) {
  const { owner: slug, id } = await params;
  const owner = ownerBySlug(slug);
  if (!owner) notFound();
  const gate = await settingsSession("Metafield definition");
  if (gate.denied) return gate.denied;
  const res = await engineOrgFetch<MetafieldDefinitionView>(gate.session, `/metafield-definitions/${encodeURIComponent(id)}`);
  if (!res.ok && res.status === 404) notFound();
  const back = { href: `/settings/custom-data/metafields/${owner.slug}`, label: `${owner.label} metafield definitions` };
  if (!res.ok) return <SettingsFrame title="Metafield definition" back={back}><LoadError what="The definition" /></SettingsFrame>;
  if (res.data.ownerType !== owner.type) notFound();
  const { role, scopes } = gate.session.principal;
  const manageSettings = canWrite(role, scopes, "write_settings", true);
  const editable = res.data.standardTemplateId ? manageSettings : canWriteOwnerDefinition(role, scopes, owner);
  return (
    <SettingsFrame title={res.data.name} subtitle={res.data.standardTemplateId ? undefined : `${res.data.namespace}.${res.data.key}`} back={back}>
      <MetafieldDefinitionForm owner={owner} initial={res.data} editable={editable} canDelete={manageSettings} />
    </SettingsFrame>
  );
}
