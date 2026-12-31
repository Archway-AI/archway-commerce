import type { Metadata } from "next";
import { Page } from "../../../../components/page.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import type { CollectionBulkRow } from "../../../../lib/resource-bulk.ts";
import { CollectionBulkEditor } from "./collection-bulk-editor.tsx";

export const metadata: Metadata = { title: "Bulk edit collections" };
export const dynamic = "force-dynamic";

type BatchCollectionRow = {
  id: string;
  version: number;
  title: string;
  handle: string;
  sortOrder: string;
  seo?: { title: string | null; description: string | null };
};

export default async function CollectionBulkPage({
  searchParams,
}: {
  searchParams: Promise<{ ids?: string }>;
}) {
  const session = await requireServerSession();
  const { ids } = await searchParams;
  let targetIds = (ids ?? "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 50);

  if (targetIds.length === 0) {
    const listRes = await engineOrgFetch<{ collections: { id: string }[] }>(session, "/collections?limit=25");
    targetIds = listRes.ok ? listRes.data.collections.map((c) => c.id) : [];
  }

  let loaded: BatchCollectionRow[] = [];
  if (targetIds.length > 0) {
    const batchRes = await engineOrgFetch<{ collections: BatchCollectionRow[] }>(
      session,
      `/collections?ids=${encodeURIComponent(targetIds.join(","))}&limit=${targetIds.length}`,
    );
    if (batchRes.ok) {
      const byId = new Map(batchRes.data.collections.map((c) => [c.id, c]));
      loaded = targetIds.map((id) => byId.get(id)).filter((c): c is BatchCollectionRow => Boolean(c));
    }
  }
  const rows: CollectionBulkRow[] = loaded.map((c) => ({
    id: c.id,
    version: c.version,
    title: c.title,
    handle: c.handle,
    sortOrder: c.sortOrder,
    seoTitle: c.seo?.title ?? "",
    seoDescription: c.seo?.description ?? "",
  }));

  return (
    <Page title={`Edit ${rows.length} ${rows.length === 1 ? "collection" : "collections"}`} breadcrumb={[{ label: "Collections", href: "/collections" }]} fullWidth>
      <CollectionBulkEditor initialRows={rows} />
    </Page>
  );
}
