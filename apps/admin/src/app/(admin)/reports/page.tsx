import { PeriodMenu } from "./period-menu.tsx";
import { ReportCategories } from "./categories.tsx";
import type { Metadata } from "next";
import Link from "next/link";
import { Search } from "lucide-react";
import { BUTTON_PRIMARY, BUTTON_SECONDARY, Page } from "../../../components/page.tsx";
import { EmptyState } from "../../../components/ui.tsx";
import {
  buildReportQueryString,
  DATE_PRESETS,
  resolveDateRange,
} from "../../../lib/analytics-helpers.ts";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { CustomReportRecord, ReportCatalogResponse } from "../../../lib/engine-types.ts";
import { requireServerSession } from "../../../lib/principal.ts";


export const metadata: Metadata = { title: "Reports" };
export const dynamic = "force-dynamic";

const CATEGORIES = ["All", "Sales", "Orders", "Inventory", "Customers", "Behavior"] as const;

type ReportsSearchParams = {
  category?: string;
  q?: string;
  preset?: string;
  from?: string;
  to?: string;
};

export default async function ReportsLibraryPage({
  searchParams,
}: {
  searchParams: Promise<ReportsSearchParams>;
}) {
  const session = await requireServerSession();
  const params = await searchParams;
  const activeCategory =
    params.category && (CATEGORIES as readonly string[]).includes(params.category) ? params.category : "All";
  const q = (params.q ?? "").trim();
  const { preset, from, to } = resolveDateRange(params);

  const [catalogRes, customRes] = await Promise.all([
    engineOrgFetch<ReportCatalogResponse>(session, "/reports"),
    engineOrgFetch<{ reports: CustomReportRecord[] }>(session, "/reports/custom"),
  ]);
  const allReports = catalogRes.ok ? catalogRes.data.reports : [];
  const customReports = customRes.ok ? customRes.data.reports : [];

  const order = ["sales-over-time", "sales-by-product", "sales-by-variant", "sales-by-channel", "sales-by-discount", "profit-by-product", "tax-liability", "orders-over-time", "inventory-value", "inventory-sell-through", "low-stock", "average-order-value", "returning-customer-rate", "customer-cohorts", "conversion-funnel", "sessions"];
  const filtered = allReports.filter((r) => {
    if (activeCategory !== "All" && r.category !== activeCategory) return false;
    if (q) {
      const needle = q.toLowerCase();
      return (
        r.name.toLowerCase().includes(needle) ||
        r.description.toLowerCase().includes(needle) ||
        r.category.toLowerCase().includes(needle)
      );
    }
    return true;
  }).sort((a, b) => (order.includes(a.slug) ? order.indexOf(a.slug) : order.length) - (order.includes(b.slug) ? order.indexOf(b.slug) : order.length));

  const dateQuery = buildReportQueryString({ from, to });
  const rangeParams = new URLSearchParams();
  if (preset) rangeParams.set("preset", preset);
  if (from) rangeParams.set("from", from);
  if (to) rangeParams.set("to", to);

  const tabHref = (cat: string) => {
    const sp = new URLSearchParams(rangeParams);
    if (cat !== "All") sp.set("category", cat);
    if (q) sp.set("q", q);
    const qs = sp.toString();
    return qs ? `/reports?${qs}` : "/reports";
  };

  return (
    <Page
      title="Reports"
      breadcrumb={[{ label: "Analytics", href: `/analytics?${rangeParams}` }]}
      primary={<Link href="/reports/custom/new" prefetch={false} className={BUTTON_PRIMARY}>New custom report</Link>}
      secondary={[
        <Link key="briefing" href="/reports/briefing" prefetch={false} className={BUTTON_SECONDARY}>Traffic and orders</Link>,
      ]}
    >
    <div className="space-y-5">
      {!customRes.ok && <p role="alert">Could not load custom reports. {customRes.error}</p>}
      {!catalogRes.ok && (
        <div role="alert" className="banner banner-err">
          Could not load reports: {catalogRes.error}
        </div>
      )}

      {/* The toolbar combines view tabs, search and the date range. */}
      <section>
        <div className="mb-4 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <ReportCategories value={tabHref(activeCategory)} options={CATEGORIES.map(label => ({ label, value: tabHref(label) }))} />
          <form method="get" className="flex flex-wrap items-center gap-2">
            {activeCategory !== "All" && <input type="hidden" name="category" value={activeCategory} />}
            <div className="relative min-w-[200px] flex-1 sm:flex-initial">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-dim" aria-hidden="true" />
              <input
                type="search"
                name="q"
                defaultValue={q}
                aria-label="Search reports"
                placeholder="Search reports"
                className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg py-1.5 pl-8 pr-3 text-[13px] text-fg placeholder:text-dim"
              />
            </div>
            {preset === "custom" && (
              <>
                <input type="hidden" name="from" value={from} />
                <input type="hidden" name="to" value={to} />
              </>
            )}
            <input type="hidden" name="preset" value={preset} />
            <PeriodMenu field="preset" value={preset} options={DATE_PRESETS.filter(p => p.key !== "custom" || preset === "custom")} params={params} />
          </form>
        </div>


      {!catalogRes.ok ? null : filtered.length === 0 ? (
          <div className="p-6">
            <EmptyState
              title="No matching reports"
              description="Try clearing your search or switching to All categories."
              action={
                <Link
                  href="/reports"
                  prefetch={false}
                  className="inline-flex min-h-8 items-center justify-center rounded-[var(--radius-sm)] bg-primary px-3 py-1 text-xs font-medium text-on-primary hover:bg-primary-hover"
                >
                  Show all reports
                </Link>
              }
            />
          </div>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-line">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-line text-xs text-muted [&_th]:font-normal">
                  <th className="px-4 py-2.5">Name</th>
                  <th className="px-4 py-2.5">Category</th>
                  <th className="hidden px-4 py-2.5 md:table-cell">Summary</th>
                  <th className="px-4 py-2.5 text-right"><span className="sr-only">Export</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {filtered.map((report) => {
                  const qs = report.supportsDateRange ? dateQuery : "";
                  const openHref = `/reports/${report.slug}${qs}`;
                  const csvHref = `/api/admin${report.csvEndpoint}${qs}`;
                  return (
                    <tr key={report.slug} className="hover:bg-hover">
                      <td className="px-4 py-2.5">
                        <Link href={openHref} prefetch={false} className="font-medium text-fg underline-offset-4 hover:underline">
                          {report.name}
                        </Link>
                        <p className="mt-1 text-[13px] text-muted md:hidden">{report.description}</p>
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5">
                        {report.category}
                      </td>
                      <td className="hidden max-w-md px-4 py-2.5 text-[13px] text-muted md:table-cell" title={report.description}>
                        {report.description}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 text-right">
                        <a
                          href={csvHref}
                          download
                          className="text-[13px] font-medium underline"
                        >
                          Export
                        </a>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section id="custom-reports" className="mt-5 overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface">
        <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
          <h2 className="text-sm font-medium text-fg">Custom reports</h2>
        </div>
        {!customRes.ok ? null : customReports.length === 0 ? (
          <p className="px-4 py-4 text-xs text-muted">No saved custom reports. Build one from sales, orders, products or inventory.</p>
        ) : (
          <div className="overflow-x-auto"><table className="w-full text-left text-sm">
            <thead className="border-b border-line text-xs text-muted [&_th]:px-4 [&_th]:py-2.5 [&_th]:font-normal"><tr><th>Name</th><th>Data</th><th>Summary</th><th><span className="sr-only">Open</span></th></tr></thead>
            <tbody className="divide-y divide-line">{customReports.map(r => <tr key={r.id}>
              <td className="px-4 py-2.5">{r.name}</td><td className="px-4 py-2.5 capitalize">{r.dataset}</td><td className="px-4 py-2.5 text-muted">{r.description ?? "—"}</td>
              <td className="px-4 py-2.5 text-right"><Link href={`/reports/custom/${r.id}`} prefetch={false} aria-label={`Open ${r.name}`} className="underline">Open</Link></td>
            </tr>)}</tbody>
          </table></div>
        )}
      </section>
    </div>
    </Page>
  );
}
