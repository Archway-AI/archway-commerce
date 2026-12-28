import { Disclosure } from "@archwayai/ui/ui";
import { Input as SharedInput } from "@archwayai/ui/ui";
import { MetricStrip } from "@archwayai/ui/ui";
import type { Metadata } from "next";
import Link from "next/link";
import { ConnectStripe, FinanceError, NoFinanceAccess, StaleNotice } from "../../../components/finance.tsx";
import { BUTTON_SECONDARY, Page } from "../../../components/page.tsx";
import { Card, StatusBadge } from "../../../components/ui.tsx";
import type { FinanceSummaryResponse, MoneyV2 } from "../../../lib/engine-types.ts";
import { FINANCE_RANGES, formatFeeEffect, formatMoneyV2, gidTail, payoutStatus, resolveFinanceRange } from "../../../lib/finance.ts";
import { financeRead } from "../../../lib/finance-reads.ts";
import { calendarLabel as formatDateShort } from "@/lib/calendar-label.ts";
import { flat } from "../../../lib/list-page.tsx";
import { requireServerSession } from "../../../lib/principal.ts";
import { getShopTimezone } from "../../../lib/shop-timezone.ts";

export const metadata: Metadata = { title: "Finance" };
export const dynamic = "force-dynamic";

function balances(list: readonly MoneyV2[], zero: string) {
  return list.map(m => list.length > 1 ? `${formatMoneyV2(m)} ${m.currencyCode}` : formatMoneyV2(m)).join(" · ") || zero;
}

export default async function FinancePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireServerSession();
  const params = flat(await searchParams);
  const range = resolveFinanceRange(params, new Date());
  const [read, timeZone] = await Promise.all([
    financeRead<FinanceSummaryResponse>(session, "summary", { from: range.from, to: range.to }),
    getShopTimezone(session),
  ]);

  const actions = [{ label: "View payouts", variant: "outline" as const, action: "finance.payouts", href: "/finance/payouts" }];

  if (read.kind === "forbidden") return <Page title="Finance" hideTabs><NoFinanceAccess /></Page>;
  if (read.kind !== "ok") return <Page title="Finance"><FinanceError what="your finances" /></Page>;
  const s = read.data;
  const zero = s.syncedAt ? formatMoneyV2({ amount: "0", currencyCode: session.principal.currency }) : "—";
  const disputesLink = (
    <Link href="/finance/disputes?status=NEEDS_RESPONSE" prefetch={false} data-testid="open-disputes" className="block rounded-[var(--radius-lg)] border border-line bg-surface p-4 hover:border-line-strong">
      <p className="text-xs font-medium text-muted">Open chargebacks and inquiries</p>
      <p className="mt-1.5 text-2xl font-semibold tracking-tight text-fg tabular-nums">{s.disputes.open}</p>
      <p className="mt-1 text-xs text-dim">{s.disputes.total} in total</p>
    </Link>
  );
  if (!s.configured) return <Page title="Finance">{disputesLink}<ConnectStripe /></Page>;

  const presetHref = (key: string) => `/finance?range=${key}`;
  return (
    <Page title="Finance" tabCount={{ id: "disputes", value: s.disputes.open }} secondary={actions}>
      {s.stale && <StaleNotice syncedAt={s.syncedAt} timeZone={timeZone} />}

      <MetricStrip className="[&_dd+dd]:text-[13px]! [&_dd+dd]:text-dim!" label="Balances" items={[
        { label: "Available balance", value: balances(s.balance, zero), caption: "Ready to be paid out" },
        { label: "Pending balance", value: balances(s.pendingBalance, zero), caption: "As payments settle" },
        { label: "Next payout", value: s.nextPayout ? formatMoneyV2(s.nextPayout.net) : "None scheduled",
          caption: s.nextPayout && <Link className="hover:underline" href={`/finance/payouts/${gidTail(s.nextPayout.id)}`}>{formatDateShort(s.nextPayout.arrivalDate, timeZone)} · {payoutStatus(s.nextPayout.status).label}</Link> },
        { label: "Open chargebacks and inquiries", value: s.disputes.open, caption: <Link href="/finance/disputes?status=NEEDS_RESPONSE" className="underline" data-testid="open-disputes">{s.disputes.open} open · {s.disputes.total} in total</Link> },
      ]} />
      <div className="my-4 flex flex-wrap items-center justify-between gap-3">
        <div><h2 className="text-[15px] font-semibold">Payments summary</h2>
          <p className="text-xs text-muted">{formatDateShort(range.from, "UTC")} to {formatDateShort(range.to, "UTC")} · UTC</p></div>
        <div className="flex flex-wrap items-center gap-1">
          {Object.entries(FINANCE_RANGES).map(([key, r]) => (
            <Link key={key} href={presetHref(key)} prefetch={false} aria-current={range.key === key ? "page" : undefined}
              className="rounded-sm px-2.5 py-1 text-[13px] text-muted aria-[current=page]:font-medium aria-[current=page]:text-fg hover:bg-hover aria-[current=page]:bg-hover">{r.label}</Link>
          ))}
          <Disclosure open={range.key === "custom"} summary="Choose dates" className="[&>summary]:min-h-8! [&>summary]:rounded-[var(--radius-sm)] [&>summary]:border [&>summary]:border-line [&>summary]:px-3 [&>summary]:font-medium! [&>summary]:text-fg! [&>summary>svg]:order-last!">
            <form method="get" action="/finance" aria-label="Date range" className="mt-2 flex flex-wrap items-end gap-2 text-xs">
              <label className="flex flex-col gap-1 text-muted">From
                <SharedInput type="date" name="from" defaultValue={range.from} className="rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2 py-1 text-[13px] text-fg" />
              </label>
              <label className="flex flex-col gap-1 text-muted">To
                <SharedInput type="date" name="to" defaultValue={range.to} className="rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2 py-1 text-[13px] text-fg" />
              </label>
              <button type="submit" data-archway-action="finance.range" className={BUTTON_SECONDARY}>Apply</button>
            </form>
          </Disclosure>
        </div>
      </div>
        {s.totals.length === 0 ? (
          <p className="text-sm text-muted">No payments in this period.</p>
        ) : (
          s.totals.map((t) => (
            <MetricStrip key={t.currencyCode} className="mb-3" label={t.currencyCode} data-testid={`totals-${t.currencyCode}`}
              items={([["Charges", t.charges], ["Refunds", t.refunds], ["Fees", t.fees], ["Chargebacks", t.disputes], ["Net", t.net]] as const)
                .map(([label, amount]) => ({ label: s.totals.length > 1 ? `${label} · ${t.currencyCode}` : label, value: label === "Fees" ? formatFeeEffect(amount) : formatMoneyV2(amount).replace(/^-/, "−") }))} />
          ))
        )}

      <Card className="mt-4" title="Recent payouts" actions={<Link href="/finance/payouts" prefetch={false} className={BUTTON_SECONDARY}>All payouts</Link>}>
        {s.recentPayouts.length === 0 ? (
          <p className="text-sm text-muted">Payouts will show here once Stripe sends the first one.</p>
        ) : (
          <div className="-mx-4 sm:-mx-5">
            <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
              <table data-testid="recent-payouts" className="commerce-row-status w-full border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-line text-xs font-medium text-muted">
                    <th className="w-3/5 px-4 py-1.5 font-medium sm:px-5">Payout date</th>
                    <th className="px-3 py-1.5 font-medium">Status</th>
                    <th className="px-4 py-1.5 text-right font-medium sm:px-5">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {s.recentPayouts.map((p) => (
                    <tr key={p.id} className="h-11 hover:bg-hover">
                      <td className="whitespace-nowrap px-4 py-1 sm:px-5"><Link href={`/finance/payouts/${gidTail(p.id)}`} prefetch={false} className="font-medium text-fg hover:underline">{formatDateShort(p.arrivalDate, timeZone)}</Link></td>
                      <td className="whitespace-nowrap px-3 py-1"><StatusBadge capitalize={false} label={payoutStatus(p.status).label} tone={payoutStatus(p.status).tone} /></td>
                      <td className="whitespace-nowrap px-4 py-1 text-right tabular-nums sm:px-5"><span className={formatMoneyV2(p.net).startsWith("-") ? "text-danger" : ""}>{formatMoneyV2(p.net)}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </Card>
    </Page>
  );
}
