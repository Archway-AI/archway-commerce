import type { Metadata } from "next";
import Link from "next/link";
import { ListToolbar } from "../../../../components/inv-ui/list-toolbar.tsx";
import { LocationPicker } from "../../../../components/inv-ui/location-picker.tsx";
import { PageFrame } from "../../../../components/inv-ui/page-frame.tsx";
import { ExportDialogButton } from "../../../../components/export-dialog.tsx";
import { isScopedStaff } from "../../../../lib/setup-guide.ts";
import { btn } from "../../../../components/inv-ui/styles.ts";
import { getItems, getLocations } from "../../../../lib/inv/reads.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { LevelsTable } from "./levels-table.tsx";

export const metadata: Metadata = { title: "Inventory" };
export const dynamic = "force-dynamic";

const PAGE_SIZE = 25;

export default async function InventoryLevelsPage({
  searchParams,
}: {
  searchParams: Promise<{ location?: string; q?: string; view?: string; after?: string; back?: string }>;
}) {
  const session = await requireServerSession();
  const { role, scopes } = session.principal;
  const unrestricted = !isScopedStaff(role, scopes);
  const params = await searchParams;
  const q = (params.q ?? "").trim();
  const lowStock = params.view === "low";
  // `back` is the list of cursors of the pages before this one, so Previous works without the engine paging backwards.
  const back = (params.back ?? "").split(",").filter(Boolean);
  const requestedLocationId = params.location?.trim() || undefined;

  const [locations, initialItemsRes] = await Promise.all([
    getLocations(session),
    getItems(session, { locationId: requestedLocationId, q, lowStock, after: params.after, limit: PAGE_SIZE }),
  ]);
  const location = locations.find((l) => l.id === requestedLocationId);
  if (requestedLocationId && !location) return <PageFrame title="Inventory"><p role="alert">This location is unavailable. <Link href="/inventory/levels">View all locations</Link></p></PageFrame>;
  const { items, pageInfo } = initialItemsRes;

  const build = (p: { view?: string | undefined; after?: string | undefined; back?: string | undefined }) => {
    const qs = new URLSearchParams();
    if (location) qs.set("location", location.id);
    if (q) qs.set("q", q);
    for (const [k, v] of Object.entries(p)) if (v) qs.set(k, v);
    const text = qs.toString();
    return text ? `/inventory/levels?${text}` : "/inventory/levels";
  };
  const view = lowStock ? "low" : params.view === "summary" ? "summary" : undefined;
  const nextHref = pageInfo.nextCursor ? build({ view, after: pageInfo.nextCursor, back: [...back, params.after ?? ""].filter(Boolean).join(",") }) : null;
  const prevAfter = back[back.length - 1];
  const prevHref = params.after ? build({ view, after: prevAfter, back: back.slice(0, -1).join(",") }) : null;

  return (
    <div>
      <PageFrame title="Inventory" actions={<>
        {(unrestricted || scopes?.includes("read_inventory") || scopes?.includes("write_inventory")) &&
          <ExportDialogButton resource="inventory" entityPlural="inventory across all locations" params={{ q }} action="inventory.export" />}
        {(unrestricted || scopes?.includes("write_inventory")) &&
          <Link href="/inventory/purchase-orders/new" className={`${btn.primary} text-[13px]!`}>Create purchase order</Link>}
      </>}>
        <ListToolbar
          leading={<LocationPicker locations={locations.map((l) => ({ id: l.id, name: l.name }))} value={location?.id ?? ""} />}
          tabs={[
            { label: "All", href: build({}), active: !view },
            { label: "With totals", href: build({ view: "summary" }), active: view === "summary" },
            { label: "Low stock", href: build({ view: "low" }), active: lowStock },
          ]}
          q={q}
          placeholder="Search products or SKU"
          hidden={{ location: location?.id, view }}
        />

          <LevelsTable
            items={items}
            summary={view === "summary" || lowStock}
            locationId={location?.id ?? null}
            locationName={location?.name ?? null}
            emptyText={q || lowStock ? "No items match." : location ? "Nothing is stocked at this location yet." : "No inventory yet. Stock appears here once a product has quantities."}
          >
          {items.length > 0 && <p className="border-t border-line px-4 py-3 text-[13px] text-muted">
            {items.length} {prevHref || nextHref ? "items on this page" : "of " + items.length + " items"}
          </p>}
          {(prevHref || nextHref) && (
            <nav aria-label="Pages" className="flex justify-center gap-2 border-t border-line py-2">
              {prevHref ? (
                <Link href={prevHref} prefetch={false} aria-label="Previous page" className="rounded-[var(--radius-sm)] border border-line-strong px-3 py-1 text-sm hover:bg-hover">
                  &lsaquo;
                </Link>
              ) : (
                <span className="rounded-[var(--radius-md)] border border-line px-3 py-1 text-sm text-dim">&lsaquo;</span>
              )}
              {nextHref ? (
                <Link href={nextHref} prefetch={false} aria-label="Next page" className="rounded-[var(--radius-sm)] border border-line-strong px-3 py-1 text-sm hover:bg-hover">
                  &rsaquo;
                </Link>
              ) : (
                <span className="rounded-[var(--radius-md)] border border-line px-3 py-1 text-sm text-dim">&rsaquo;</span>
              )}
            </nav>
          )}
          </LevelsTable>
      </PageFrame>
    </div>
  );
}
