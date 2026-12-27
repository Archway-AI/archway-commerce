import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { LoadError, settingsSession } from "../../../../../../components/settings-gate.tsx";
import { EmptyNote, Pill, SectionCard, SettingsFrame, primaryButton } from "../../../../../../components/settings-screen.tsx";
import { DefinitionFilters, filterDefinitions, type DefinitionQuery } from "../../definition-filters.tsx";
import { DefinitionRowActions } from "../../definition-actions.tsx";
import { canWrite } from "../../../../../../lib/staff-roles.ts";
import { canWriteOwnerDefinition, isAppMetafield, ownerBySlug, typeLabel, usedIn, type MetafieldDefinitionView } from "../../../../../../lib/custom-data.ts";
import { engineOrgFetch } from "../../../../../../lib/engine.ts";

export const metadata: Metadata = { title: "Metafield definitions" };
export const dynamic = "force-dynamic";

export default async function MetafieldDefinitionsPage({ params, searchParams }: { params: Promise<{ owner: string }>; searchParams: Promise<DefinitionQuery> }) {
  const { owner: slug } = await params;
  const owner = ownerBySlug(slug);
  if (!owner) notFound();
  const gate = await settingsSession(`${owner.label} metafield definitions`);
  if (gate.denied) return gate.denied;
  const { role, scopes } = gate.session.principal;
  const canAdd = canWriteOwnerDefinition(role, scopes, owner);
  const canPin = owner.type !== "SHOP" && canWrite(role, scopes, "write_settings", true);
  const res = await engineOrgFetch<{ definitions: MetafieldDefinitionView[] }>(gate.session, `/metafield-definitions?ownerType=${owner.type}`);

  const query = await searchParams;
  const definitions = res.ok ? filterDefinitions(res.data.definitions, query) : [];

  return (
    <SettingsFrame
      title={`${owner.label} metafield definitions`}
      back={{ href: "/settings/custom-data", label: "Metafields and metaobjects" }}
      actions={canAdd && <Link href={`/settings/custom-data/metafields/${owner.slug}/new`} className={`inline-flex items-center justify-center ${primaryButton}`}>Add definition</Link>}
    >
      {!res.ok ? (
        <LoadError what="Definitions" />
      ) : res.data.definitions.length === 0 ? (
        <EmptyNote title={`No ${owner.label.toLowerCase()} definitions yet`}>{`Definitions give ${owner.plural.toLowerCase()} extra fields with types and rules.`}</EmptyNote>
      ) : (
        <SectionCard>
          <DefinitionFilters query={query} href={`/settings/custom-data/metafields/${owner.slug}`} />
          <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-line text-xs text-muted">
                  <th className="py-2 pr-3 font-medium">Definition name</th>
                  <th className="hidden py-2 pr-3 font-medium sm:table-cell">Type</th>
                  <th className="py-2 pr-3 font-medium">Used in</th>
                  <th className="w-10 py-2 text-right font-medium"><span className="sr-only">Pin</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {definitions.length === 0 && <tr><td colSpan={4} className="py-4 text-muted">No matching definitions</td></tr>}
                {definitions.map((d) => (
                  <tr key={d.id}>
                    <td className="py-2.5 pr-3">
                      <Link href={`/settings/custom-data/metafields/${owner.slug}/${d.id}`} className="font-medium text-fg underline-offset-4 hover:underline">{d.name}</Link>
                      {d.standardTemplateId && <span className="ml-2"><Pill>Standard</Pill></span>}
                      {d.categoryIds?.length ? <span className="block text-xs text-muted">{d.categoryIds.length === 1 ? "1 category" : `${d.categoryIds.length} categories`}</span> : null}
                      {d.pinnedPosition !== null && <span className="sr-only"> Pinned</span>}
                      <span className="block text-xs text-muted sm:hidden">{typeLabel(d.type)}</span>
                    </td>
                    <td className="hidden py-2.5 pr-3 text-muted sm:table-cell">{typeLabel(d.type)}</td>
                    <td className="py-2.5 pr-3 text-muted">{usedIn(owner, d.metafieldsCount)}</td>
                    <td className="py-2.5 text-right">{canPin && !isAppMetafield(d) && d.access?.admin === "MERCHANT_READ_WRITE" && <DefinitionRowActions id={d.id} version={d.version} name={d.name} pinned={d.pinnedPosition !== null} />}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </SectionCard>
      )}
      {owner.type !== "SHOP" && <p className="text-xs text-muted">New pins go to the end of the pinned list on the {owner.label.toLowerCase()} page. Each list holds up to 20 definitions.</p>}
    </SettingsFrame>
  );
}
