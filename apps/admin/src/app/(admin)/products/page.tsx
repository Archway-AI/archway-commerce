import type { Metadata } from "next";
import { Page } from "../../../components/page.tsx";
import { CsvImportDialogButton } from "../../../components/csv-import-dialog.tsx";
import { ExportDialogButton } from "../../../components/export-dialog.tsx";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { ProductStatusBadge } from "../../../components/badges.tsx";
import { MetricsStrip } from "../../../components/metrics-strip.tsx";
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

const RANGES = [{ key: "30d", label: "30 days" }, { key: "90d", label: "90 days" }];

type VariantStock = { onHand?: number | null; available?: number | null };

function inventoryCell(variants: VariantStock[] | undefined) {
  if (!variants?.length) return <span className="text-muted">Inventory unavailable</span>;

  // On hand can include reserved stock. Keep it separate when only some variants report availability.
  const variantCount = variants.length;
  const sellable = variants.filter(v => Number.isSafeInteger(v.available));
  const onHand = variants.filter(v => v.available == null && Number.isSafeInteger(v.onHand));
  const untracked = variants.filter(v => v.available === null && v.onHand === null).length;
  const missing = variantCount - sellable.length - onHand.length - untracked;
  if (untracked === variantCount) return <span className="text-muted">Inventory not tracked</span>;

  function quantity(rows: VariantStock[], label: string) {
    if (!rows.length) return null;
    const { total } = stockTotal(rows);
    if (!Number.isSafeInteger(total)) return <span className="block text-muted">Inventory unavailable</span>;
    const tail = variantCount > 1 ? ` for ${formatInt(rows.length)} ${rows.length === 1 ? "variant" : "variants"}` : "";
    return (
      <span className="block">
        <span className={total <= 0 ? "text-danger" : ""}>{formatInt(total)} {label}</span>
        {tail}
      </span>
    );
  }
  return (
    <span className="block max-w-52 whitespace-normal wrap-anywhere tabular-nums">
      {quantity(sellable, "in stock")}
      {quantity(onHand, "on hand")}
      {untracked > 0 && <span className="block text-muted">{formatInt(untracked)} {untracked === 1 ? "variant" : "variants"} not tracked</span>}
      {missing > 0 && <span className="block text-muted">Inventory unavailable for {formatInt(missing)} {missing === 1 ? "variant" : "variants"}</span>}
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

  const rows: IndexRow[] = items.map((p) => {
    const variants = p.variants ?? [];
    const subtitle = variants.length > 1 ? `${formatInt(variants.length)} variants` : variants[0]?.title?.trim();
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
            <span className="min-w-0 max-w-96 whitespace-normal wrap-anywhere">
              <RowLink href={`/products/${p.id}`} strong={false}>{p.title}</RowLink>
              {subtitle && subtitle !== p.title && subtitle !== "Default Title" && (
                <span className="block text-xs text-muted">{subtitle}</span>
              )}
            </span>
          </span>
        ),
        status: <ProductStatusBadge status={p.status} />,
        inventory: inventoryCell(p.variants),
        category: categoryLabel ? (
          <span className="block max-w-[220px] truncate" title={categoryTitle}>
            {categoryLabel}
          </span>
        ) : "",
        channels: <span className="text-muted">Not reported</span>,
        catalogs: <span className="text-muted">Not reported</span>,
        type: p.productType ?? "",
        vendor: p.vendor ?? "",
      },
    };
  });
  const { prevHref, nextHref } = pageHrefs("/products", params, loaded.nextCursor);
  const bulkEdit = { label: "Bulk edit", action: "cm.product.bulk_edit", href: "/products/bulk" };
  const setStatus = (label: string, status: string, tone?: "danger") => ({
    label,
    action: "cm.product.bulk_status",
    kind: "batch" as const,
    method: "POST" as const,
    path: "/products/bulk-status",
    body: { status },
    ...(tone ? { tone } : {}),
    ...(status === "archived" ? { confirm: "Archive {n} product(s)?" } : {}),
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
      <MetricsStrip
        range={params.range ?? "30d"}
        ranges={RANGES}
        basePath="/products"
        params={params}
        metrics={[
          { label: "Average sell-through rate", value: "No data", empty: true },
          { label: "Products by days of inventory remaining", value: "No data", empty: true },
          { label: "ABC product analysis", value: "No data", empty: true },
        ]}
      />
      <IndexTable
        resource="products"
        staffId={session.principal.id}
        columns={[
          { key: "title", label: "Product", sortable: true },
          { key: "status", label: "Status", sortable: true },
          { key: "inventory", label: "Inventory" },
          { key: "category", label: "Category", sortable: true },
          { key: "channels", label: "Channels", align: "right", defaultHidden: true },
          { key: "catalogs", label: "Catalogs", align: "right", defaultHidden: true },
          { key: "type", label: "Product type", sortable: true },
          { key: "vendor", label: "Vendor", sortable: true },
        ]}
        rows={rows}
        tabs={[
          { key: "active", label: "Active", query: "status=active" },
          { key: "draft", label: "Draft", query: "status=draft" },
          { key: "unlisted", label: "Unlisted", query: "status=unlisted" },
          { key: "archived", label: "Archived", query: "status=archived" },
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
            confirm: "Delete {n} product(s)? This cannot be undone.",
            overflow: true,
          },
        ]}
        prevHref={prevHref}
        nextHref={nextHref}
        empty={{ icon: "products", text: "Add your first product to start selling.", actionLabel: "Add product", actionHref: "/products/new", actionName: "cm.product.create" }}
        searchPlaceholder="Search and filter"
        error={loaded.error}
      />
    </Page>
  );
}
