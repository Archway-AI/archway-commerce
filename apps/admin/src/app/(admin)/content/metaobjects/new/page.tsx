import MetaobjectsPage from "../page.tsx";
import type { Metadata } from "next";
import Link from "next/link";
import { BUTTON_SECONDARY, Page } from "../../../../../components/page.tsx";
import { Card } from "../../../../../components/ui.tsx";
import type { MetaobjectDefinitionView } from "../../../../../lib/custom-data.ts";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { EditorPanel } from "../../../../../components/editor-panel.tsx";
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
      <>
      <MetaobjectsPage searchParams={Promise.resolve({})} />
        <EditorPanel title="Choose a content type" back="/content/metaobjects" footer={<Link href="/content/metaobjects" className={BUTTON_SECONDARY}>Cancel</Link>}>
        {definitions.length === 0 ? (
          <Card>
            <p className="text-sm text-muted">Create a definition before adding entries.</p>
            <Link href="/content/metaobjects?definition=new" className="mt-2 inline-block text-sm font-medium underline">
              Add definition
            </Link>
          </Card>
        ) : (
          <>
            <ul>
              {definitions.map((def) => (
                <li key={def.id} title={def.type} className="flex items-center justify-between gap-3 py-2.5">
                  <div>
                    <Link href={`/content/metaobjects/new?type=${encodeURIComponent(def.type)}`} className="text-sm text-fg hover:underline">
                      {def.name}
                    </Link>

                  </div>
                  <Link
                    href={`/content/metaobjects/new?type=${encodeURIComponent(def.type)}`}
                    className={BUTTON_SECONDARY}
                  >
                    Add entry
                  </Link>
                </li>
              ))}
            </ul>
          </>
        )}
        </EditorPanel>
      </>
    );
  }

  return (
    <>
      <MetaobjectsPage searchParams={Promise.resolve({})} />
      <MetaobjectEntryForm mode="create" definition={selected} />
    </>
  );
}
