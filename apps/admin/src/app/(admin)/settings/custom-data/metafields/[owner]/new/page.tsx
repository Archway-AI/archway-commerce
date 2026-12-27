import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { LoadError, settingsSession } from "../../../../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../../../../components/settings-screen.tsx";
import { canWriteOwnerDefinition, ownerBySlug, type StandardMetafieldTemplateView } from "../../../../../../../lib/custom-data.ts";
import { engineOrgFetch } from "../../../../../../../lib/engine.ts";
import { MetafieldDefinitionForm } from "../../../metafield-definition-form.tsx";

export const metadata: Metadata = { title: "Add metafield definition" };
export const dynamic = "force-dynamic";

export default async function NewMetafieldDefinitionPage({ params }: { params: Promise<{ owner: string }> }) {
  const { owner: slug } = await params;
  const owner = ownerBySlug(slug);
  if (!owner) notFound();
  const gate = await settingsSession("Add metafield definition");
  if (gate.denied) return gate.denied;
  const { role, scopes } = gate.session.principal;
  const res = canWriteOwnerDefinition(role, scopes, owner)
    ? await engineOrgFetch<{ templates: StandardMetafieldTemplateView[] }>(gate.session, `/standard-metafield-definition-templates?ownerType=${owner.type}`)
    : null;
  return (
    <SettingsFrame title="Add definition" back={{ href: `/settings/custom-data/metafields/${owner.slug}`, label: `${owner.label} metafield definitions` }}>
      {res === null ? (
        <p role="alert" className="text-sm text-muted">
          {owner.writeScope === "write_settings"
            ? "You need permission to edit store settings to add a definition."
            : `You need permission to view store settings and edit ${owner.plural.toLowerCase()} to add a definition.`}
        </p>
      ) : (
        <>
          {!res.ok && <LoadError what="Standard definitions" />}
          <MetafieldDefinitionForm owner={owner} editable templates={res.ok ? res.data.templates.filter(t => t.ownerTypes.includes(owner.type)) : []} />
        </>
      )}
    </SettingsFrame>
  );
}
