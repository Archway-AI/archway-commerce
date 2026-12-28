import { redirect } from "next/navigation";
import type { Metadata } from "next";
import { ExportDialogButton } from "../../../components/export-dialog.tsx";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { InventoryTabs } from "../../../components/inv-ui/inventory-tabs.tsx";
import { Page } from "../../../components/page.tsx";
import { Card } from "../../../components/ui.tsx";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { InventoryListResponse } from "../../../lib/engine-types.ts";
import { formatInt } from "../../../lib/format.ts";
import { pageHrefs } from "../../../lib/index-query.ts";
import { flat } from "../../../lib/list-page.tsx";
import { requireServerSession } from "../../../lib/principal.ts";
import { pagingQuery } from "../../../lib/reads.ts";
import { savedViewsFor } from "../../../lib/views.ts";
import { StockAdjustForm } from "./stock-adjust-form.tsx";

export const metadata: Metadata = { title: "Inventory" };
export const dynamic = "force-dynamic";

export default async function InventoryPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = flat(await searchParams);
  if (!Object.keys(params).length) redirect("/inventory/levels");
  const session = await requireServerSession();
  const [res, views] = await Promise.all([
    engineOrgFetch<InventoryListResponse>(session, `/inventory?${pagingQuery({ ...(params.cursor ? { cursor: params.cursor } : {}) }).toString()}`),
    savedViewsFor(session, "inventory"),
  ]);
  let items = res.ok ? res.data.inventory : [];
  if (params.q) {
    const needle = params.q.toLowerCase();
    items = items.filter((v) => [v.productTitle, v.variantTitle, v.sku].some((f) => (f ?? "").toLowerCase().includes(needle)));
  }
  const selectedVariantId = params.variantId ?? "";
  const rows: IndexRow[] = items.map((v) => ({
    id: v.variantId,
    label: `${v.productTitle ?? "product"} ${v.variantTitle ?? ""}`.trim(),
    sort: { product: (v.productTitle ?? "").toLowerCase(), available: v.available, onHand: v.onHand ?? 0 },
    cells: {
      product: (
        <span>
          <span className="font-medium">{v.productTitle ?? "Product"}</span>
          {v.variantTitle && v.variantTitle !== "Default Title" && <span className="ml-2 rounded-full border border-line px-2 py-0.5 text-xs text-muted">{v.variantTitle}</span>}
        </span>
      ),
      sku: v.sku ?? "No SKU",
      unavailable: v.tracked === false ? "" : v.onHand == null || v.reserved == null || v.committed == null ? "Unknown"
        : formatInt(v.onHand - v.available - v.committed - v.reserved),
      reserved: v.tracked === false ? "" : v.reserved == null ? "Unknown" : formatInt(v.reserved),
      committed: v.tracked === false ? "" : v.committed == null ? "Unknown" : formatInt(v.committed),
      available: v.tracked === false ? <span className="text-muted">Not tracked</span> : <span className={v.available <= 0 ? "text-danger" : ""}>{formatInt(v.available)}</span>,
      onHand: v.tracked === false ? "" : v.onHand == null ? "Unknown" : formatInt(v.onHand),
    },
  }));
  const { prevHref, nextHref } = pageHrefs("/inventory", params, res.ok ? res.data.pageInfo?.nextCursor ?? null : null);
  const current = selectedVariantId ? items.find((i) => i.variantId === selectedVariantId) : items[0];

  return (
    <Page
      title="Inventory"
      secondary={[
        <ExportDialogButton
          key="export"
          resource="inventory"
          entityPlural="inventory items"
          params={params}
          action="inventory.export"
        />,
      ]}
    >
      <InventoryTabs />
      <IndexTable
        resource="inventory"
        staffId={session.principal.id}
        columns={[
          { key: "product", label: "Product", sortable: true },
          { key: "sku", label: "SKU" },
          { key: "unavailable", label: "Set aside", align: "right" },
          { key: "committed", label: "For orders", align: "right" },
          { key: "reserved", label: "Held at checkout", align: "right" },
          { key: "available", label: "Ready to sell", align: "right", sortable: true },
          { key: "onHand", label: "In stock", align: "right", sortable: true },
        ]}
        rows={rows}
        params={params}
        views={views}
        prevHref={prevHref}
        nextHref={nextHref}
        empty={{ icon: "inventory", text: "Add a product to start tracking inventory.", actionLabel: "Add product", actionHref: "/products/new" }}
        searchPlaceholder="Search and filter"
        error={res.ok ? undefined : res.error}
      />
      <Card title="Adjust quantity" description="Set the number of units in stock." className="mt-3">
        {selectedVariantId && !current ? <p role="alert">This variant is unavailable on this page.</p> : <StockAdjustForm defaultVariantId={current?.variantId ?? ""} options={items.map((i) => ({ id: i.variantId, onHand: i.onHand ?? null, version: i.version ?? 1, label: `${i.productTitle ?? "Product"}${i.variantTitle && i.variantTitle !== "Default Title" ? ` / ${i.variantTitle}` : ""}` }))} />}
      </Card>
    </Page>
  );
}
