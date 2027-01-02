// The left pane lists pending funds first, then payouts by week. The right pane shows totals and transactions.
// /finance/payouts selects Pending. /finance/payouts/<id> selects a payout.
import Link from "next/link";
import { notFound } from "next/navigation";
import { ChevronLeft, ChevronRight, Download, ListFilter, Search } from "lucide-react";
import { ConnectPaymentProvider, FinanceError, NoFinanceAccess, StaleNotice, TransactionsTable } from "../../../../components/finance.tsx";
import { BUTTON_SECONDARY, Page } from "../../../../components/page.tsx";
import { StatusBadge } from "../../../../components/ui.tsx";
import type { FinancePayout, FinancePayoutDetailResponse, FinancePayoutListResponse, FinanceSummaryResponse, FinanceTransaction, FinanceTransactionListResponse } from "../../../../lib/engine-types.ts";
import { financeExportHref } from "../../../../lib/export.ts";
import {
  formatMoneyV2, gidTail, groupByLocalDay, groupByWeek, inTab, localDay, PAYOUT_STATUSES, parseTab, payoutStatus, pickCurrency, sumMoney, TRANSACTION_TABS, transactionTypeLabel,
} from "../../../../lib/finance.ts";
import { financeRead, type FinanceRead } from "../../../../lib/finance-reads.ts";
import { formatDateShort } from "../../../../lib/format.ts";
import { pageHrefs } from "../../../../lib/index-query.ts";
import { matchesNeedle, slicePage } from "../../../../lib/reads.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";
import { NativeSelect } from "../../../../components/ui/native-select.tsx";

const PAGE_SIZE = 20;
const FILTER_KEYS = ["status", "from", "to"] as const;
const iconBtn = "inline-flex size-7 cursor-pointer items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg";

/** The first failure among reads that all had to succeed, as the page that shows it; null when every one is fine. */
function failure(reads: readonly FinanceRead<unknown>[]): "forbidden" | "notfound" | "error" | null {
  for (const kind of ["forbidden", "notfound", "error"] as const) if (reads.some((r) => r.kind === kind)) return kind;
  return null;
}

export async function PayoutsSplitView({ params, selectedId }: { params: Record<string, string>; selectedId: string | null }) {
  const session = await requireServerSession();
  const filters = Object.fromEntries(FILTER_KEYS.map((k) => [k, params[k] ?? ""]));
  const [rawList, rawSummary, rawDetail, rawPendingTx, timeZone] = await Promise.all([
    financeRead<FinancePayoutListResponse>(session, "payouts", { ...filters, limit: "50" }),
    financeRead<FinanceSummaryResponse>(session, "summary"),
    selectedId ? financeRead<FinancePayoutDetailResponse>(session, `payouts/${encodeURIComponent(selectedId)}`) : Promise.resolve(null),
    selectedId ? Promise.resolve(null) : financeRead<FinanceTransactionListResponse>(session, "transactions", { payoutId: "none", limit: "100" }),
    getShopTimezone(session),
  ]);

  // Cold-cache finance sync holds one lease per shop: if one sibling won the sync (stale: false) while another got "busy" (stale: true / 404),
  // re-read only the stale siblings once against the now-warm cache.
  const isFresh = (r: FinanceRead<{ stale?: boolean }> | null) => r?.kind === "ok" && r.data.stale === false;
  const isStale = (r: FinanceRead<{ stale?: boolean }> | null) => r?.kind === "ok" && r.data.stale === true;
  const anyFresh = [rawList, rawSummary, rawPendingTx].some(isFresh);
  const retryDetail = Boolean(selectedId) && anyFresh && rawDetail?.kind === "notfound";
  const [list, summary, detail, pendingTx] = anyFresh && ([rawList, rawSummary, rawPendingTx].some(isStale) || retryDetail)
    ? await Promise.all([
        isStale(rawList) ? financeRead<FinancePayoutListResponse>(session, "payouts", { ...filters, limit: "50" }) : Promise.resolve(rawList),
        isStale(rawSummary) ? financeRead<FinanceSummaryResponse>(session, "summary") : Promise.resolve(rawSummary),
        retryDetail ? financeRead<FinancePayoutDetailResponse>(session, `payouts/${encodeURIComponent(selectedId!)}`) : Promise.resolve(rawDetail),
        !selectedId && isStale(rawPendingTx) ? financeRead<FinanceTransactionListResponse>(session, "transactions", { payoutId: "none", limit: "100" }) : Promise.resolve(rawPendingTx),
      ])
    : [rawList, rawSummary, rawDetail, rawPendingTx];

  const actions = [
    { label: "Export", action: "finance.payouts.export", href: financeExportHref("payouts/export.csv", filters) },
    { label: "View transactions", action: "finance.transactions", href: "/finance/transactions" },
  ];
  const frame = (body: React.ReactNode) => <Page title="Payouts" secondary={actions}>{body}</Page>;

  const reads = [list, summary, ...(detail ? [detail] : []), ...(pendingTx ? [pendingTx] : [])];
  const failed = failure(reads);
  if (failed === "forbidden") return frame(<NoFinanceAccess />);
  if (failed === "notfound") notFound();
  if (failed === "error" || list.kind !== "ok" || summary.kind !== "ok") return frame(<FinanceError what="payouts" />);
  if (!summary.data.configured || list.data.configured === false) return frame(<ConnectPaymentProvider />);

  const payouts = list.data.payouts;
  const stale = list.data.stale || summary.data.stale;
  const syncedAt = summary.data.syncedAt ?? list.data.syncedAt;

  // What the right side shows.
  const selected: FinancePayout | null = detail?.kind === "ok" ? detail.data.payout : null;
  const allTransactions: FinanceTransaction[] =
    detail?.kind === "ok" ? detail.data.transactions : pendingTx?.kind === "ok" ? pendingTx.data.transactions : [];
  const pendingTotal = pickCurrency(summary.data.pendingBalance, session.principal.currency);

  const tab = parseTab(params.tab);
  const q = (params.q ?? "").trim();
  const now = new Date();
  const matching = allTransactions.filter(
    (t) => inTab(tab, t.transactionDate, now, timeZone) && (q === "" || matchesNeedle(q, transactionTypeLabel(t.type), t.associatedOrder?.name, t.stripeBalanceTransactionId, t.sourceId)),
  );
  const paged = slicePage(matching, params, PAGE_SIZE);
  const basePath = selected ? `/finance/payouts/${gidTail(selected.id)}` : "/finance/payouts";
  const { prevHref, nextHref } = pageHrefs(basePath, params, paged.nextCursor);

  const keep = new URLSearchParams();
  for (const k of FILTER_KEYS) if (filters[k]) keep.set(k, filters[k]);
  const withFilters = (path: string, extra: Record<string, string> = {}) => {
    const qs = new URLSearchParams(keep);
    for (const [k, v] of Object.entries(extra)) if (v) qs.set(k, v);
    return qs.size > 0 ? `${path}?${qs.toString()}` : path;
  };
  const tabHref = (key: string) => withFilters(basePath, { tab: key === "all" ? "" : key, q });
  const filtered = FILTER_KEYS.some((k) => filters[k]);
  const weeks = groupByWeek(payouts, (p) => p.arrivalDate, timeZone);
  const selectedDay = selected ? localDay(selected.arrivalDate, timeZone) : "";
  const sameDayPayouts = selected
    ? payouts.filter((p) => localDay(p.arrivalDate, timeZone) === selectedDay)
    : [];
  const rowCls = (on: boolean) => `flex items-center justify-between gap-2 px-3 py-2 text-[13px] hover:bg-hover ${on ? "bg-surface-strong font-semibold" : ""}`;

  const title = selected ? payoutStatus(selected.status).label : "Pending";
  const total = selected ? selected.net : pendingTotal;
  const sum = selected?.summary;
  const fees = sum ? sumMoney([sum.chargesFee, sum.refundsFee, sum.adjustmentsFee]) : null;

  return frame(
    <>
      {stale && <StaleNotice syncedAt={syncedAt} timeZone={timeZone} />}
      <div className="grid gap-4 lg:grid-cols-[300px_minmax(0,1fr)] lg:items-start">
        <aside aria-label="Payouts" data-testid="payout-list" className="rounded-[var(--radius-lg)] border border-line bg-surface">
          <div className="flex items-center justify-between border-b border-line px-3 py-1.5">
            <h2 className="text-[13px] font-semibold text-fg">Payouts</h2>
            <details className="relative">
              <summary aria-label="Filter payouts" className={`${iconBtn} list-none ${filtered ? "text-fg" : ""}`}><ListFilter className="size-4" aria-hidden /></summary>
              <form method="get" action={basePath} className="absolute right-0 z-10 mt-1 flex w-60 flex-col gap-2 rounded-[var(--radius-lg)] border border-line-strong bg-surface p-3 text-xs shadow-lg">
                <label className="flex flex-col gap-1 text-muted">Status
                  <NativeSelect name="status" defaultValue={filters.status} className="rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2 py-1 text-[13px] text-fg">
                    <option value="">Any</option>
                    {PAYOUT_STATUSES.map((s) => <option key={s} value={s}>{payoutStatus(s).label}</option>)}
                  </NativeSelect>
                </label>
                <label className="flex flex-col gap-1 text-muted">From
                  <input type="date" name="from" defaultValue={filters.from} className="rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2 py-1 text-[13px] text-fg" />
                </label>
                <label className="flex flex-col gap-1 text-muted">To
                  <input type="date" name="to" defaultValue={filters.to} className="rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2 py-1 text-[13px] text-fg" />
                </label>
                <div className="flex items-center justify-between gap-2">
                  <button type="submit" data-archway-action="finance.payouts.filter" className={BUTTON_SECONDARY}>Apply</button>
                  {filtered && <Link href={basePath} prefetch={false} className="text-muted underline">Clear</Link>}
                </div>
              </form>
            </details>
          </div>
          <div className="max-h-[70vh] overflow-y-auto">
            <Link href={withFilters("/finance/payouts")} prefetch={false} aria-current={selected ? undefined : "page"} data-testid="payout-row-pending" className={rowCls(!selected)}>
              <span>Pending</span>
              <span className="tabular-nums">{formatMoneyV2(pendingTotal)}</span>
            </Link>
            {payouts.length === 0 && <p className="border-t border-line px-3 py-6 text-center text-xs text-muted">{filtered ? "No payouts match these filters." : "Payouts will show here once your payment provider sends the first one."}</p>}
            {weeks.map((w) => {
              const dayGroups = groupByLocalDay(w.items, (p) => p.arrivalDate, timeZone);
              return (
                <div key={w.key} className="border-t border-line">
                  <h3 className="bg-surface-strong px-3 py-1 text-xs font-medium text-muted">{w.label}</h3>
                  <ul className="divide-y divide-line">
                    {dayGroups.map((dg) => {
                      if (dg.items.length === 1) {
                        const p = dg.items[0]!;
                        const on = selected?.id === p.id;
                        const st = payoutStatus(p.status);
                        return (
                          <li key={p.id}>
                            <Link href={withFilters(`/finance/payouts/${gidTail(p.id)}`)} prefetch={false} aria-current={on ? "page" : undefined} data-testid="payout-row" className={rowCls(on)}>
                              <span className="flex items-center gap-2">
                                {formatDateShort(p.arrivalDate, timeZone)}
                                {p.status !== "PAID" && <StatusBadge label={st.label} tone={st.tone} />}
                              </span>
                              <span className="tabular-nums">{formatMoneyV2(p.net)}</span>
                            </Link>
                          </li>
                        );
                      }
                      const firstCurrency = dg.items[0]?.net.currencyCode;
                      const sameCurrency = Boolean(firstCurrency && dg.items.every((p) => p.net.currencyCode === firstCurrency));
                      const dayTotal = sameCurrency ? sumMoney(dg.items.map((p) => p.net)) : null;
                      return (
                        <li key={dg.day} data-testid="payout-day-group" className="bg-surface">
                          <div className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs text-muted">
                            <span className="font-medium text-fg">
                              {formatDateShort(dg.items[0]!.arrivalDate, timeZone)} · {dg.items.length} payouts
                            </span>
                            {dayTotal && <span className="tabular-nums font-medium">{formatMoneyV2(dayTotal)}</span>}
                          </div>
                          <ul className="divide-y divide-line border-t border-line/60">
                            {dg.items.map((p, idx) => {
                              const on = selected?.id === p.id;
                              const st = payoutStatus(p.status);
                              return (
                                <li key={p.id}>
                                  <Link href={withFilters(`/finance/payouts/${gidTail(p.id)}`)} prefetch={false} aria-current={on ? "page" : undefined} data-testid="payout-row" className={`${rowCls(on)} pl-5`}>
                                    <span className="flex items-center gap-2">
                                      <span className="text-xs text-muted">#{idx + 1}</span>
                                      {p.status !== "PAID" ? <StatusBadge label={st.label} tone={st.tone} /> : <span className="text-xs text-muted">{st.label}</span>}
                                    </span>
                                    <span className="tabular-nums">{formatMoneyV2(p.net)}</span>
                                  </Link>
                                </li>
                              );
                            })}
                          </ul>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })}
          </div>
        </aside>

        <section aria-label="Payout detail" data-testid="payout-detail" className="min-w-0 rounded-[var(--radius-lg)] border border-line bg-surface">
          <div className="border-b border-line px-4 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <h2 data-testid="payout-title" className="text-base font-semibold text-fg">{title}</h2>
            </div>
            {selected && <p className="mt-0.5 text-xs text-muted">Payout date {formatDateShort(selected.arrivalDate, timeZone)} · {selected.stripePayoutId}</p>}
            {selected && sameDayPayouts.length > 1 && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5" data-testid="same-day-payout-switcher">
                <span className="text-xs text-muted">{sameDayPayouts.length} payouts on this date:</span>
                {sameDayPayouts.map((p, idx) => {
                  const active = p.id === selected.id;
                  return (
                    <Link
                      key={p.id}
                      href={withFilters(`/finance/payouts/${gidTail(p.id)}`)}
                      prefetch={false}
                      aria-current={active ? "page" : undefined}
                      className={`rounded-[var(--radius-sm)] border px-2 py-0.5 text-xs tabular-nums ${
                        active ? "border-line-strong bg-surface-strong font-semibold text-fg" : "border-line text-muted hover:bg-hover hover:text-fg"
                      }`}
                    >
                      #{idx + 1} · {formatMoneyV2(p.net)}
                    </Link>
                  );
                })}
              </div>
            )}
            <p className="mt-2 text-xs font-medium text-muted">Total</p>
            <p data-testid="payout-total" className="text-2xl font-semibold tracking-tight tabular-nums text-fg">{formatMoneyV2(total)}</p>
            {!selected && <p className="mt-1 text-xs text-muted">Pending balances may change as payments, fees, refunds, or adjustments are processed</p>}
            {sum && (
              <dl data-testid="payout-summary" className="mt-3 grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3 lg:grid-cols-5">
                {([["Charges", sum.chargesGross], ["Refunds", sum.refundsGross], ["Adjustments", sum.adjustmentsGross], ["Fees", fees], ["Net", selected.net]] as const).map(([label, value]) => (
                  <div key={label}>
                    <dt className="text-xs font-medium text-muted">{label}</dt>
                    <dd data-testid={`summary-${label.toLowerCase()}`} className="mt-0.5 text-sm font-semibold tabular-nums text-fg">{formatMoneyV2(value)}</dd>
                  </div>
                ))}
              </dl>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-2 py-1.5">
            <div role="tablist" aria-label="Period" className="flex flex-wrap items-center gap-0.5">
              {TRANSACTION_TABS.map((t) => (
                <Link key={t.key} role="tab" prefetch={false} aria-selected={tab === t.key} href={tabHref(t.key)}
                  className={`inline-flex items-center rounded-[var(--radius-sm)] px-2 py-1 text-[13px] font-medium ${tab === t.key ? "bg-surface-strong text-fg" : "text-muted hover:bg-hover"}`}>{t.label}</Link>
              ))}
            </div>
            <form method="get" action={basePath} role="search" className="relative min-w-[140px] flex-1">
              {FILTER_KEYS.map((k) => filters[k] ? <input key={k} type="hidden" name={k} value={filters[k]} /> : null)}
              {tab !== "all" && <input type="hidden" name="tab" value={tab} />}
              <Search className="pointer-events-none absolute left-2 top-1.5 size-3.5 text-dim" aria-hidden />
              <input name="q" type="search" aria-label="Search transactions" defaultValue={q} placeholder="Search transactions"
                className="w-full rounded-[var(--radius-sm)] border border-transparent bg-transparent py-1 pl-7 pr-2 text-[13px] placeholder:text-dim hover:border-line focus:border-line-strong focus:bg-bg" />
            </form>
            {selected && (
              <a href={financeExportHref(`payouts/${gidTail(selected.id)}/transactions.csv`)} download aria-label="Export transactions" title="Export transactions" data-archway-action="finance.payout.export" className={iconBtn}>
                <Download className="size-4" aria-hidden />
              </a>
            )}
          </div>

          {paged.items.length === 0 ? (
            <p data-testid="payout-empty" className="px-6 py-12 text-center text-sm text-muted">
              {allTransactions.length === 0 ? (selected ? "There are no transactions in this payout." : "Nothing is pending.") : "No transactions match."}
            </p>
          ) : (
            <TransactionsTable transactions={paged.items} timeZone={timeZone} />
          )}
          {(prevHref || nextHref) && (
            <nav aria-label="Pagination" className="flex items-center justify-center gap-1 border-t border-line py-1.5">
              {prevHref ? <Link href={prevHref} prefetch={false} aria-label="Previous page" className={iconBtn}><ChevronLeft className="size-4" aria-hidden /></Link> : <span aria-disabled="true" className={`${iconBtn} opacity-30`}><ChevronLeft className="size-4" aria-hidden /></span>}
              {nextHref ? <Link href={nextHref} prefetch={false} aria-label="Next page" className={iconBtn}><ChevronRight className="size-4" aria-hidden /></Link> : <span aria-disabled="true" className={`${iconBtn} opacity-30`}><ChevronRight className="size-4" aria-hidden /></span>}
            </nav>
          )}
        </section>
      </div>
    </>,
  );
}
