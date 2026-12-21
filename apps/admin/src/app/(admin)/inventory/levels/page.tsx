import type { Metadata } from "next";
import Link from "next/link";
import { Boxes } from "lucide-react";
import { InventoryTabs } from "../../../../components/inv-ui/inventory-tabs.tsx";
import { ListToolbar } from "../../../../components/inv-ui/list-toolbar.tsx";
import { LocationPicker } from "../../../../components/inv-ui/location-picker.tsx";
import { PageFrame } from "../../../../components/inv-ui/page-frame.tsx";
import { card } from "../../../../components/inv-ui/styles.ts";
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
  const params = await searchParams;
  const locations = await getLocations(session);
  const location = locations.find((l) => l.id === params.location);
  const q = (params.q ?? "").trim();
  const lowStock = params.view === "low";
  // `back` is the list of cursors of the pages before this one, so Previous works without the engine paging backwards.
  const back = (params.back ?? "").split(",").filter(Boolean);

  const { items, pageInfo } = await getItems(session, { locationId: location?.id, q, lowStock, after: params.after, limit: PAGE_SIZE });

  const build = (p: { view?: string | undefined; after?: string | undefined; back?: string | undefined }) => {
    const qs = new URLSearchParams();
    if (location) qs.set("location", location.id);
    if (q) qs.set("q", q);
    for (const [k, v] of Object.entries(p)) if (v) qs.set(k, v);
    const text = qs.toString();
    return text ? `/inventory/levels?${text}` : "/inventory/levels";
  };
  const view = lowStock ? "low" : undefined;
  const nextHref = pageInfo.nextCursor ? build({ view, after: pageInfo.nextCursor, back: [...back, params.after ?? ""].filter(Boolean).join(",") }) : null;
  const prevAfter = back[back.length - 1];
  const prevHref = params.after ? build({ view, after: prevAfter, back: back.slice(0, -1).join(",") }) : null;

  return (
    <div>
      <InventoryTabs />
      <PageFrame title="Inventory" icon={Boxes} context={<LocationPicker locations={locations.map((l) => ({ id: l.id, name: l.name }))} value={location?.id ?? ""} />}>
        <section className={card}>
          <ListToolbar
            tabs={[
              { label: "All", href: build({}), active: !lowStock },
              { label: "Low stock", href: build({ view: "low" }), active: lowStock },
            ]}
            q={q}
            placeholder="Search products or SKU"
            hidden={{ location: location?.id, view: lowStock ? "low" : undefined }}
          />
          <LevelsTable
            items={items}
            locationId={location?.id ?? null}
            locationName={location?.name ?? null}
            emptyText={q || lowStock ? "No items match." : location ? "Nothing is stocked at this location yet." : "No inventory yet. Stock appears here once a product has quantities."}
          />
          {(prevHref || nextHref) && (
            <nav aria-label="Pages" className="flex justify-center gap-2 border-t border-line py-2">
              {prevHref ? (
                <Link href={prevHref} aria-label="Previous page" className="rounded-[var(--radius-sm)] border border-line-strong px-3 py-1 text-sm hover:bg-hover">
                  &lsaquo;
                </Link>
              ) : (
                <span className="rounded-[var(--radius-md)] border border-line px-3 py-1 text-sm text-dim">&lsaquo;</span>
              )}
              {nextHref ? (
                <Link href={nextHref} aria-label="Next page" className="rounded-[var(--radius-sm)] border border-line-strong px-3 py-1 text-sm hover:bg-hover">
                  &rsaquo;
                </Link>
              ) : (
                <span className="rounded-[var(--radius-md)] border border-line px-3 py-1 text-sm text-dim">&rsaquo;</span>
              )}
            </nav>
          )}
        </section>
      </PageFrame>
    </div>
  );
}
