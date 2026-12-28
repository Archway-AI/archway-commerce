import { Card, CardHeader, CardTitle, Disclosure } from "@archwayai/ui/ui";
import { SettingsTabs } from "../../../../components/settings-tabs.tsx";
import { typeLabel } from "../../../../lib/custom-data.ts";
import type { Metadata } from "next";
import Link from "next/link";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { EmptyNote, Pill, SectionCard, SettingsFrame, primaryButton } from "../../../../components/settings-screen.tsx";
import { DEFINITION_OWNERS, type MetafieldDefinitionView, type MetaobjectDefinitionView } from "../../../../lib/custom-data.ts";
import { DefinitionFilters, filterDefinitions, type DefinitionQuery } from "./definition-filters.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";

export const metadata: Metadata = { title: "Metafields and metaobjects" };
export const dynamic = "force-dynamic";

const primaryOwners = new Set(["PRODUCT", "PRODUCTVARIANT", "COLLECTION", "CUSTOMER", "ORDER"]);

export default async function CustomDataPage({ searchParams }: { searchParams: Promise<DefinitionQuery & { tab?: string }> }) {
  const gate = await settingsSession("Metafields and metaobjects");
  if (gate.denied) return gate.denied;
  const [metafields, metaobjects] = await Promise.all([
    engineOrgFetch<{ definitions: MetafieldDefinitionView[] }>(gate.session, "/metafield-definitions"),
    engineOrgFetch<{ definitions: MetaobjectDefinitionView[] }>(gate.session, "/metaobject-definitions"),
  ]);
  const query = await searchParams;
  const definitions = metaobjects.ok ? filterDefinitions(metaobjects.data.definitions, query) : [];
  const types = query.tab === "types" || !!(query.q || query.access);
  const count = (type: string) => (metafields.ok ? metafields.data.definitions.filter((d) => d.ownerType === type).length : 0);

  const resource = (o: typeof DEFINITION_OWNERS[number]) => {
    const total = count(o.type);
    return <SummaryRow key={o.type} label={o.plural} aside={total ? `${total} ${total === 1 ? "field" : "fields"}` : "No fields"} href={`/settings/custom-data/metafields/${o.slug}`} />;
  };

  return (
    <SettingsFrame wide title="Custom fields" actions={<Link href={types ? "/settings/custom-data/metaobjects/new" : "/settings/custom-data/metafields/products/new"} className={primaryButton}>Add definition</Link>}>
      <SettingsTabs group="fields" active={types ? "/settings/custom-data?tab=types" : "/settings/custom-data"} />
      {!types ? <>
      <SectionCard>
        {!metafields.ok ? (
          <LoadError what="Metafield definitions" />
        ) : (
          <SummaryList label="Metafield definitions">
            {DEFINITION_OWNERS.filter(o => primaryOwners.has(o.type)).map(resource)}
          </SummaryList>
        )}
      </SectionCard>
      {metafields.ok && count("PRODUCT") > 0 && <Card>
        <CardHeader><CardTitle>Product fields</CardTitle></CardHeader>
        <div className="min-w-0 max-w-full overflow-x-auto"><table className="w-full text-left text-sm [&_td]:px-2 [&_td]:py-3 [&_th]:px-2 sm:[&_td]:px-4 sm:[&_th]:px-4">
          <thead className="border-b border-line text-xs text-muted [&_th]:py-2 [&_th]:font-normal">
            <tr><th className="sm:w-3/5">Name</th><th>Type</th><th className="whitespace-nowrap text-right">Used in</th><th className="w-px"><span className="sr-only">Pin</span></th></tr>
          </thead>
          <tbody className="divide-y divide-line">{metafields.data.definitions.filter(d => d.ownerType === "PRODUCT").map(d => (
            <tr key={d.id}><td><Link href={`/settings/custom-data/metafields/products/${d.id}`}>{d.name}</Link></td>
              <td>{typeLabel(d.type)}</td><td className="text-right tabular-nums">{d.metafieldsCount ?? "—"}</td>
              <td className="text-right">{d.pinnedPosition !== null && <span className="whitespace-nowrap rounded bg-hover px-2 py-1 text-xs text-muted">Pinned</span>}</td></tr>
          ))}</tbody>
        </table></div>
      </Card>}
      {metafields.ok && <Disclosure summary="More">
        <SummaryList label="Other fields">
          {DEFINITION_OWNERS.filter(o => !primaryOwners.has(o.type)).map(resource)}
        </SummaryList>
      </Disclosure>}
      </> : <SectionCard
        title="Content types"
        actions={<Link href="/content/metaobjects" className="text-sm underline">View entries</Link>}
      >
        {!metaobjects.ok ? (
          <LoadError what="Metaobject definitions" />
        ) : metaobjects.data.definitions.length === 0 ? (
          <EmptyNote title="No content types yet">A definition describes your own content type: its name and the fields each entry holds.</EmptyNote>
        ) : (
          <div className="space-y-3">
            <DefinitionFilters query={query} href="/settings/custom-data" />
            <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
              <div className="min-w-0 max-w-full overflow-x-auto"><table className="w-full text-left text-sm">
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
              </table></div>
            </div>
          </div>
        )}
      </SectionCard>}
    </SettingsFrame>
  );
}
