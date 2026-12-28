import type { Metadata } from "next";
import { Page } from "../../../components/page.tsx";
import { CsvImportDialogButton } from "../../../components/csv-import-dialog.tsx";
import { ExportDialogButton } from "../../../components/export-dialog.tsx";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { ProductStatusBadge } from "../../../components/badges.tsx";
import { engineOrgFetch } from "../../../lib/engine.ts";
import { formatInt } from "../../../lib/format.ts";
import { mediaPreviewUrl } from "../../../lib/media-list.ts";
import { pageHrefs } from "../../../lib/index-query.ts";
import { RowLink, flat } from "../../../lib/list-page.tsx";
import { requireServerSession } from "../../../lib/principal.ts";
import { loadProducts } from "../../../lib/reads.ts";
import { stockTotal } from "../../../lib/variant-grid.ts";
import { savedViewsFor } from "../../../lib/views.ts";

export const metadata: Metadata = { title: "Products" };
export const dynamic = "force-dynamic";


function inventoryCell(variants: { onHand?: number | null; available?: number | null }[] | undefined) {
  if (!variants || variants.length === 0) return "—";
  const { tracked, total } = stockTotal(variants);
  if (tracked === 0) return <span className="text-muted">Not counted</span>;
  const available = variants.filter(v => typeof v.available === "number").length;
  const units = available === tracked ? "ready to sell" : available === 0 ? "in stock" : "units (mixed inventory counts)";
  const tail = variants.length > 1 ? ` for ${formatInt(tracked)} ${tracked === 1 ? "variant" : "variants"}` : "";
  return (
    <span className="whitespace-normal wrap-anywhere tabular-nums">
      <span className={total <= 0 ? "text-danger" : ""}>{formatInt(total)} {units}</span>
      {tail}
    </span>
  );
}

export default async function ProductsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireServerSession();
  const params = flat(await searchParams);
  const [loaded, views, collectionsRes] = await Promise.all([
    loadProducts(session, params),
    savedViewsFor(session, "products"),
    engineOrgFetch<{ collections: { id: string; title: string; version?: number; kind?: string; ruleSet?: unknown }[] }>(session, "/collections?limit=100"),
  ]);
  const manualCollections = (collectionsRes.ok ? collectionsRes.data.collections : [])
    .filter((c) => c.kind !== "smart" && !c.ruleSet)
    .map((c) => ({ id: c.id, title: c.title, version: c.version ?? 1 }));

  // The engine applies every filter (status, search, vendor, type and tag) across all pages, the same way its CSV export does.
  const items = loaded.items;
  const complete = !loaded.error && !loaded.nextCursor && !params.cursor && !params.status;
  const statusLabel = (status: string, label: string) => complete
    ? `${label} ${items.filter(item => item.status === status).length}` : label;

  const rows: IndexRow[] = items.map((p) => {
    const variants = p.variants ?? [];
    const option = variants.length > 1 ? `${formatInt(variants.length)} variants` : variants[0]?.title;
    const categoryLabel = p.categoryName ?? p.categoryId ?? "";
    const categoryTitle = p.categoryFullName && p.categoryFullName !== categoryLabel ? p.categoryFullName : categoryLabel;
    return {
      id: p.id,
      label: p.title,
      version: p.version,
      sort: {
        title: p.title.toLowerCase(),
        status: p.status,
        category: categoryLabel.toLowerCase(),
        type: p.productType ?? "",
        vendor: p.vendor ?? "",
      },
      cells: {
        title: (
          <span className="flex items-center gap-2.5">
            {p.imageUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={mediaPreviewUrl(p.imageUrl)}
                alt=""
                className="size-7 rounded-[var(--radius-sm)] border border-line object-cover"
              />
            ) : (
              <span className="block size-7 shrink-0 rounded-[var(--radius-sm)] border border-line bg-surface-strong" aria-hidden />
            )}
            <span className="min-w-0 wrap-anywhere"><RowLink href={`/products/${p.id}`} strong={false}>{p.title}</RowLink>
            {option && option !== "Default Title" && <span className="block text-[13px] text-muted">{option}</span>}
            {categoryLabel ? <span className="block text-xs text-muted" title={categoryTitle}>{categoryLabel}</span> : null}</span>
          </span>
        ),
        status: p.status === "active" ? <span className="text-sm text-muted">Active</span> : <ProductStatusBadge status={p.status} />,
        inventory: inventoryCell(p.variants),
        category: categoryLabel ? (
          <span className="block max-w-[220px] truncate" title={categoryTitle}>
            {categoryLabel}
          </span>
        ) : "",
        channels: "Unknown",
        catalogs: "Unknown",
        type: p.productType ?? "",
        vendor: p.vendor ?? "",
      },
    };
  });
  const { prevHref, nextHref } = pageHrefs("/products", params, loaded.nextCursor);
  const bulkEdit = { label: "Bulk edit", action: "cm.product.bulk_edit", href: "/products/bulk" };
  const setStatus = (label: string, status: "active" | "draft" | "unlisted" | "archived", tone?: "danger") => ({
    label,
    action: "cm.product.bulk_status",
    kind: "batch" as const,
    method: "POST" as const,
    path: "/products/bulk-status",
    body: { status },
    ...(tone ? { tone } : {}),
    confirm: {
      active: "Activate {n} selected products? They can appear in the store when published.",
      draft: "Set {n} selected products to draft? Customers cannot buy them in the store.",
      unlisted: "Unlisted products can only be found through their direct links.",
      archived: "Archive {n} product(s)? They will no longer be available in the store.",
    }[status],
  });

  return (
    <Page
      title="Products"
      secondary={[
        { ...bulkEdit, label: "Bulk edit page", href: `${bulkEdit.href}?ids=${items.map(p => p.id).join(",")}`, disabled: !items.length, variant: "outline" },
        <CsvImportDialogButton
          key="import"
          resource="products"
          entityPlural="products"
          shopCurrency={session.principal.currency}
        />,
        <ExportDialogButton
          key="export"
          resource="products"
          entityPlural="products"
          params={params}
          action="products.export"
        />,
      ]}
      primary={{ label: "Add product", action: "cm.product.create", href: "/products/new" }}
    >
      <IndexTable
        resource="products"
        staffId={session.principal.id}
        columns={[
          { key: "title", label: "Product", sortable: true },
          { key: "status", label: "Status", sortable: true },
          { key: "inventory", label: "In stock" },
          { key: "category", label: "Category", defaultHidden: true, sortable: true },
          { key: "channels", label: "Channels", align: "right", defaultHidden: true },
          { key: "catalogs", label: "Catalogs", align: "right", defaultHidden: true },
          { key: "type", label: "Type", sortable: true },
          { key: "vendor", label: "Vendor", defaultHidden: true, sortable: true },
        ]}
        rows={rows}
        allCount={complete ? items.length : undefined}
        tabs={[
          { key: "active", label: statusLabel("active", "Active"), query: "status=active" },
          { key: "draft", label: statusLabel("draft", "Draft"), query: "status=draft" },
          { key: "unlisted", label: statusLabel("unlisted", "Unlisted"), query: "status=unlisted" },
          { key: "archived", label: statusLabel("archived", "Archived"), query: "status=archived" },
        ]}
        filters={[
          {
            key: "status",
            label: "Status",
            type: "select",
            options: [
              { value: "active", label: "Active" },
              { value: "draft", label: "Draft" },
              { value: "unlisted", label: "Unlisted" },
              { value: "archived", label: "Archived" },
            ],
          },
          { key: "vendor", label: "Vendor", type: "text" },
          { key: "type", label: "Product type", type: "text" },
          { key: "tag", label: "Tagged with", type: "text" },
        ]}
        params={params}
        views={views}
        availableTags={[...new Set(items.flatMap((p) => p.tags ?? []))]}
        availableCollections={manualCollections}
        selectAllConfig={{
          listPath: "/products",
          responseKey: "products",
          query: {
            status: params.status ?? "",
            vendor: params.vendor ?? "",
            type: params.type ?? "",
            tag: params.tag ?? "",
            q: params.q ?? "",
            sort: params.sort?.trim() || "created_desc",
          },
        }}
        selectionLink={bulkEdit}
        bulkActions={[
          setStatus("Set as draft", "draft"),
          setStatus("Set as active", "active"),
          {
            label: "Add tags",
            action: "cm.tags.bulk_update",
            kind: "tags",
            tagMode: "add",
            tagResource: "product",
            method: "POST",
            path: "/tags/bulk",
          },
          { ...setStatus("Set as unlisted", "unlisted"), overflow: true },
          { ...setStatus("Archive products", "archived"), overflow: true },
          ...(manualCollections.length > 0
            ? [
                {
                  label: "Add to collection",
                  action: "cm.collection.update",
                  kind: "collection" as const,
                  collectionMode: "add" as const,
                  method: "PUT" as const,
                  path: "/collections/{collectionId}/products/{id}",
                  overflow: true,
                },
                {
                  label: "Remove from collection",
                  action: "cm.collection.update",
                  kind: "collection" as const,
                  collectionMode: "remove" as const,
                  method: "DELETE" as const,
                  path: "/collections/{collectionId}/products/{id}",
                  overflow: true,
                },
              ]
            : []),
          {
            label: "Remove tags",
            action: "cm.tags.bulk_update",
            kind: "tags",
            tagMode: "remove",
            tagResource: "product",
            method: "POST",
            path: "/tags/bulk",
            overflow: true,
          },
          {
            label: "Delete products",
            action: "cm.product.delete",
            method: "DELETE",
            path: "/products/{id}?expectedVersion={version}",
            tone: "danger",
            confirm: "The selected products will be deleted if eligible. This cannot be undone.",
            overflow: true,
          },
        ]}
        prevHref={prevHref}
        nextHref={nextHref}
        empty={{ icon: "products", text: "Add your first product to start selling.", actionLabel: "Add product", actionHref: "/products/new", actionName: "cm.product.create" }}
        searchPlaceholder="Search products"
        error={loaded.error}
      />
    </Page>
  );
}
