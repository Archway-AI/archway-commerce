import type { Metadata } from "next";
import Link from "next/link";
import { Page } from "../../../../../components/page.tsx";
import { Card } from "../../../../../components/ui.tsx";
import type { MetaobjectDefinitionView } from "../../../../../lib/custom-data.ts";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { MetaobjectEntryForm } from "../metaobject-entry-form.tsx";

export const metadata: Metadata = { title: "New metaobject entry" };
export const dynamic = "force-dynamic";

export default async function NewMetaobjectEntryPage({
  searchParams,
}: {
  searchParams: Promise<{ type?: string }>;
}) {
  const session = await requireServerSession();
  const { type } = await searchParams;
  const defsRes = await engineOrgFetch<{ definitions: MetaobjectDefinitionView[] }>(session, "/metaobject-definitions");
  const definitions = defsRes.ok ? defsRes.data.definitions : [];
  const selected = type ? definitions.find((d) => d.type === type) : definitions.length === 1 ? definitions[0] : undefined;
  const back = [{ label: "Metaobjects", href: "/content/metaobjects" }];

  if (!defsRes.ok) {
    return (
      <Page title="New metaobject entry" breadcrumb={back}>
        <div role="alert" className="banner banner-err">Could not load definitions: {defsRes.error}</div>
      </Page>
    );
  }

  if (!selected) {
    return (
      <Page title="Choose a definition" breadcrumb={back}>
        {definitions.length === 0 ? (
          <Card>
            <p className="text-sm text-muted">Create a metaobject definition first before adding entries.</p>
            <Link href="/settings/custom-data/metaobjects/new" className="mt-2 inline-block text-sm font-medium underline">
              Add definition
            </Link>
          </Card>
        ) : (
          <Card title="Select content type">
            <ul className="divide-y divide-line">
              {definitions.map((def) => (
                <li key={def.id} className="flex items-center justify-between gap-3 py-2.5">
                  <div>
                    <Link href={`/content/metaobjects/new?type=${encodeURIComponent(def.type)}`} className="font-medium text-fg hover:underline">
                      {def.name}
                    </Link>
                    <p className="font-mono text-xs text-muted">{def.type}</p>
                  </div>
                  <Link
                    href={`/content/metaobjects/new?type=${encodeURIComponent(def.type)}`}
                    className="text-xs font-medium text-fg underline underline-offset-4"
                  >
                    Create entry
                  </Link>
                </li>
              ))}
            </ul>
          </Card>
        )}
      </Page>
    );
  }

  return (
    <Page title={`Add ${selected.name} entry`} breadcrumb={back}>
      <MetaobjectEntryForm mode="create" definition={selected} />
    </Page>
  );
}
