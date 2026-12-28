import { MetricStrip } from "@archwayai/ui/ui";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageFrame } from "../../../../../components/inv-ui/page-frame.tsx";
import { isScopedStaff } from "../../../../../lib/setup-guide.ts";
import { StatusBadge } from "../../../../../components/inv-ui/status-badge.tsx";
import { btn, card } from "../../../../../components/inv-ui/styles.ts";
import { AdjustmentHistory } from "./adjustment-history.tsx";
import { hasRealVariant } from "../../../../../lib/inv/format.ts";
import { unavailableParts } from "../../../../../lib/inv/labels.ts";
import { getAdjustments, getItem, getShop } from "../../../../../lib/inv/reads.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { ItemLevels } from "./item-levels.tsx";

export const metadata: Metadata = { title: "Inventory item" };
export const dynamic = "force-dynamic";

export default async function InventoryItemPage({ params, searchParams }: { params: Promise<{ variantId: string }>; searchParams: Promise<{ before?: string }> }) {
  const session = await requireServerSession();
  const { variantId } = await params;
  const { before } = await searchParams;
  const item = await getItem(session, variantId);
  if (!item) notFound();
  const [history, shop] = await Promise.all([getAdjustments(session, variantId, { before, limit: 20 }), getShop(session)]);
  const now = new Date();
  const variant = hasRealVariant(item.variantTitle) ? item.variantTitle : null;

  return (
    <PageFrame
      title={variant ? `${item.productTitle} · ${variant}` : item.productTitle}
      back={{ href: "/inventory/levels", label: "Inventory" }}
      badges={item.tracked ? undefined : <StatusBadge label="Not tracked" tone="neutral" />}
      actions={<Link className={btn.secondary} href={`/products/${item.productId}`}>See product</Link>}
      subtitle={item.sku ? `SKU ${item.sku}` : undefined}
    >
      <MetricStrip label="All locations" items={[
        { label: "In stock", value: item.totals.onHand },
        { label: "Ready to sell", value: item.totals.available },
        { label: "For orders", value: item.totals.committed },
        { label: "At checkout", value: item.totals.reserved },
        { label: "Set aside", value: item.totals.unavailable.total },
        { label: "On the way", value: item.totals.incoming },
      ]} />
      <p className="text-xs text-muted">{unavailableParts(item.totals.unavailable).filter(p => p.quantity > 0).map(p => `${p.label} ${p.quantity}`).join(" · ")}</p>
        <div className="space-y-4">
          <section className={`${card} overflow-hidden pb-1`}>
            <div className="border-b border-line px-4 py-3">
              <h2 className="text-sm font-medium text-fg">By location</h2>
            </div>
            <ItemLevels
              canAdjust={!isScopedStaff(session.principal.role, session.principal.scopes) || !!session.principal.scopes?.includes("write_inventory")}
              item={{ inventoryItemId: item.inventoryItemId, title: item.productTitle, variant }}
              levels={item.levels.map((l) => ({
                locationId: l.locationId,
                locationName: l.locationName,
                available: l.available,
                committed: l.committed,
                reserved: l.reserved,
                onHand: l.onHand,
                incoming: l.incoming,
                unavailable: l.unavailable,
                lowStockThreshold: l.lowStockThreshold,
              }))}
            />
          </section>

          <section className={`${card} overflow-hidden pb-1`}>
            <div className="border-b border-line px-4 py-3">
              <h2 className="text-sm font-medium text-fg">Adjustment history</h2>
            </div>
            {history.adjustments.length === 0 ? (
              <p className="px-4 py-8 text-center text-sm text-muted">No adjustments yet.</p>
            ) : (
              <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
                <AdjustmentHistory rows={history.adjustments} now={now} zone={shop.ianaTimezone} />
              </div>
            )}
            {(before || history.pageInfo.nextCursor) && (
              <nav aria-label="History pages" className="flex justify-center gap-2 border-t border-line py-2">
                {before ? (
                  <Link href={`/inventory/items/${variantId}`} className="rounded-[var(--radius-sm)] border border-line-strong px-3 py-1 text-sm hover:bg-hover">
                    Latest
                  </Link>
                ) : null}
                {history.pageInfo.nextCursor ? (
                  <Link href={`/inventory/items/${variantId}?before=${history.pageInfo.nextCursor}`} className="rounded-[var(--radius-sm)] border border-line-strong px-3 py-1 text-sm hover:bg-hover">
                    Older
                  </Link>
                ) : null}
              </nav>
            )}
          </section>
        </div>
    </PageFrame>
  );
}
