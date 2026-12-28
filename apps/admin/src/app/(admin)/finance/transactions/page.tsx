import type { Metadata } from "next";
import { IndexTable, type IndexRow } from "../../../../components/index-table.tsx";
import { FinanceError, NoFinanceAccess, ConnectStripe, StaleNotice, TRANSACTION_COLUMNS, transactionCells } from "../../../../components/finance.tsx";
import { Page } from "../../../../components/page.tsx";
import type { FinanceTransactionListResponse } from "../../../../lib/engine-types.ts";
import Link from "next/link";
import { ChevronDown } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../../components/ui/dropdown-menu.tsx";
import { FINANCE_RANGES, resolveFinanceRange, transactionHref, TRANSACTION_TYPES, transactionTypeLabel } from "../../../../lib/finance.ts";
import { financeRead } from "../../../../lib/finance-reads.ts";
import { pageHrefs } from "../../../../lib/index-query.ts";
import { flat } from "../../../../lib/list-page.tsx";
import { requireServerSession } from "../../../../lib/principal.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";
import { savedViewsFor } from "../../../../lib/views.ts";

export const metadata: Metadata = { title: "Transactions" };
export const dynamic = "force-dynamic";



function transactionFilters(params: Record<string, string>, timeZone: string) {
  const now = new Date();
  const ranges = Object.keys(FINANCE_RANGES).map(range => resolveFinanceRange({ range }, now));
  const period = ranges.find(r => r.from === params.from && r.to === params.to);
  const menu = (title: string, value: string, choices: [string, Record<string, string>][]) => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" aria-label={title + " " + value} className="flex min-h-8 items-center gap-2 rounded-sm border border-line px-3 text-[13px]">
          <span className="text-dim">{title}</span><strong className="font-medium">{value}</strong><ChevronDown className="size-3" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {choices.map(([label, patch]) => <DropdownMenuItem key={label} className="font-medium! text-muted!" asChild>
          <Link href={transactionHref(params, patch)} prefetch={false}>{label}</Link>
        </DropdownMenuItem>)}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const controls = (
    <div className="order-first mr-auto flex flex-wrap items-center gap-2">
      {menu("Type", params.type ? transactionTypeLabel(params.type) : "All", [
        ["All transaction types", { type: "" }], ["Payments", { type: "CHARGE" }], ["Refunds", { type: "REFUND" }],
        ["Fees", { type: "STRIPE_FEE" }], ["Adjustments", { type: "ADJUSTMENT" }],
      ])}
      {menu("Date", (period?.label ?? (params.from || params.to ? "Custom dates" : "All dates")), [
        ["All dates", { from: "", to: "" }], ...ranges.map(({ label, from, to }): [string, Record<string, string>] => [label, { from, to }]),
      ])}
      {menu("Payout", (params.payoutId === "none" ? "Awaiting payout" : params.payoutId ? "Selected payout" : "Any"), [
        ["Any payout", { payoutId: "" }], ["Awaiting payout", { payoutId: "none" }],
      ])}
      <span className="text-[13px] text-muted">Times in {timeZone} · Date filters use UTC</span>
    </div>
  );
  return { controls, namedDateRange: Boolean(period) };
}

export default async function TransactionsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireServerSession();
  const params = flat(await searchParams);
  const [read, views, timeZone] = await Promise.all([
    financeRead<FinanceTransactionListResponse>(session, "transactions", { type: params.type, from: params.from, to: params.to, payoutId: params.payoutId, cursor: params.cursor, limit: "20" }),
    savedViewsFor(session, "transactions"),
    getShopTimezone(session),
  ]);

  if (read.kind === "forbidden") return <Page title="Transactions"><NoFinanceAccess /></Page>;
  if (read.kind !== "ok") return <Page title="Transactions"><FinanceError what="transactions" /></Page>;
  if (read.data.configured === false) return <Page title="Transactions"><ConnectStripe /></Page>;

  const rows: IndexRow[] = read.data.transactions.map((t) => ({ id: t.id, label: `${transactionTypeLabel(t.type)} ${t.associatedOrder?.name ?? ""}`.trim(), cells: transactionCells(t, timeZone) }));
  const { prevHref, nextHref } = pageHrefs("/finance/transactions", params, read.data.nextCursor);

  return (
    <Page title="Finance">
      {read.data.stale && <StaleNotice syncedAt={read.data.syncedAt} timeZone={timeZone} />}
      <IndexTable
        resource="transactions"
        {...transactionFilters(params, timeZone)}
        staffId={session.principal.id}
        columns={[...TRANSACTION_COLUMNS]}
        rows={rows}
        tableTotal={prevHref || nextHref ? undefined : rows.length}
        filters={[
          { key: "type", label: "Type", type: "select", options: TRANSACTION_TYPES.map((t) => ({ value: t, label: transactionTypeLabel(t) })) },
          { key: "from", label: "From", type: "date" },
          { key: "to", label: "To", type: "date" },
          { key: "payoutId", label: "Payout ID", type: "text" },
        ]}
        params={params}
        views={views}
        prevHref={prevHref}
        nextHref={nextHref}
        searchable={false}
        empty={{ icon: "finance", text: params.type || params.from || params.to || params.payoutId ? "No transactions match these filters." : "Transactions from your payments will show here." }}
      />
    </Page>
  );
}
