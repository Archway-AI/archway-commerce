import { storefrontHost } from "../../checkout-links/link-info.tsx";
import type { Metadata } from "next";
import Link from "next/link";
import { Layers } from "lucide-react";
import { PageFrame } from "../../../../components/inv-ui/page-frame.tsx";
import { btn } from "../../../../components/inv-ui/styles.ts";
import { safeCollectionsReturnHref } from "../../../../lib/collections-nav.ts";
import { getCollection } from "../../../../lib/inv/catalog.ts";
import { flat } from "../../../../lib/list-page.tsx";
import { requireServerSession } from "../../../../lib/principal.ts";
import { CollectionEditor } from "./collection-editor.tsx";

export const metadata: Metadata = { title: "Edit collection" };
export const dynamic = "force-dynamic";

export default async function CollectionPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requireServerSession();
  const { id } = await params;
  const backHref = safeCollectionsReturnHref(flat(await searchParams).returnTo);
  const [collection, host] = await Promise.all([getCollection(session, id), storefrontHost(session)]);
  if (!collection) {
    return (
      <PageFrame title="Collection not found" back={{ href: backHref, label: "Collections" }}>
        <div className="rounded-[var(--radius-lg)] border border-line bg-surface px-4 py-10 text-center">
          <Layers className="mx-auto size-6 text-dim" aria-hidden />
          <p className="mt-2 text-sm font-medium text-fg">This collection does not exist</p>
          <p className="mt-1 text-sm text-muted">It may have been deleted, or the link is wrong.</p>
          <Link href={backHref} className={`${btn.secondary} mt-4`}>
            Back to collections
          </Link>
        </div>
      </PageFrame>
    );
  }
  return <CollectionEditor collection={collection} storeHost={host} backHref={backHref} />;
}
