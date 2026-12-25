import type { Metadata } from "next";
import Link from "next/link";
import { InventoryTabs } from "../../../../components/inv-ui/inventory-tabs.tsx";
import { ListToolbar } from "../../../../components/inv-ui/list-toolbar.tsx";
import { PageFrame } from "../../../../components/inv-ui/page-frame.tsx";
import { card } from "../../../../components/inv-ui/styles.ts";
import { plural } from "../../../../lib/inv/format.ts";
import { getWaitlist } from "../../../../lib/inv/reads.ts";
import { rankWaitlist, waitlistTotals, waitlistVariantLabel } from "../../../../lib/inv/waitlist.ts";
import { requireServerSession } from "../../../../lib/principal.ts";

export const metadata: Metadata = { title: "Waitlist" };
export const dynamic = "force-dynamic";

/** Back-in-stock demand: the variants shoppers are waiting on, most wanted first. Shoppers are told automatically when stock is added. */
export default async function WaitlistPage({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const session = await requireServerSession();
  const q = ((await searchParams).q ?? "").trim();
  const all = await getWaitlist(session);
  const rows = rankWaitlist(all, q);
  const totals = waitlistTotals(all);

  return (
    <div>
      <InventoryTabs />
      <PageFrame
        title="Waitlist"
        subtitle={totals.waiting > 0
          ? `${plural(totals.waiting, "shopper")} waiting on ${plural(totals.variants, "item")}. They are emailed automatically when stock is added.`
          : "Shoppers who ask to be told when a sold-out item returns appear here, most wanted first."}
      >
        <section className={card}>
          <ListToolbar tabs={[{ label: "Demand", href: "/inventory/waitlist", active: true }]} q={q} placeholder="Search product, variant or SKU" />
          {rows.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-muted">{all.length === 0 ? "Nobody is on a waitlist yet." : "No waitlisted item matches your search."}</p>
          ) : (
            <div className="min-w-0 max-w-full overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b border-line text-left text-xs text-muted">
                  <tr>
                    <th scope="col" className="px-3 py-2 font-medium">Product</th>
                    <th scope="col" className="px-3 py-2 font-medium">SKU</th>
                    <th scope="col" className="px-3 py-2 text-right font-medium">Waiting</th>
                    <th scope="col" className="px-3 py-2 text-right font-medium">Notified</th>
                    <th scope="col" className="px-3 py-2 text-right font-medium">In stock</th>
                    <th scope="col" className="px-3 py-2 text-right font-medium">Manage</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => {
                    const variant = waitlistVariantLabel(r.variantTitle);
                    return (
                      <tr key={r.variantId} className="border-b border-line last:border-0">
                        <td className="px-3 py-2">
                          <span className="font-medium">{r.productTitle}</span>
                          {variant && <span className="ml-2 rounded-full border border-line px-2 py-0.5 text-xs text-muted">{variant}</span>}
                        </td>
                        <td className="px-3 py-2 text-muted">{r.sku ?? "No SKU"}</td>
                        <td className="px-3 py-2 text-right font-medium tabular-nums">{r.waitingCount}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-muted">{r.notifiedCount}</td>
                        <td className={`px-3 py-2 text-right tabular-nums ${r.available <= 0 ? "text-danger" : ""}`}>{r.available}</td>
                        <td className="px-3 py-2 text-right">
                          <Link href={`/inventory/items/${encodeURIComponent(r.variantId)}`} className="text-primary hover:underline">Adjust stock</Link>
                          <span aria-hidden className="mx-1 text-dim">·</span>
                          <Link href={`/products/${encodeURIComponent(r.productId)}`} className="text-primary hover:underline">Product</Link>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </PageFrame>
    </div>
  );
}
