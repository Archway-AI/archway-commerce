import type { Metadata } from "next";
import Link from "next/link";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { EmptyNote, Pill, SectionCard, SettingsFrame, primaryButton } from "../../../../components/settings-screen.tsx";
import { DEFINITION_OWNERS, typeLabel, type MetafieldDefinitionView, type MetaobjectDefinitionView } from "../../../../lib/custom-data.ts";
import { DefinitionFilters, filterDefinitions, type DefinitionQuery } from "./definition-filters.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";

export const metadata: Metadata = { title: "Custom fields" };
export const dynamic = "force-dynamic";

export default async function CustomDataPage({ searchParams }: { searchParams: Promise<DefinitionQuery> }) {
  const gate = await settingsSession("Metafields and metaobjects");
  if (gate.denied) return gate.denied;
  const [metafields, metaobjects] = await Promise.all([
    engineOrgFetch<{ definitions: MetafieldDefinitionView[] }>(gate.session, "/metafield-definitions"),
    engineOrgFetch<{ definitions: MetaobjectDefinitionView[] }>(gate.session, "/metaobject-definitions"),
  ]);
  const query = await searchParams;
  const definitions = metaobjects.ok ? filterDefinitions(metaobjects.data.definitions, query) : [];
  const count = (type: string) => (metafields.ok ? metafields.data.definitions.filter((d) => d.ownerType === type).length : 0);

  const resource = (o: typeof DEFINITION_OWNERS[number]) => {
    const total = count(o.type);
    return <SummaryRow key={o.type} label={o.plural} aside={total ? `${total} ${total === 1 ? "field" : "fields"}` : "No fields"} href={`/settings/custom-data/metafields/${o.slug}`} />;
  };

  return (
    <SettingsFrame title="Custom fields">
      <SectionCard title="Metafield definitions" description="A definition describes one extra field on a resource, so staff see the right input and values are checked.">
        {!metafields.ok ? (
          <LoadError what="Metafield definitions" />
        ) : (
          <SummaryList label="Metafield definitions">
            {DEFINITION_OWNERS.map(resource)}
          </SummaryList>
        )}
      </SectionCard>
      {metafields.ok && count("PRODUCT") > 0 && <SectionCard title="Product fields">
        <div className="settings-rows min-w-0 max-w-full overflow-x-auto">
        <table className="w-full text-left text-sm [&_td]:px-2 [&_td]:py-3 [&_th]:px-2 sm:[&_td]:px-4 sm:[&_th]:px-4">
          <thead className="border-b border-line text-xs text-muted [&_th]:py-2 [&_th]:font-normal">
            <tr><th scope="col" className="sm:w-3/5">Name</th><th scope="col">Type</th><th scope="col" className="whitespace-nowrap text-right">Used in</th><th scope="col" className="w-px"><span className="sr-only">Pin</span></th></tr>
          </thead>
          <tbody className="divide-y divide-line">{metafields.data.definitions.filter(d => d.ownerType === "PRODUCT").map(d => (
            <tr key={d.id}><td><Link prefetch={false} className="font-medium hover:underline" href={`/settings/custom-data/metafields/products/${d.id}`}>{d.name}</Link></td>
              <td>{typeLabel(d.type)}</td><td className="text-right tabular-nums">{d.metafieldsCount ?? "—"}</td>
              <td className="text-right">{d.pinnedPosition != null && <span className="whitespace-nowrap rounded bg-hover px-2 py-1 text-xs text-muted">Pinned</span>}</td></tr>
          ))}</tbody>
        </table>
        </div>
      </SectionCard>}
      <SectionCard
        title="Content types"
        description="A metaobject is your own content type, such as a size chart or a designer profile."
        actions={<Link href="/settings/custom-data/metaobjects/new" className={`inline-flex items-center justify-center ${primaryButton}`}>Add definition</Link>}
      >
        {!metaobjects.ok ? (
          <LoadError what="Metaobject definitions" />
        ) : metaobjects.data.definitions.length === 0 ? (
          <EmptyNote title="No content types yet">A definition describes your own content type: its name and the fields each entry holds.</EmptyNote>
        ) : (
          <div className="space-y-3">
            <DefinitionFilters query={query} href="/settings/custom-data" />
            <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-line text-xs text-muted">
                    <th className="py-2 pr-3 font-medium">Definition name</th>
                    <th className="py-2 text-right font-medium">Entries</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {definitions.length === 0 && <tr><td colSpan={2} className="py-4 text-muted">No matching definitions</td></tr>}
                  {definitions.map((d) => (
                    <tr key={d.id}>
                      <td className="py-2.5 pr-3">
                        <Link href={`/settings/custom-data/metaobjects/${d.id}`} className="font-medium text-fg underline-offset-4 hover:underline">{d.name}</Link>
                        {!d.storefrontAccess && <span className="ml-2"><Pill>Not on storefront</Pill></span>}
                      </td>
                      <td className="py-2.5 text-right tabular-nums text-muted">{d.entriesCount}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </SectionCard>
    </SettingsFrame>
  );
}
