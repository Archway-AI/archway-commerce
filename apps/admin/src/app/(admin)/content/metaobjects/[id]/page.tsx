import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Page } from "../../../../../components/page.tsx";
import type { MetaobjectDefinitionView } from "../../../../../lib/custom-data.ts";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import { entryDisplayName, type MetaobjectEntryView } from "../../../../../lib/metaobjects.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { MetaobjectEntryForm } from "../metaobject-entry-form.tsx";

export const metadata: Metadata = { title: "Edit metaobject entry" };
export const dynamic = "force-dynamic";

export default async function EditMetaobjectEntryPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const session = await requireServerSession();
  const { id } = await params;
  const [defsRes, entriesRes] = await Promise.all([
    engineOrgFetch<{ definitions: MetaobjectDefinitionView[] }>(session, "/metaobject-definitions"),
    engineOrgFetch<{ metaobjects: MetaobjectEntryView[] }>(session, "/metaobjects"),
  ]);

  const back = [{ label: "Metaobjects", href: "/content/metaobjects" }];
  if (!defsRes.ok || !entriesRes.ok) {
    return (
      <Page title="Metaobject entry" breadcrumb={back}>
        <div role="alert" className="banner banner-err">Could not load metaobject entry.</div>
      </Page>
    );
  }

  const entry = entriesRes.data.metaobjects.find((e) => e.id === id);
  if (!entry) notFound();
  const definition = defsRes.data.definitions.find((d) => d.id === entry.definitionId || d.type === entry.type);
  if (!definition) notFound();

  return (
    <Page
      title={entryDisplayName(entry, definition)}
      subtitle={`${definition.name} (${definition.type})`}
      breadcrumb={back}
    >
      <MetaobjectEntryForm mode="edit" definition={definition} entry={entry} />
    </Page>
  );
}
