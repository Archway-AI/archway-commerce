import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageFrame } from "../../../../../components/inv-ui/page-frame.tsx";
import { ProductThumb } from "../../../../../components/inv-ui/product-thumb.tsx";
import { StatusBadge } from "../../../../../components/inv-ui/status-badge.tsx";
import { card } from "../../../../../components/inv-ui/styles.ts";
import { relativeDate } from "../../../../../lib/inv/dates.ts";
import { hasRealVariant, signed } from "../../../../../lib/inv/format.ts";
import { activityLabel, adjustmentChanges, unavailableParts } from "../../../../../lib/inv/labels.ts";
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
      subtitle={item.sku ? `SKU: ${item.sku}` : undefined}
    >
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          <section className={card}>
            <div className="border-b border-line px-4 py-3">
              <h2 className="text-sm font-semibold text-fg">Quantities by location</h2>
            </div>
            <ItemLevels
              item={{ inventoryItemId: item.inventoryItemId, title: item.productTitle, variant }}
              levels={item.levels.map((l) => ({
                locationId: l.locationId,
                locationName: l.locationName,
                available: l.available,
                committed: l.committed,
                onHand: l.onHand,
                incoming: l.incoming,
                unavailable: l.unavailable,
                lowStockThreshold: l.lowStockThreshold,
              }))}
            />
          </section>

          <section className={card}>
            <div className="border-b border-line px-4 py-3">
              <h2 className="text-sm font-semibold text-fg">Adjustment history</h2>
            </div>
            {history.adjustments.length === 0 ? (
              <p className="px-4 py-8 text-center text-sm text-muted">No adjustments yet.</p>
            ) : (
              <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
                <table aria-label="Adjustment history" className="w-full border-collapse text-left text-sm">
                  <thead>
                    <tr className="border-b border-line bg-surface-strong/50 text-xs font-medium text-muted">
                      <th className="px-3 py-2">Date</th>
                      <th className="px-3 py-2">Adjusted by</th>
                      <th className="px-3 py-2">Reason</th>
                      <th className="hidden px-3 py-2 sm:table-cell">Location</th>
                      <th className="px-3 py-2">Change</th>
                      <th className="hidden px-3 py-2 md:table-cell">Reference</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {history.adjustments.map((row) => (
                      <tr key={row.id}>
                        <td className="whitespace-nowrap px-3 py-1.5 text-muted">{relativeDate(row.createdAt, now, shop.ianaTimezone, { withTime: true })}</td>
                        <td className="px-3 py-1.5">{row.actor ?? "System"}</td>
                        <td className="px-3 py-1.5">{activityLabel(row)}</td>
                        <td className="hidden px-3 py-1.5 text-muted sm:table-cell">{row.locationName}</td>
                        <td className="px-3 py-1.5">
                          <div className="flex flex-wrap gap-1.5">
                            {adjustmentChanges(row).map((c) => (
                              <span key={c.label} className="whitespace-nowrap rounded-[var(--radius-sm)] bg-surface-strong px-1.5 py-0.5 text-xs tabular-nums">
                                {c.label} {signed(c.delta)}
                              </span>
                            ))}
                          </div>
                        </td>
                        <td className="hidden px-3 py-1.5 text-muted md:table-cell">{row.referenceDocumentUri ?? row.note ?? "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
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

        <aside className="space-y-4">
          <section className={`${card} p-4`}>
            <div className="flex items-center gap-3">
              <ProductThumb url={item.imageUrl} size={48} />
              <div className="min-w-0">
                <Link href={`/products/${item.productId}`} className="font-medium text-fg hover:underline">
                  {item.productTitle}
                </Link>
                {variant && <p className="text-xs text-muted">{variant}</p>}
              </div>
            </div>
          </section>
          <section className={`${card} divide-y divide-line text-sm`}>
            <h2 className="px-4 py-3 text-sm font-semibold text-fg">All locations</h2>
            <Total label="On hand" value={item.totals.onHand} />
            <Total label="Available" value={item.totals.available} />
            <Total label="Committed" value={item.totals.committed} />
            <Total label="Unavailable" value={item.totals.unavailable.total} sub={unavailableParts(item.totals.unavailable).filter((p) => p.quantity > 0).map((p) => `${p.label} ${p.quantity}`).join(" · ")} />
            <Total label="Incoming" value={item.totals.incoming} />
          </section>
        </aside>
      </div>
    </PageFrame>
  );
}

function Total({ label, value, sub }: { label: string; value: number; sub?: string }) {
  return (
    <div className="flex items-start justify-between gap-3 px-4 py-2">
      <div>
        <p className="text-muted">{label}</p>
        {sub ? <p className="text-xs text-dim">{sub}</p> : null}
      </div>
      <p className="tabular-nums text-fg">{value}</p>
    </div>
  );
}
