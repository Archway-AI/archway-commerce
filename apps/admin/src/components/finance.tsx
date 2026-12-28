// Server pieces shared by the finance pages: the states every read can land in, and the transaction columns the payouts split view and
// the Transactions list both show (Date, Type, Order, Payout date, Charge, Fee, Net).
import { EmptyState } from "@archwayai/ui/ui";
import Link from "next/link";
import type { ReactNode } from "react";
import { Landmark, Lock } from "lucide-react";
import type { FinanceTransaction } from "../lib/engine-types.ts";
import { calendarLabel as formatDateShort } from "../lib/calendar-label.ts";
import { formatDateTime } from "../lib/format.ts";
import { formatFeeEffect, formatMoneyV2, transactionTypeLabel } from "../lib/finance.ts";
import { BUTTON_SECONDARY } from "./page.tsx";
import { StatusBadge } from "./ui.tsx";

/** A 403 from the engine: the person has no finance access. */
export function NoFinanceAccess() {
  return (
    <EmptyState role="alert" className="[&_p]:text-sm!" data-testid="finance-forbidden" icon={<Lock aria-hidden />}
      title="Finance access required" description="Ask the store owner to give you access to Finance."
      primaryLabel="Back to Commerce" primaryHref="/" />
  );
}

/** No Stripe key for this shop: `configured: false`. */
export function ConnectStripe() {
  return (
    <EmptyState data-testid="finance-connect-stripe" icon={<Landmark aria-hidden />} title="Connect Stripe"
      description="Connect this shop’s Stripe account to see your Stripe balance and payouts here.">
      <Link href="/settings" data-archway-action="finance.connect-stripe" className={BUTTON_SECONDARY}>Open settings</Link>
    </EmptyState>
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
    <Link href={`/orders/${order.orderId}`} className="text-fg hover:underline">Order {order.name.replace(/^#/, "")}</Link>
  ) : (
    <span className="text-dim">—</span>
  );

/** A transaction's cells for the seven columns, with dates in the shop's timezone. */
export function transactionCells(t: FinanceTransaction, timeZone: string): Record<"date" | "type" | "order" | "payoutDate" | "charge" | "fee" | "net", ReactNode> {
  const signed = (m: FinanceTransaction["amount"]) => <span className="whitespace-nowrap tabular-nums">{formatMoneyV2(m)}</span>;
  return {
    date: formatDateShort(t.transactionDate, timeZone),
    type: (
      <span className="inline-flex flex-wrap items-center gap-1.5 [overflow-wrap:normal]">
        {transactionTypeLabel(t.type)}
        {t.test && <StatusBadge label="Test" tone="neutral" />}
        {t.status === "pending" && <StatusBadge label="Pending" tone="neutral" />}
      </span>
    ),
    order: orderLink(t.associatedOrder),
    payoutDate: t.associatedPayout?.arrivalDate ? formatDateShort(t.associatedPayout.arrivalDate, timeZone) : <span className="text-dim">—</span>,
    charge: signed(t.amount),
    fee: signed(t.fee),
    net: <><span className="md:hidden">Net </span>{signed(t.net)}</>,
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
export function TransactionsTable({ transactions, timeZone, pending }: { pending: boolean; transactions: readonly FinanceTransaction[]; timeZone: string }) {
  const columns = TRANSACTION_COLUMNS.filter(c => c.key !== "payoutDate" && (!pending || c.key !== "type"));
  return (
    <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
      <table data-testid="transactions-table" className="w-full border-collapse text-left text-sm">
        <thead>
          <tr className="border-b border-line text-xs font-medium text-muted">
            {columns.map((c) => (
              <th key={c.key} className={`whitespace-nowrap px-3 py-1.5 font-medium ${"align" in c ? "text-right" : ""}`}>{pending && c.key === "charge" ? "Gross" : c.label}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {transactions.map((t) => {
            const cells = transactionCells(t, timeZone);
            return (
              <tr key={t.id} className="h-11 hover:bg-hover">
                {columns.map((c) => (
                  <td key={c.key} className={`whitespace-nowrap px-3 py-1 ${"align" in c ? "text-right tabular-nums" : ""}`}>{pending && c.key === "fee" ? formatFeeEffect(t.fee) : cells[c.key]}{pending && c.key === "order" && (t.test || t.status === "pending") && <span className="block text-sm text-fg">{cells.type}</span>}</td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
