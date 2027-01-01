import type { Metadata } from "next";
import Link from "next/link";
import { Search } from "lucide-react";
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

  const count = catalogRes.ok ? `${allReports.length} built-in ${allReports.length === 1 ? "report" : "reports"} · ` : "";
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
      fullWidth
      breadcrumb={[{ label: "Analytics", href: `/analytics?${rangeParams}` }]}
      subtitle={`${count}${formatCalendarDate(from)} – ${formatCalendarDate(to)} for reports that use dates`}
      primary={<Link href="/reports/custom/new" prefetch={false} className={BUTTON_PRIMARY}>New custom report</Link>}
      secondary={[
        <Link key="briefing" href="/reports/briefing" prefetch={false} className={BUTTON_SECONDARY}>Traffic and orders</Link>,
      ]}
    >
    <div className="space-y-5">
      {!catalogRes.ok && (
        <div role="alert" className="banner banner-err">
          Could not load reports. {catalogRes.error}
        </div>
      )}

      {/* The toolbar combines view tabs, search and the date range. */}
      <section aria-label="Built-in reports" className="min-w-0">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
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
                  className={`inline-flex min-h-10 items-center rounded-[var(--radius-sm)] px-2.5 py-1 text-[13px] leading-[18px] transition-colors sm:min-h-8 ${
                    active ? "bg-surface-strong text-fg" : "text-muted hover:bg-hover hover:text-fg"
                  }`}
                >
                  {cat}
                </Link>
              );
            })}
          </div>

          <form method="get" className="flex min-w-0 flex-wrap items-center gap-2">
            {activeCategory !== "All" && <input type="hidden" name="category" value={activeCategory} />}
            <div className="relative min-w-0 basis-full sm:w-60 sm:basis-auto">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-dim" aria-hidden="true" />
              <input
                type="search"
                name="q"
                defaultValue={q}
                aria-label="Search reports"
                placeholder="Search reports"
                className="min-h-10 w-full rounded-[var(--radius-sm)] border border-line-strong bg-surface py-1.5 pl-8 pr-3 text-[13px] text-fg placeholder:text-dim sm:min-h-8"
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
              className="rounded-[var(--radius-sm)] border border-line-strong min-h-10 bg-surface px-2.5 py-1.5 text-[13px] text-fg sm:min-h-8"
            >
              {DATE_PRESETS.filter((p) => p.key !== "custom" || preset === "custom").map((p) => (
                <option key={p.key} value={p.key}>
                  {p.label}
                </option>
              ))}
            </NativeSelect>
            <button
              type="submit"
              className="rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2.5 min-h-10 py-1 text-[13px] font-medium text-fg hover:bg-hover sm:min-h-8"
            >
              Apply
            </button>
          </form>
        </div>

        {!catalogRes.ok ? null : allReports.length === 0 ? (
          <EmptyState title="No built-in reports available" description="There are no built-in reports for this store." />
        ) : filtered.length === 0 ? (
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
          <div className="overflow-x-auto rounded-[var(--radius-lg)] border border-line bg-surface">
            <table aria-label="Built-in reports" className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-line text-xs text-muted [&_th]:font-normal">
                  <th className="px-4 py-2.5">Name</th>
                  <th className="hidden px-4 py-2.5 sm:table-cell">Category</th>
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
                      <th scope="row" id={`report-${report.slug}`} className="px-4 py-2.5 wrap-anywhere">
                        <Link href={openHref} prefetch={false} className="font-medium text-fg underline-offset-4 hover:underline">
                          {report.name}
                        </Link>
                        <span className="block text-[13px] font-normal leading-[18px] text-muted sm:hidden">{report.category}</span>
                      </th>
                      <td className="hidden whitespace-nowrap px-4 py-2.5 sm:table-cell">{report.category}</td>
                      <td className="hidden max-w-md px-4 py-2.5 text-[13px] leading-[18px] text-muted md:table-cell">
                        {report.description}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 text-right">
                        <a
                          href={csvHref}
                          download
                          aria-describedby={`report-${report.slug}`}
                          className="inline-flex min-h-10 items-center text-[13px] font-medium text-fg underline underline-offset-4 sm:min-h-6"
                        >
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
        </div>
        {!customRes.ok ? (
          <p role="alert" className="banner banner-err m-4">Could not load saved custom reports. Reload this page to try again.</p>
        ) : customReports.length === 0 ? (
          <p className="px-4 py-4 text-[13px] leading-[18px] text-muted">No saved custom reports. Build one from sales, orders, products or inventory.</p>
        ) : (
          <ul className="divide-y divide-line">
            {customReports.map((r) => (
              <li key={r.id} className="flex items-center justify-between gap-3 px-4 py-2.5">
                <div className="min-w-0">
                  <Link href={`/reports/custom/${r.id}`} prefetch={false} className="wrap-anywhere font-medium text-fg underline-offset-4 hover:underline">{r.name}</Link>
                  {r.description && <p className="wrap-anywhere text-[13px] leading-[18px] text-muted">{r.description}</p>}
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
