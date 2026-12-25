import type { Metadata } from "next";
import Link from "next/link";
import { BarChart3, Download, Search } from "lucide-react";
import { BUTTON_PRIMARY, BUTTON_SECONDARY, Page } from "../../../components/page.tsx";
import { EmptyState, StatusBadge } from "../../../components/ui.tsx";
import {
  buildReportQueryString,
  DATE_PRESETS,
  formatCalendarDate,
  resolveDateRange,
} from "../../../lib/analytics-helpers.ts";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { CustomReportRecord, ReportCatalogResponse } from "../../../lib/engine-types.ts";
import { requireServerSession } from "../../../lib/principal.ts";
import { NativeSelect } from "../../../components/ui/native-select.tsx";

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
  });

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
      subtitle={`${allReports.length} reports · Date window ${formatCalendarDate(from)} – ${formatCalendarDate(to)}`}
      primary={
        <Link href={`/analytics?preset=${encodeURIComponent(preset)}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`} prefetch={false} className={BUTTON_PRIMARY}>
          <BarChart3 className="size-4" aria-hidden="true" />
          Analytics overview
        </Link>
      }
      secondary={[
        <Link key="new" href="/reports/custom/new" prefetch={false} className={BUTTON_SECONDARY}>New custom report</Link>,
        <Link key="briefing" href="/reports/briefing" prefetch={false} className={BUTTON_SECONDARY}>Traffic and orders</Link>,
      ]}
    >
    <div className="space-y-5">
      {!catalogRes.ok && (
        <div role="alert" className="banner banner-err">
          Could not load reports: {catalogRes.error}
        </div>
      )}

      {/* The toolbar combines view tabs, search and the date range. */}
      <section className="overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface">
        <div className="flex flex-col gap-3 border-b border-line p-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Report categories">
            {CATEGORIES.map((cat) => {
              const active = cat === activeCategory;
              return (
                <Link
                  key={cat}
                  href={tabHref(cat)}
                  prefetch={false}
                  role="tab"
                  aria-selected={active}
                  className={`rounded-[var(--radius-sm)] px-2.5 py-1 text-xs font-medium transition-colors ${
                    active ? "bg-surface-strong text-fg" : "text-muted hover:bg-hover hover:text-fg"
                  }`}
                >
                  {cat}
                </Link>
              );
            })}
          </div>

          <form method="get" className="flex flex-wrap items-center gap-2">
            {activeCategory !== "All" && <input type="hidden" name="category" value={activeCategory} />}
            <div className="relative min-w-[200px] flex-1 sm:flex-initial">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-dim" aria-hidden="true" />
              <input
                type="search"
                name="q"
                defaultValue={q}
                aria-label="Search reports"
                placeholder="Search reports…"
                className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg py-1.5 pl-8 pr-3 text-xs text-fg placeholder:text-dim"
              />
            </div>
            {preset === "custom" && (
              <>
                <input type="hidden" name="from" value={from} />
                <input type="hidden" name="to" value={to} />
              </>
            )}
            <NativeSelect
              name="preset"
              defaultValue={preset}
              aria-label="Date window"
              className="rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-xs text-fg"
            >
              {DATE_PRESETS.filter((p) => p.key !== "custom" || preset === "custom").map((p) => (
                <option key={p.key} value={p.key}>
                  {p.label}
                </option>
              ))}
            </NativeSelect>
            <button
              type="submit"
              className="rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2.5 min-h-8 py-1 text-xs font-medium text-fg hover:bg-hover"
            >
              Apply
            </button>
          </form>
        </div>

        {filtered.length === 0 ? (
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
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-line bg-surface-strong text-xs font-medium text-muted">
                  <th className="px-4 py-2.5">Name</th>
                  <th className="px-4 py-2.5">Category</th>
                  <th className="hidden px-4 py-2.5 md:table-cell">Summary</th>
                  <th className="px-4 py-2.5 text-right">Export</th>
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
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5">
                        <StatusBadge label={report.category} tone="neutral" />
                      </td>
                      <td className="hidden max-w-md px-4 py-2.5 text-xs text-muted md:table-cell">
                        {report.description}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 text-right">
                        <a
                          href={csvHref}
                          download
                          className="inline-flex items-center gap-1 rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2.5 py-1 text-xs font-medium text-fg hover:bg-hover"
                        >
                          <Download className="size-3.5 text-muted" aria-hidden="true" />
                          Export CSV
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
          <h2 className="text-sm font-semibold text-fg">Custom reports</h2>
          <Link href="/reports/custom/new" prefetch={false} className="text-xs font-medium text-muted hover:text-fg">New custom report</Link>
        </div>
        {customReports.length === 0 ? (
          <p className="px-4 py-4 text-xs text-muted">No saved custom reports. Build one from sales, orders, products or inventory.</p>
        ) : (
          <ul className="divide-y divide-line">
            {customReports.map((r) => (
              <li key={r.id} className="flex items-center justify-between gap-3 px-4 py-2.5">
                <div className="min-w-0">
                  <Link href={`/reports/custom/${r.id}`} prefetch={false} className="font-medium text-fg underline-offset-4 hover:underline">{r.name}</Link>
                  {r.description && <p className="truncate text-xs text-muted">{r.description}</p>}
                </div>
                <StatusBadge label={r.dataset} tone="neutral" />
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
    </Page>
  );
}
