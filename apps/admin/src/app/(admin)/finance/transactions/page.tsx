import type { Metadata } from "next";
import { IndexTable, type IndexRow } from "../../../../components/index-table.tsx";
import { FinanceError, NoFinanceAccess, ConnectPaymentProvider, StaleNotice, TRANSACTION_COLUMNS, transactionCells } from "../../../../components/finance.tsx";
import { Page } from "../../../../components/page.tsx";
import type { FinanceTransactionListResponse } from "../../../../lib/engine-types.ts";
import { TRANSACTION_TYPES, transactionTypeLabel } from "../../../../lib/finance.ts";
import { financeRead } from "../../../../lib/finance-reads.ts";
import { pageHrefs } from "../../../../lib/index-query.ts";
import { flat } from "../../../../lib/list-page.tsx";
import { requireServerSession } from "../../../../lib/principal.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";
import { savedViewsFor } from "../../../../lib/views.ts";

export const metadata: Metadata = { title: "Transactions" };
export const dynamic = "force-dynamic";

const PAYOUTS = [{ label: "Payouts", href: "/finance/payouts" }];

export default async function TransactionsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireServerSession();
  const params = flat(await searchParams);
  const [read, views, timeZone] = await Promise.all([
    financeRead<FinanceTransactionListResponse>(session, "transactions", { type: params.type, from: params.from, to: params.to, payoutId: params.payoutId, cursor: params.cursor, limit: "20" }),
    savedViewsFor(session, "transactions"),
    getShopTimezone(session),
  ]);

  if (read.kind === "forbidden") return <Page title="Transactions" breadcrumb={PAYOUTS}><NoFinanceAccess /></Page>;
  if (read.kind !== "ok") return <Page title="Transactions" breadcrumb={PAYOUTS}><FinanceError what="transactions" /></Page>;
  if (read.data.configured === false) return <Page title="Transactions" breadcrumb={PAYOUTS}><ConnectPaymentProvider /></Page>;

  const rows: IndexRow[] = read.data.transactions.map((t) => ({ id: t.id, label: `${transactionTypeLabel(t.type)} ${t.associatedOrder?.name ?? ""}`.trim(), cells: transactionCells(t, timeZone) }));
  const { prevHref, nextHref } = pageHrefs("/finance/transactions", params, read.data.nextCursor);

  return (
    <Page title="Transactions" breadcrumb={PAYOUTS}>
      {read.data.stale && <StaleNotice syncedAt={read.data.syncedAt} timeZone={timeZone} />}
      <IndexTable
        resource="transactions"
        staffId={session.principal.id}
        columns={TRANSACTION_COLUMNS}
        rows={rows}
        filters={[
          { key: "type", label: "Type", type: "select", options: TRANSACTION_TYPES.map((t) => ({ value: t, label: transactionTypeLabel(t) })) },
          { key: "from", label: "From", type: "date" },
          { key: "to", label: "To", type: "date" },
          { key: "payoutId", label: "Payout", type: "text" },
        ]}
        params={params}
        views={views}
        prevHref={prevHref}
        nextHref={nextHref}
        searchable={false}
        empty={{ icon: "finance", text: "Transactions from your payments will show here." }}
      />
    </Page>
  );
}
