import { EmptyState as SharedEmptyState } from "@archwayai/ui/ui";
import { ChartNoAxesCombined } from "lucide-react";
import { Card, EmptyState, StatCard } from "../../../../components/ui.tsx";
import { HorizontalBarList } from "@/components/analytics-charts.tsx";
import { ReportExplorer } from "./report-explorer.tsx";
import { buildReportQuerySpec, formatCalendarDate } from "../../../../lib/analytics-helpers.ts";
import { formatBps, funnelBarWidth, STAGE_TONES } from "../../../../lib/custom-report-helpers.ts";
import type {
  ConversionFunnelReportResponse,
  InventorySellThroughReportResponse,
  ProfitByProductReportResponse,
} from "../../../../lib/engine-types.ts";

const TH = "px-4 py-2.5";

function TableCard({ empty, children, period }: { period?: string | undefined; empty: boolean; children: React.ReactNode }) {
  if (empty) return <EmptyState title="No rows for this selection" description="Try widening the date range." />;
  return (
    <section className="overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface">
      <div className="min-w-0 max-w-full overflow-x-auto">{children}</div>
      {period && <p className="border-t border-line px-4 py-3 text-[13px] text-muted">{period}</p>}
    </section>
  );
}

const int = (v: number) => v.toLocaleString("en-US");

export function emptyFunnel(data: ConversionFunnelReportResponse) {
  return data.stages.every(stage => stage.count === 0) && data.totals.sessions === 0 && data.totals.completed_orders === 0;
}

/** The funnel as bars sized against the sessions, each with its rate from the stage before and what dropped off. */
export function ConversionFunnelView({ data }: { data: ConversionFunnelReportResponse }) {
  const first = data.stages[0]?.count ?? 0;
  if (emptyFunnel(data)) {
    return <SharedEmptyState className="py-24 [&_p]:text-sm!" icon={<ChartNoAxesCombined aria-hidden />} title="No sessions to show"
      description="There are no recorded sessions for this period." primaryLabel="Change dates" primaryHref="/reports/conversion-funnel?preset=90d" />;
  }
  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-3">
        <StatCard label="Sessions" value={int(data.totals.sessions)} />
        <StatCard label="Completed orders" value={int(data.totals.completed_orders)} />
        <StatCard label="Conversion rate" value={formatBps(data.totals.conversion_bps)} />
      </div>
      <Card title="Funnel">
        <ol className="space-y-4" aria-label="Conversion funnel">
          {data.stages.map((s, i) => (
            <li key={s.stage} data-stage={s.stage}>
              <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2 text-sm">
                <span className="font-medium text-fg">{s.label}</span>
                <span className="tabular-nums text-fg">
                  <strong>{int(s.count)}</strong>
                  {i > 0 && <span className="ml-2 text-xs text-muted">{formatBps(s.rate_from_previous_bps)} of previous stage</span>}
                </span>
              </div>
              <div className="h-6 w-full rounded-[var(--radius-sm)] bg-surface-strong" role="img" aria-label={`${s.label}: ${int(s.count)} of ${int(first)} sessions`}>
                <div className={`h-6 rounded-[var(--radius-sm)] ${STAGE_TONES[s.stage]}`} style={{ width: `${funnelBarWidth(s.count, first)}%` }} />
              </div>
              {i > 0 && (
                <p className="mt-1 text-xs text-muted">
                  {s.drop_off_bps === null ? "No drop-off to show: the stage before had none." : `${formatBps(s.drop_off_bps)} dropped off before this stage.`}
                </p>
              )}
            </li>
          ))}
        </ol>
        <p className="mt-4 text-xs text-muted">
          Sessions, add to cart and checkout are distinct bot-free browser sessions the storefront pixel recorded; completed orders are the period&apos;s sales, so
          an order the pixel never saw can lift the last stage above the one before it.
        </p>
      </Card>
      <TableCard empty={data.rows.length === 0}>
        <table className="w-full border-collapse text-left text-sm tabular-nums">
          <thead>
            <tr className="border-b border-line text-xs text-muted [&_th]:font-normal">
              <th className={TH}>Date</th>
              <th className={`${TH} text-right`}>Sessions</th>
              <th className={`${TH} text-right`}>Added to cart</th>
              <th className={`${TH} text-right`}>Reached checkout</th>
              <th className={`${TH} text-right`}>Orders</th>
              <th className={`${TH} text-right`}>Conversion</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {data.rows.map((r) => (
              <tr key={r.date} className="hover:bg-hover">
                <td className={`${TH} font-medium text-fg`}>{formatCalendarDate(r.date)}</td>
                <td className={`${TH} text-right`}>{int(r.sessions)}</td>
                <td className={`${TH} text-right`}>{int(r.added_to_cart)}</td>
                <td className={`${TH} text-right`}>{int(r.reached_checkout)}</td>
                <td className={`${TH} text-right`}>{int(r.completed_orders)}</td>
                <td className={`${TH} text-right font-semibold text-fg`}>{formatBps(r.conversion_bps)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableCard>
    </div>
  );
}

export function ProfitByProductView({ period, data, fmtMoney }: { period?: string; data: ProfitByProductReportResponse; fmtMoney: (v: number | null | undefined) => string }) {
  const missingCosts = data.rows.length > 0 && !data.rows.some(row => row.cost_recorded);
  return (
    <div className="space-y-5">
      {data.totals.uncosted_products > 0 && (
        <div role="status" className="banner banner-warn">
          <p className="font-medium text-fg">
            {data.totals.uncosted_products} product{data.totals.uncosted_products === 1 ? "" : "s"} with {fmtMoney(data.totals.uncosted_net_sales)} of net sales {data.totals.uncosted_products === 1 ? "has" : "have"} a
            variant with no cost, so they show no profit and are left out of the profit and margin totals. Enter the variant cost to include them.
          </p>
        </div>
      )}
      <ReportExplorer
        initialView="table"
        slug="profit-by-product" additionalColumns="Units sold"
        querySpec={buildReportQuerySpec({
          slug: "profit-by-product", dimension: "product",
          metrics: ["net_sales", "uncosted_products", "cogs", "gross_profit", "gross_margin_bps"],
          from: data.from ?? undefined, to: data.to ?? undefined,
        })}
        metrics={[
          { id: "net_sales", group: "Sales", label: "Net sales", currentText: fmtMoney(data.totals.net_sales) },
          { id: "uncosted_products", group: "Cost", label: "Missing cost", currentText: data.totals.uncosted_products === 1 ? data.rows.find(row => !row.cost_recorded)?.product_title || "1" : int(data.totals.uncosted_products) },
          { id: "cogs", initiallyHidden: true, group: "Cost", label: "Cost of goods sold", currentText: missingCosts ? "—" : fmtMoney(data.totals.cogs) },
          { id: "gross_profit", initiallyHidden: true, group: "Profit", label: "Gross profit", currentText: missingCosts ? "—" : fmtMoney(data.totals.gross_profit) },
          { id: "gross_margin_bps", initiallyHidden: true, group: "Profit", label: "Gross margin", currentText: data.totals.gross_margin_bps == null ? "—" : formatBps(data.totals.gross_margin_bps) },
        ]}
        chart={data.rows.length > 0 && (
          <Card title="Net sales by product">
            <HorizontalBarList items={data.rows.slice(0, 5).map((row, i) => ({
              id: String(i), label: row.product_title, value: row.net_sales, formattedValue: fmtMoney(row.net_sales),
            }))} />
          </Card>
        )}
        table={
          <TableCard period={period} empty={data.rows.length === 0}>
            <table className="w-full border-collapse text-left text-sm tabular-nums">
              <thead>
                <tr className="border-b border-line text-xs text-muted [&_th]:font-normal">
                  <th className={TH}>Product</th>
                  <th data-extra-column className={`${TH} text-right`}>Units sold</th>
                  <th className={`${TH} text-right`}>Net sales</th>
                  <th className={`${TH} text-right`}>Cost</th>
                  <th className={`${TH} text-right`}>Profit</th>
                  <th className={`${TH} text-right`}>Margin</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {data.rows.map((r) => (
                  <tr key={r.product_id ?? r.product_title} className="hover:bg-hover">
                    <td className={`${TH} text-fg`}>{r.product_title}</td>
                    <td data-extra-column className={`${TH} text-right`}>{int(r.units_sold)}</td>
                    <td className={`${TH} text-right`}>{fmtMoney(r.net_sales)}</td>
                    {r.cost_recorded ? (
                      <>
                        <td className={`${TH} text-right`}>{fmtMoney(r.cogs)}</td>
                        <td className={`${TH} text-right font-semibold text-fg`}>{fmtMoney(r.gross_profit)}</td>
                        <td className={`${TH} text-right`}>{formatBps(r.gross_margin_bps)}</td>
                      </>
                    ) : (
                      <>{["cost", "profit", "margin"].map(key => <td key={key} className={`${TH} text-right text-muted`}>—</td>)}</>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </TableCard>
        }
      />
    </div>
  );
}

export function InventorySellThroughView({ period, data }: { period?: string; data: InventorySellThroughReportResponse }) {
  return (
    <div className="space-y-5">
      <ReportExplorer additionalColumns="Average units per day" slug="inventory-sell-through" initialView="table" querySpec={buildReportQuerySpec({ slug: "inventory-sell-through", dimension: "variant", metrics: ["sell_through_bps", "units_sold", "ending_inventory", "days_of_inventory_remaining"] })}
        metrics={[
          { id: "sell_through_bps", group: "Inventory", label: "Sell-through", currentText: formatBps(data.totals.sell_through_bps), initiallyHidden: true },
          { id: "units_sold", group: "Inventory", label: "Units sold", currentText: int(data.totals.units_sold) },
          { id: "ending_inventory", group: "Inventory", label: "Units left", currentText: int(data.totals.ending_inventory) },
          { id: "days_of_inventory_remaining", group: "Inventory", label: "Days of inventory", currentText: data.totals.days_of_inventory_remaining === null ? "—" : String(data.totals.days_of_inventory_remaining), initiallyHidden: true }
        ]}
        chart={<Card title="Units sold"><HorizontalBarList items={data.rows.slice(0, 5).map(r => ({ id: r.variant_id, label: r.product_title + " · " + r.variant_title, value: r.units_sold, formattedValue: int(r.units_sold) }))} /></Card>}
        table={<>

      <p className="text-xs text-muted">
        {formatCalendarDate(data.from)} to {formatCalendarDate(data.to)} ({data.days} days). Starting stock is what is left plus what sold, since stock is not
        recorded by day.
      </p>
      <TableCard period={period} empty={data.rows.length === 0}>
        <table className="w-full border-collapse text-left text-sm tabular-nums">
          <thead>
            <tr className="border-b border-line text-xs text-muted [&_th]:font-normal">
              <th className={TH}>Product</th>
              <th className={`${TH} text-right`}>Starting</th>
              <th className={`${TH} text-right`}>Sold</th>
              <th className={`${TH} text-right`}>Ending</th>
              <th className={`${TH} text-right`}>Sell-through</th>
              <th data-extra-column className={`${TH} text-right`}>Avg / day</th>
              <th className={`${TH} text-right`}>Days left</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {data.rows.map((r) => (
              <tr key={r.variant_id} className="hover:bg-hover">
                <td className={`${TH} text-fg`}>{[r.product_title, r.variant_title].filter(Boolean).join(", ")}</td>
                <td className={`${TH} text-right`}>{int(r.starting_inventory)}</td>
                <td className={`${TH} text-right`}>{int(r.units_sold)}</td>
                <td className={`${TH} text-right`}>{int(r.ending_inventory)}</td>
                <td className={`${TH} text-right font-semibold text-fg`}>{formatBps(r.sell_through_bps)}</td>
                <td data-extra-column className={`${TH} text-right`}>{r.avg_daily_units}</td>
                <td className={`${TH} text-right`}>{r.days_of_inventory_remaining === null ? "—" : r.days_of_inventory_remaining}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableCard>
        </>} />
    </div>
  );
}
