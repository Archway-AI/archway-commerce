// Server pieces shared by the finance pages: the states every read can land in, and the transaction columns the payouts split view and
// the Transactions list both show (Date, Type, Order, Payout date, Charge, Fee, Net).
import Link from "next/link";
import type { ReactNode } from "react";
import { Landmark, Lock } from "lucide-react";
import type { FinanceTransaction } from "../lib/engine-types.ts";
import { formatDateShort, formatDateTime } from "../lib/format.ts";
import { formatMoneyV2, isNegative, transactionTypeLabel } from "../lib/finance.ts";
import { BUTTON_SECONDARY } from "./page.tsx";
import { StatusBadge } from "./ui.tsx";

/** A 403 from the engine: the person has no finance access. */
export function NoFinanceAccess() {
  return (
    <div role="alert" data-testid="finance-forbidden" className="flex flex-col items-center gap-2 rounded-[var(--radius-lg)] border border-line bg-surface px-6 py-14 text-center">
      <Lock className="size-9 text-dim" aria-hidden />
      <p className="text-sm font-semibold text-fg">{"You don't have permission to view finances"}</p>
      <p className="max-w-sm text-xs text-muted">Ask the shop owner to give you finance access.</p>
    </div>
  );
}

/** No Stripe key for this shop: `configured: false`. */
export function ConnectStripe() {
  return (
    <div data-testid="finance-connect-stripe" className="flex flex-col items-center gap-2 rounded-[var(--radius-lg)] border border-line bg-surface px-6 py-14 text-center">
      <Landmark className="size-9 text-dim" aria-hidden />
      <p className="text-sm font-semibold text-fg">Connect Stripe</p>
      <p className="max-w-sm text-xs text-muted">Connect this shop&rsquo;s Stripe account to see your Stripe balance and payouts here.</p>
      <Link href="/settings" data-archway-action="finance.connect-stripe" className={`${BUTTON_SECONDARY} mt-2`}>Open settings</Link>
    </div>
  );
}

export function FinanceError({ what }: { what: string }) {
  return (
    <div role="alert" className="banner banner-err">
      We couldn&rsquo;t load {what}. Reload the page to try again.
    </div>
  );
}

/** Shown when the engine answered from its cache because Stripe failed (`stale: true`). */
export function StaleNotice({ syncedAt, timeZone }: { syncedAt: string | null | undefined; timeZone: string }) {
  return (
    <div role="status" data-testid="finance-stale" className="banner banner-warn mb-3">
      <p className="font-medium text-fg">Data may be out of date</p>
      <p className="mt-0.5 text-xs text-muted">
        We couldn&rsquo;t reach Stripe just now. {syncedAt ? `Showing what was last saved on ${formatDateTime(syncedAt, timeZone)}.` : "Showing what was last saved."}
      </p>
    </div>
  );
}

export const orderLink = (order: { orderId: string; name: string } | null) =>
  order ? (
    <Link href={`/orders/${order.orderId}`} className="font-medium text-fg hover:underline">{order.name}</Link>
  ) : (
    <span className="text-dim">—</span>
  );

/** A transaction's cells for the seven columns, with dates in the shop's timezone. */
export function transactionCells(t: FinanceTransaction, timeZone: string): Record<"date" | "type" | "order" | "payoutDate" | "charge" | "fee" | "net", ReactNode> {
  const signed = (m: FinanceTransaction["amount"]) => <span className={isNegative(m) ? "text-danger" : undefined}>{formatMoneyV2(m)}</span>;
  return {
    date: formatDateShort(t.transactionDate, timeZone),
    type: (
      <span className="inline-flex items-center gap-1.5">
        {transactionTypeLabel(t.type)}
        {t.status === "pending" && <StatusBadge label="Pending" tone="neutral" />}
      </span>
    ),
    order: orderLink(t.associatedOrder),
    payoutDate: t.associatedPayout?.arrivalDate ? formatDateShort(t.associatedPayout.arrivalDate, timeZone) : <span className="text-dim">—</span>,
    charge: signed(t.amount),
    fee: signed(t.fee),
    net: signed(t.net),
  };
}

export const TRANSACTION_COLUMNS = [
  { key: "date", label: "Date" },
  { key: "type", label: "Type" },
  { key: "order", label: "Order" },
  { key: "payoutDate", label: "Payout date" },
  { key: "charge", label: "Charge", align: "right" as const },
  { key: "fee", label: "Fee", align: "right" as const },
  { key: "net", label: "Net", align: "right" as const },
] as const;

/** The plain table the payouts split view shows (the Transactions list uses IndexTable with the same columns). */
export function TransactionsTable({ transactions, timeZone }: { transactions: readonly FinanceTransaction[]; timeZone: string }) {
  return (
    <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
      <table data-testid="transactions-table" className="w-full border-collapse text-left text-[13px]">
        <thead>
          <tr className="border-b border-line bg-surface-strong text-xs font-medium text-muted">
            {TRANSACTION_COLUMNS.map((c) => (
              <th key={c.key} className={`whitespace-nowrap px-3 py-1.5 font-medium ${"align" in c ? "text-right" : ""}`}>{c.label}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {transactions.map((t) => {
            const cells = transactionCells(t, timeZone);
            return (
              <tr key={t.id} className="h-9 hover:bg-hover">
                {TRANSACTION_COLUMNS.map((c) => (
                  <td key={c.key} className={`whitespace-nowrap px-3 py-1 ${"align" in c ? "text-right tabular-nums" : ""}`}>{cells[c.key]}</td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
