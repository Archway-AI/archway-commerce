import { Card, EmptyState, StatCard } from "../../../../components/ui.tsx";
import { formatCalendarDate } from "../../../../lib/analytics-helpers.ts";
import { formatBps, funnelBarWidth, STAGE_TONES } from "../../../../lib/custom-report-helpers.ts";
import type {
  ConversionFunnelReportResponse,
  InventorySellThroughReportResponse,
  ProfitByProductReportResponse,
} from "../../../../lib/engine-types.ts";

const TH = "px-4 py-2.5";

function TableCard({ empty, children }: { empty: boolean; children: React.ReactNode }) {
  if (empty) return <EmptyState title="No rows for this selection" description="Try widening the date range." />;
  return (
    <section className="overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface">
      <div className="min-w-0 max-w-full overflow-x-auto">{children}</div>
    </section>
  );
}

const int = (v: number) => v.toLocaleString("en-US");

/** The funnel as bars sized against the sessions, each with its rate from the stage before and what dropped off. */
export function ConversionFunnelView({ data }: { data: ConversionFunnelReportResponse }) {
  const first = data.stages[0]?.count ?? 0;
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
            <tr className="border-b border-line bg-surface-strong text-xs font-medium text-muted">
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

export function ProfitByProductView({ data, fmtMoney }: { data: ProfitByProductReportResponse; fmtMoney: (v: number | null | undefined) => string }) {
  const hasCost = data.rows.some(row => row.cost_recorded);
  const partial = hasCost && data.totals.uncosted_products > 0;
  const costScope = partial ? "Products with complete costs only" : undefined;
  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Net sales" value={fmtMoney(data.totals.net_sales)} />
        <StatCard label="Cost of goods sold" value={hasCost ? fmtMoney(data.totals.cogs) : "—"} hint={costScope} />
        <StatCard label="Gross profit" value={hasCost ? fmtMoney(data.totals.gross_profit) : "—"} hint={costScope} />
        <StatCard label="Gross margin" value={hasCost ? formatBps(data.totals.gross_margin_bps) : "—"} hint={costScope} />
      </div>
      {data.totals.uncosted_products > 0 && (
        <div role="status" className="banner banner-warn">
          <p className="font-medium text-fg">
            {data.totals.uncosted_products} {data.totals.uncosted_products === 1 ? "product has" : "products have"} missing costs.
            {" "}Profit and margin exclude {fmtMoney(data.totals.uncosted_net_sales)} in net sales. Enter the missing variant costs to include these sales.
          </p>
        </div>
      )}
      <TableCard empty={data.rows.length === 0}>
        <table aria-label="Profit by product" className="w-full border-collapse text-left text-sm tabular-nums">
          <thead>
            <tr className="border-b border-line text-xs text-muted [&_th]:font-normal">
              <th className={TH}>Product</th>
              <th className={`${TH} text-right`}>Units sold</th>
              <th className={`${TH} text-right`}>Net sales</th>
              <th className={`${TH} text-right`}>Cost</th>
              <th className={`${TH} text-right`}>Gross profit</th>
              <th className={`${TH} text-right`}>Margin</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {data.rows.map((r) => (
              <tr key={r.product_id ?? r.product_title} className="hover:bg-hover">
                <th scope="row" className={`${TH} text-left font-medium text-fg`}>
                  {r.product_title}
                  {!r.cost_recorded && <span className="block text-[13px] font-normal leading-[18px] text-muted">
                    {r.units_costed > 0 ? "Some variant costs missing" : "No cost recorded"}
                  </span>}
                </th>
                <td className={`${TH} text-right`}>{int(r.units_sold)}</td>
                <td className={`${TH} text-right`}>{fmtMoney(r.net_sales)}</td>
                {r.cost_recorded ? (
                  <>
                    <td className={`${TH} text-right`}>{fmtMoney(r.cogs)}</td>
                    <td className={`${TH} text-right font-semibold text-fg`}>{fmtMoney(r.gross_profit)}</td>
                    <td className={`${TH} text-right`}>{formatBps(r.gross_margin_bps)}</td>
                  </>
                ) : (
                  <>
                    <td className={`${TH} text-right text-muted`}>—</td>
                    <td className={`${TH} text-right text-muted`}>—</td>
                    <td className={`${TH} text-right text-muted`}>—</td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </TableCard>
    </div>
  );
}

export function InventorySellThroughView({ data }: { data: InventorySellThroughReportResponse }) {
  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Sell-through" value={formatBps(data.totals.sell_through_bps)} />
        <StatCard label="Units sold" value={int(data.totals.units_sold)} />
        <StatCard label="Units left" value={int(data.totals.ending_inventory)} />
        <StatCard label="Days of inventory" value={data.totals.days_of_inventory_remaining === null ? "—" : String(data.totals.days_of_inventory_remaining)} />
      </div>
      <p className="text-xs text-muted">
        {formatCalendarDate(data.from)} to {formatCalendarDate(data.to)} ({data.days} days). Starting stock is what is left plus what sold, since stock is not
        recorded by day.
      </p>
      <TableCard empty={data.rows.length === 0}>
        <table className="w-full border-collapse text-left text-sm tabular-nums">
          <thead>
            <tr className="border-b border-line bg-surface-strong text-xs font-medium text-muted">
              <th className={TH}>Product</th>
              <th className={TH}>Variant</th>
              <th className={`${TH} text-right`}>Starting</th>
              <th className={`${TH} text-right`}>Sold</th>
              <th className={`${TH} text-right`}>Ending</th>
              <th className={`${TH} text-right`}>Sell-through</th>
              <th className={`${TH} text-right`}>Avg / day</th>
              <th className={`${TH} text-right`}>Days left</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {data.rows.map((r) => (
              <tr key={r.variant_id} className="hover:bg-hover">
                <td className={`${TH} font-medium text-fg`}>{r.product_title}</td>
                <td className={`${TH} text-muted`}>{r.variant_title}</td>
                <td className={`${TH} text-right`}>{int(r.starting_inventory)}</td>
                <td className={`${TH} text-right`}>{int(r.units_sold)}</td>
                <td className={`${TH} text-right`}>{int(r.ending_inventory)}</td>
                <td className={`${TH} text-right font-semibold text-fg`}>{formatBps(r.sell_through_bps)}</td>
                <td className={`${TH} text-right`}>{r.avg_daily_units}</td>
                <td className={`${TH} text-right`}>{r.days_of_inventory_remaining === null ? "—" : r.days_of_inventory_remaining}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableCard>
    </div>
  );
}
