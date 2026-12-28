import { Disclosure, EmptyState } from "@archwayai/ui/ui";
import { Input as SharedInput } from "@archwayai/ui/ui";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ChevronLeft, ChevronRight, ChevronDown, TriangleAlert, Search, ShoppingBag } from "lucide-react";
import { ConnectStripe, FinanceError, NoFinanceAccess, StaleNotice, TransactionsTable } from "../../../../components/finance.tsx";
import { BUTTON_SECONDARY, Page } from "../../../../components/page.tsx";
import { StatusBadge } from "../../../../components/ui.tsx";
import type { FinancePayout, FinancePayoutDetailResponse, FinancePayoutListResponse, FinanceSummaryResponse, FinanceTransaction, FinanceTransactionListResponse } from "../../../../lib/engine-types.ts";
import { financeExportHref } from "../../../../lib/export.ts";
import {
  payoutBreakdown, formatFeeEffect, formatMoneyV2, sumMoney, gidTail, inTab, localDay, PAYOUT_STATUSES, parseTab, payoutStatus, TRANSACTION_TABS, transactionTypeLabel,
} from "../../../../lib/finance.ts";
import { financeRead, type FinanceRead } from "../../../../lib/finance-reads.ts";
import { calendarLabel as formatDateShort } from "@/lib/calendar-label.ts";
import { visiblePage } from "../../../../lib/index-query.ts";
import { matchesNeedle } from "../../../../lib/reads.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../../components/ui/dropdown-menu.tsx";
import { MetricStrip } from "@archwayai/ui/ui";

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
  if (filters.status === "all") filters.status = "";
  const [list, summary, detail, pendingTx, timeZone] = await Promise.all([
    financeRead<FinancePayoutListResponse>(session, "payouts", { ...filters, cursor: params.payoutCursor, limit: "50" }),
    financeRead<FinanceSummaryResponse>(session, "summary"),
    selectedId ? financeRead<FinancePayoutDetailResponse>(session, `payouts/${encodeURIComponent(selectedId)}`) : Promise.resolve(null),
    selectedId ? Promise.resolve(null) : financeRead<FinanceTransactionListResponse>(session, "transactions", { payoutId: "none", limit: "100" }),
    getShopTimezone(session),
  ]);

  const reads = [list, summary, ...(detail ? [detail] : []), ...(pendingTx ? [pendingTx] : [])];
  const failed = failure(reads);
  const exportPayouts = { label: "Export", action: "finance.payouts.export", href: financeExportHref("payouts/export.csv", filters) };
  const actions = [
    ...(failed === "forbidden" ? [] : [{ ...exportPayouts, variant: "outline" as const }]),
    { label: "View transactions", action: "finance.transactions", href: "/finance/transactions" },
  ];
  const frame = (body: React.ReactNode) => <Page title="Payouts" secondary={actions} tabCount={summary.kind === "ok" ? { id: "disputes", value: summary.data.disputes.open } : undefined}>{body}</Page>;

  if (failed === "forbidden") return frame(<NoFinanceAccess />);
  if (failed === "notfound") notFound();
  if (failed === "error" || list.kind !== "ok" || summary.kind !== "ok") return frame(<FinanceError what="payouts" />);
  if (!summary.data.configured || list.data.configured === false) return frame(<ConnectStripe />);

  const payouts = list.data.payouts;
  const stale = list.data.stale || summary.data.stale;
  const syncedAt = summary.data.syncedAt ?? list.data.syncedAt;


  const selected: FinancePayout | null = detail?.kind === "ok" ? detail.data.payout : null;
  const allTransactions: FinanceTransaction[] =
    detail?.kind === "ok" ? detail.data.transactions : pendingTx?.kind === "ok" ? pendingTx.data.transactions : [];
  const pendingTotal = summary.data.pendingBalance.map(m => summary.data.pendingBalance.length > 1 ? `${formatMoneyV2(m)} ${m.currencyCode}` : formatMoneyV2(m)).join(" · ") || "Not known";

  const tab = parseTab(params.tab);
  const q = (params.q ?? "").trim();
  const now = new Date();
  const matching = allTransactions.filter(
    (t) => inTab(tab, t.transactionDate, now, timeZone) && (q === "" || matchesNeedle(q, transactionTypeLabel(t.type), t.associatedOrder?.name, t.stripeBalanceTransactionId, t.sourceId)),
  );
  const basePath = selected ? `/finance/payouts/${gidTail(selected.id)}` : "/finance/payouts";
  const paged = visiblePage(matching, basePath, params, selected ? 6 : 20);
  const { prevHref, nextHref } = paged;

  const keep = new URLSearchParams();
  if (params.payoutCursor) keep.set("payoutCursor", params.payoutCursor);
  for (const k of FILTER_KEYS) if (filters[k]) keep.set(k, filters[k]);
  const withFilters = (path: string, extra: Record<string, string> = {}) => {
    const qs = new URLSearchParams(keep);
    for (const [k, v] of Object.entries(extra)) { if (v) qs.set(k, v); else qs.delete(k); }
    return qs.size > 0 ? `${path}?${qs.toString()}` : path;
  };
  const tabHref = (key: string) => withFilters(basePath, { tab: key === "all" ? "" : key, q });
  const filtered = FILTER_KEYS.some((k) => filters[k]);

  const selectedDay = selected ? localDay(selected.arrivalDate, timeZone) : "";
  const sameDayPayouts = selected
    ? payouts.filter((p) => localDay(p.arrivalDate, timeZone) === selectedDay)
    : [];
  const sum = selected && payoutBreakdown(selected);
  const staleMessage = stale && <StaleNotice syncedAt={syncedAt} timeZone={timeZone} />;
  const listView = !selected && (
    <section aria-label="Payouts" data-testid="payout-list" className="mb-5 min-w-0">
      <div className="mb-4 flex flex-wrap items-start gap-2">
        <DropdownMenu>
          <DropdownMenuTrigger asChild><button type="button" className={BUTTON_SECONDARY}><span className="text-muted">Status</span> {filters.status ? payoutStatus(filters.status).label : "Any"} <ChevronDown className="size-3" /></button></DropdownMenuTrigger>
          <DropdownMenuContent align="start">{["", ...PAYOUT_STATUSES].map(status => <DropdownMenuItem key={status} asChild>
            <Link href={withFilters(basePath, { status, payoutCursor: "" })}>{status ? payoutStatus(status).label : "Any"}</Link>
          </DropdownMenuItem>)}</DropdownMenuContent>
        </DropdownMenu>
        <details className="relative"><summary className={BUTTON_SECONDARY + " cursor-pointer list-none"}><span className="text-muted">Paid</span> {filters.from || filters.to ? "Custom dates" : "Any date"} <ChevronDown className="size-3" /></summary>
          <form method="get" action={basePath} className="absolute z-10 mt-1 grid gap-2 rounded-md border border-line bg-surface p-3 text-xs">
            {filters.status && <input type="hidden" name="status" value={filters.status} />}
            {(["from", "to"] as const).map(k => <label key={k} className="grid gap-1">{k === "from" ? "From" : "To"} (UTC)
              <SharedInput type="date" name={k} defaultValue={filters[k]} />
            </label>)}
            <button type="submit" data-archway-action="finance.payouts.filter" className={BUTTON_SECONDARY}>Apply</button>
          </form>
        </details>
        {filtered && <Link href={basePath} className="self-center text-sm underline">Clear</Link>}
      </div>
      <div className="min-w-0 max-w-full overflow-x-auto rounded-lg border border-line">
        <table className="commerce-row-status w-full whitespace-nowrap text-left text-sm">
          <thead><tr className="text-xs text-muted">{["Payout date", "Status", "Charges", "Refunds", "Adjustments", "Fees", "Net"].map((name,i) =>
            <th key={name} className={`p-3 font-medium ${i >= 2 ? "text-right" : ""}`}>{name}</th>)}</tr></thead>
          <tbody>{payouts.map((p,i) => {
            const st = payoutStatus(p.status);
            const breakdown = payoutBreakdown(p);
            return <tr key={p.id} data-testid="payout-row" className="border-t border-line hover:bg-hover">
              <td className="p-3"><Link className="font-medium hover:underline" href={withFilters(`/finance/payouts/${gidTail(p.id)}`)}>
                {formatDateShort(p.arrivalDate, timeZone)}{payouts.some(other => other !== p && localDay(other.arrivalDate, timeZone) === localDay(p.arrivalDate, timeZone)) && ` · Row ${i+1}`}
              </Link>
                <span className="block md:hidden">Net {formatMoneyV2(p.net)}</span>
                {!breakdown && <span className="block whitespace-normal text-[13px] text-muted">Breakdown unavailable</span>}
              </td>
              <td className="p-3"><StatusBadge capitalize={false} label={st.label} tone={st.tone} /></td>
              {[breakdown?.chargesGross, breakdown?.refundsGross, breakdown?.adjustmentsGross,
                breakdown && sumMoney([breakdown.chargesFee, breakdown.refundsFee, breakdown.adjustmentsFee]), p.net].map((amount,index) =>
                <td className="p-3 text-right tabular-nums" key={index}>{index === 3 ? formatFeeEffect(amount) : formatMoneyV2(amount).replace(/^-/, "−")}</td>)}
            </tr>;
          })}</tbody>
        </table>
        {!payouts.length && <p className="p-4">{filtered ? "No payouts match these filters." : "No payouts yet."}</p>}
      <div className="flex flex-wrap items-center gap-4 border-t border-line px-3 py-2 text-[13px] text-muted">
        <span>{params.payoutCursor || list.data.nextCursor ? `${payouts.length} payouts on this page` : `${payouts.length} of ${payouts.length} payouts`}</span>
        {params.payoutCursor && <Link className="underline" href={withFilters(basePath, { payoutCursor: "" })}>First page</Link>}
        {list.data.nextCursor && <Link className="underline" href={withFilters(basePath, { payoutCursor: list.data.nextCursor })}>Show more</Link>}
      </div>
      </div>
    </section>
  );
  const transactionSearch = (
    <form method="get" action={basePath} role="search" className="relative ml-auto w-full max-w-64">
              {FILTER_KEYS.map((k) => filters[k] ? <input key={k} type="hidden" name={k} value={filters[k]} /> : null)}
              {tab !== "all" && <input type="hidden" name="tab" value={tab} />}
              <Search className="pointer-events-none absolute left-2 top-1.5 size-3.5 text-dim" aria-hidden />
              <input name="q" type="search" aria-label="Search transactions" defaultValue={q} placeholder="Search transactions"
                className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-surface py-1 pl-7 pr-2 text-[13px] placeholder:text-dim hover:border-line focus:border-line-strong focus:bg-bg" />
            </form>
  );
  const transactions = (
        <section aria-label="Payout detail" data-testid="payout-detail" className={selected ? "min-w-0 space-y-3" : "min-w-0 space-y-3 rounded-lg border border-line"}>
          {selected && !sum && <p>Net {formatMoneyV2(selected.net)} · Breakdown unavailable</p>}
          {sum && selected && (
            <>
              <MetricStrip label="Payout summary" data-testid="payout-summary"
                items={([["Charges", sum.chargesGross], ["Refunds", sum.refundsGross], ["Adjustments", sum.adjustmentsGross],
                  ["Fees", sumMoney([sum.chargesFee, sum.refundsFee, sum.adjustmentsFee])], ["Net", selected.net]] as const)
                  .map(([label, value]) => ({ label, value: label === "Fees" ? formatFeeEffect(value) : formatMoneyV2(value).replace(/^-/, "−") }))} />

            </>
          )}
          <div className="px-3 pt-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
            {!selected ? <h2 data-testid="payout-title" className="font-medium">Pending balance transactions</h2> :
              <span data-testid="payout-title"><StatusBadge capitalize={false} label={payoutStatus(selected.status).label} tone={payoutStatus(selected.status).tone} /></span>}
            {selected && <p className="text-[13px] text-muted">{selected.status === "PAID" ? "on " : "Payout date · "}{formatDateShort(selected.arrivalDate, timeZone)}.{allTransactions.length > 0 && ` Covers ${formatDateShort(allTransactions[allTransactions.length - 1]!.transactionDate, timeZone)} to ${formatDateShort(allTransactions[0]!.transactionDate, timeZone)}.`}</p>}
            </div>{selected && transactionSearch}</div>
            {selected && !sum && <Disclosure summary="For developers">{selected.stripePayoutId}</Disclosure>}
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
            {!selected && (
              <div className="my-2 flex flex-wrap items-center justify-between gap-2">
                <p data-testid="payout-row-pending" className="text-sm">Pending balance · <strong data-testid="payout-total">{pendingTotal}</strong></p>
                <Link href="/finance/transactions?payoutId=none" className="text-sm underline">View pending transactions</Link>
              </div>
            )}
            {!selected && <p className="text-sm"><span>Balances may change as payments settle.</span> Search covers up to 100 pending transactions.</p>}
          </div>

          {paged.items.length === 0 ? (
            <p data-testid="payout-empty" className="px-6 py-12 text-center text-sm text-muted">
              {allTransactions.length === 0 ? (selected ? "There are no transactions in this payout." : "Nothing is pending.") : "No transactions match."}
            </p>
          ) : (
            <div className={selected ? "rounded-lg border border-line max-sm:[&_td]:px-1 max-sm:[&_th]:px-1 max-sm:[&_td:nth-child(-n+3)]:whitespace-normal max-sm:[&_td:last-child_span:first-child]:block" : ""}>
              <TransactionsTable transactions={paged.items} timeZone={timeZone} pending={!selected} />
              <div className="flex items-center justify-between gap-2 border-t border-line px-3 py-2 text-[13px] text-muted">
                <span>{paged.items.length} of {matching.length} {selected ? "transactions" : "loaded transactions"}</span>
                {paged.moreHref && <Link href={paged.moreHref} scroll={false} className={BUTTON_SECONDARY}>Show more</Link>}
              </div>
            </div>
          )}
          {(prevHref || nextHref) && (
            <nav aria-label="Pagination" className="flex items-center justify-center gap-1 border-t border-line py-1.5">
              {prevHref ? <Link href={prevHref} prefetch={false} aria-label="Previous page" className={iconBtn}><ChevronLeft className="size-4" aria-hidden /></Link> : <span aria-disabled="true" className={`${iconBtn} opacity-30`}><ChevronLeft className="size-4" aria-hidden /></span>}
              {nextHref ? <Link href={nextHref} prefetch={false} aria-label="Next page" className={iconBtn}><ChevronRight className="size-4" aria-hidden /></Link> : <span aria-disabled="true" className={`${iconBtn} opacity-30`}><ChevronRight className="size-4" aria-hidden /></span>}
            </nav>
          )}
          <Disclosure summary="More" open={tab !== "all" || Boolean(!selected && q)}>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-2 py-1.5">
              <div role="tablist" aria-label="Period" className="flex flex-wrap items-center gap-0.5">
                {TRANSACTION_TABS.map((t) => (
                  <Link key={t.key} role="tab" prefetch={false} aria-selected={tab === t.key} href={tabHref(t.key)}
                    className={`inline-flex items-center rounded-[var(--radius-sm)] px-2 py-1 text-[13px] font-medium ${tab === t.key ? "bg-surface-strong text-fg" : "text-muted hover:bg-hover"}`}>{t.label}</Link>
                ))}
              </div>
              {!selected && transactionSearch}
            </div>
            {sum && selected && <div className="p-3 text-sm"><p className="mb-2 text-xs text-muted">Provider reference · {selected.stripePayoutId}</p><dl aria-label="Fee breakdown" className="max-w-md divide-y divide-line text-sm">
                {([["Charge fees", sum.chargesFee], ["Refund fees", sum.refundsFee], ["Adjustment fees", sum.adjustmentsFee]] as const)
                  .map(([label, value]) => (
                    <div key={label} className="flex justify-between gap-3 py-1">
                      <dt className="text-muted">{label}</dt><dd className="tabular-nums">{formatMoneyV2(value)}</dd>
                    </div>
                  ))}
              </dl></div>}
          </Disclosure>
        </section>
  );
  if (!selectedId && !filtered && !params.payoutCursor && !list.data.nextCursor && !payouts.length) {
    return (
      <Page title="Finance" hideTabs secondary={[{ ...exportPayouts, variant: "secondary" }]}>
        {staleMessage}
        <div className="py-10 [&_p]:text-sm!">
          <EmptyState icon={<ShoppingBag aria-hidden className="size-4" />} title="No payouts yet" description="Payouts appear here after your payment provider sends them." />
        </div>
        {allTransactions.length || summary.data.pendingBalance.length ? transactions : null}
      </Page>
    );
  }
  if (!selected) return frame(<>{staleMessage}{listView}{transactions}</>);
  return <Page title={`Payout of ${formatDateShort(selected.arrivalDate, timeZone)}`}
    breadcrumb={[{ label: "Finance", href: withFilters("/finance/payouts") }]}
    secondary={[<a key="export" href={financeExportHref(`payouts/${gidTail(selected.id)}/transactions.csv`)} download data-archway-action="finance.payout.export" className={BUTTON_SECONDARY}>Export transactions</a>]}>
    {staleMessage}<div className="mb-3 flex items-center gap-3 rounded-md border border-line bg-surface px-4 py-3 text-sm"><TriangleAlert className="size-4 shrink-0 text-warning" aria-hidden /><div><strong>Payout export includes all transactions.</strong> <span className="text-[13px] text-muted">Search and date filters only change the table.</span></div></div>{transactions}
  </Page>;
}
