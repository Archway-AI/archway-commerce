import { ProductThumb } from "@/components/inv-ui/product-thumb.tsx";
import type { Metadata } from "next";
import Link from "next/link";
import { PlainBadge } from "../../../components/badges.tsx";
import { Page } from "../../../components/page.tsx";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { collectionChannelSummary, summarizeCollectionRuleSet } from "../../../lib/collection-save.ts";
import { collectionDetailHref, collectionNewHref } from "../../../lib/collections-nav.ts";
import { engineOrgFetch } from "../../../lib/engine.ts";
import { pageHrefs } from "../../../lib/index-query.ts";
import type { RuleSet } from "../../../lib/inv/collection-rules.ts";
import { RowLink, flat } from "../../../lib/list-page.tsx";
import { requireServerSession } from "../../../lib/principal.ts";
import { pagingQuery } from "../../../lib/reads.ts";
import { savedViewsFor } from "../../../lib/views.ts";

export const metadata: Metadata = { title: "Collections" };
export const dynamic = "force-dynamic";

type CollectionRow = {
  id: string;
  handle: string;
  title: string;
  imageUrl: string | null;
  kind: "manual" | "smart";
  ruleSet?: RuleSet | null;
  productsCount: number;
  publishedAt: string | null;
  version: number;
};

export default async function CollectionsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireServerSession();
  const params = flat(await searchParams);
  const query = pagingQuery(params, {
    q: params.q ?? "",
    kind: params.kind ?? "",
    status: params.status ?? "",
    sort: params.sort ?? "title_asc",
  });
  const [res, views] = await Promise.all([
    engineOrgFetch<{ collections: CollectionRow[]; pageInfo: { nextCursor: string | null } }>(session, `/collections?${query.toString()}`),
    savedViewsFor(session, "collections"),
  ]);
  const items = res.ok ? res.data.collections : [];
  const now = new Date();

  const rows: IndexRow[] = items.map((c) => {
    const channel = collectionChannelSummary(c.publishedAt, now);
    const ruleSummary = summarizeCollectionRuleSet(c.kind === "smart" ? c.ruleSet : null);
    const detailHref = collectionDetailHref(c.id, params);
    return {
      id: c.id,
      label: c.title,
      version: c.version,
      sort: { title: c.title.toLowerCase(), products: c.productsCount },
      cells: {
        title: <div className="flex items-center gap-2 lg:min-w-72"><ProductThumb url={c.imageUrl} /><RowLink href={detailHref}>{c.title}</RowLink></div>,
        products: <span className="tabular-nums"><span className="stock-phone">Products · </span>{c.productsCount}</span>,
        channel: (
          <div className="commerce-row-status flex flex-wrap items-center gap-1.5 whitespace-nowrap">
            <PlainBadge label={channel.status === "scheduled" ? channel.label : "Online store"} tone={channel.status === "scheduled" ? "info" : "success"} />
          </div>
        ),
        conditions: (
          <Link
            href={detailHref}
            prefetch={false}
            className="block max-w-[340px] truncate text-[13px] text-muted hover:text-fg hover:underline"
            title={ruleSummary.rules.length > 0 ? ruleSummary.rules.join("\n") : ruleSummary.summary}
          >
            {c.kind === "smart" ? ruleSummary.summary : "Chosen by hand"}
          </Link>
        ),
      },
    };
  });
  const { prevHref, nextHref } = pageHrefs("/collections", params, res.ok ? res.data.pageInfo?.nextCursor ?? null : null);

  const createHref = collectionNewHref(params);

  return (
    <Page title="Collections" primary={{ label: "Create collection", action: "cm.collection.create", href: createHref }}>
      <IndexTable
        resource="collections"
        staffId={session.principal.id}
        serverSort
        defaultSort="title_asc"
        columns={[
          { key: "title", label: "Title", sortable: true },
          { key: "products", label: "Products", align: "right", sortable: true },
          { key: "channel", label: "Publishing" },
          { key: "conditions", label: "Product conditions" },
        ]}
        rows={rows}
        tabs={[
          { key: "manual", label: "Manual", query: "kind=manual" },
          { key: "smart", label: "Smart", query: "kind=smart" },
          { key: "scheduled", label: "Scheduled", query: "status=scheduled" },
        ]}
        filters={[
          { key: "kind", label: "Collection type", type: "select", options: [{ value: "manual", label: "Manual" }, { value: "smart", label: "Smart" }] },
          { key: "status", label: "Status", type: "select", options: [{ value: "published", label: "Published" }, { value: "scheduled", label: "Scheduled" }] },
        ]}
        params={params}
        views={views}
        selectionLink={{ label: "Bulk edit", action: "cm.collection.update", href: "/collections/bulk" }}
        bulkActions={[{ label: "Delete collections", overflow: true, action: "cm.collection.delete", method: "DELETE", path: "/collections/{id}?expectedVersion={version}", tone: "danger", confirm: "Delete {n} collection(s)? Products in these collections stay in the store." }]}
        prevHref={prevHref}
        nextHref={nextHref}
        empty={{ icon: "products", text: "Group your products into collections.", actionLabel: "Create collection", actionHref: createHref, actionName: "cm.collection.create" }}
        searchPlaceholder="Search collections"
        error={res.ok ? undefined : res.error}
      />
    </Page>
  );
}
