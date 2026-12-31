import type { Metadata } from "next";
import Link from "next/link";
import { ConnectPaymentProvider, FinanceError, NoFinanceAccess, StaleNotice } from "../../../components/finance.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY, Page } from "../../../components/page.tsx";
import { Card, StatusBadge } from "../../../components/ui.tsx";
import type { FinanceSummaryResponse, MoneyV2 } from "../../../lib/engine-types.ts";
import { FINANCE_RANGES, formatMoneyV2, gidTail, isNegative, payoutStatus, resolveFinanceRange } from "../../../lib/finance.ts";
import { financeRead } from "../../../lib/finance-reads.ts";
import { formatDateShort } from "../../../lib/format.ts";
import { flat } from "../../../lib/list-page.tsx";
import { requireServerSession } from "../../../lib/principal.ts";
import { getShopTimezone } from "../../../lib/shop-timezone.ts";

export const metadata: Metadata = { title: "Finance" };
export const dynamic = "force-dynamic";

const Amounts = ({ list, testId, currency }: { list: readonly MoneyV2[]; testId: string; currency: string }) => (
  <p data-testid={testId} className="mt-1.5 space-y-0.5 text-2xl font-semibold tracking-tight text-fg tabular-nums">
    {list.length === 0 ? <span className="block">{formatMoneyV2({ amount: "0", currencyCode: currency })}</span> : list.map((m) => <span key={m.currencyCode} className="block">{formatMoneyV2(m)}</span>)}
  </p>
);

const Figure = ({ label, value, testId }: { label: string; value: MoneyV2; testId?: string }) => (
  <div className="min-w-0">
    <dt className="text-xs font-medium text-muted">{label}</dt>
    <dd data-testid={testId} className={`mt-0.5 text-sm font-semibold tabular-nums ${isNegative(value) ? "text-danger" : "text-fg"}`}>{formatMoneyV2(value)}</dd>
  </div>
);

export default async function FinancePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireServerSession();
  const params = flat(await searchParams);
  const range = resolveFinanceRange(params, new Date());
  const [read, timeZone] = await Promise.all([
    financeRead<FinanceSummaryResponse>(session, "summary", { from: range.from, to: range.to }),
    getShopTimezone(session),
  ]);

  const actions = [{ label: "View payouts", action: "finance.payouts", href: "/finance/payouts" }];

  if (read.kind === "forbidden") return <Page title="Finance"><NoFinanceAccess /></Page>;
  if (read.kind !== "ok") return <Page title="Finance"><FinanceError what="your finances" /></Page>;
  const s = read.data;
  const disputesLink = (
    <Link href="/finance/disputes?status=NEEDS_RESPONSE" prefetch={false} data-testid="open-disputes" className="block rounded-[var(--radius-lg)] border border-line bg-surface p-4 hover:border-line-strong">
      <p className="text-xs font-medium text-muted">Open chargebacks and inquiries</p>
      <p className="mt-1.5 text-2xl font-semibold tracking-tight text-fg tabular-nums">{s.disputes.open}</p>
      <p className="mt-1 text-xs text-dim">{s.disputes.total} in total</p>
    </Link>
  );
  if (!s.configured) return <Page title="Finance">{disputesLink}<ConnectPaymentProvider /></Page>;

  const presetHref = (key: string) => `/finance?range=${key}`;
  return (
    <Page title="Finance" secondary={actions}>
      {s.stale && <StaleNotice syncedAt={s.syncedAt} timeZone={timeZone} />}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-[var(--radius-lg)] border border-line bg-surface p-4">
          <p className="text-xs font-medium text-muted">Available balance</p>
          <Amounts list={s.balance} testId="balance-available" currency={session.principal.currency} />
          <p className="mt-1 text-xs text-dim">Ready to be paid out</p>
        </div>
        <div className="rounded-[var(--radius-lg)] border border-line bg-surface p-4">
          <p className="text-xs font-medium text-muted">Pending balance</p>
          <Amounts list={s.pendingBalance} testId="balance-pending" currency={session.principal.currency} />
          <p className="mt-1 text-xs text-dim">Becomes available as payments settle</p>
        </div>
        <div className="rounded-[var(--radius-lg)] border border-line bg-surface p-4" data-testid="next-payout">
          <p className="text-xs font-medium text-muted">Next payout</p>
          {s.nextPayout ? (
            <Link href={`/finance/payouts/${gidTail(s.nextPayout.id)}`} prefetch={false} className="mt-1.5 block">
              <span className="block text-2xl font-semibold tracking-tight text-fg tabular-nums">{formatMoneyV2(s.nextPayout.net)}</span>
              <span className="mt-1 flex items-center gap-2 text-xs text-dim">
                {formatDateShort(s.nextPayout.arrivalDate, timeZone)}
                <StatusBadge label={payoutStatus(s.nextPayout.status).label} tone={payoutStatus(s.nextPayout.status).tone} />
              </span>
            </Link>
          ) : (
            <p className="mt-1.5 text-sm text-muted">No payout is scheduled.</p>
          )}
        </div>
        {disputesLink}
      </div>

      <Card
        className="mt-4"
        title="Payments summary"
        description={`${range.label}${range.key === "custom" ? "" : ` (${range.from} to ${range.to})`}`}
        actions={
          <>
            {Object.entries(FINANCE_RANGES).map(([key, r]) => (
              <Link key={key} href={presetHref(key)} prefetch={false} aria-current={range.key === key ? "true" : undefined} className={range.key === key ? BUTTON_PRIMARY : BUTTON_SECONDARY}>{r.label}</Link>
            ))}
          </>
        }
      >
        <form method="get" action="/finance" aria-label="Date range" className="mb-4 flex flex-wrap items-end gap-2 text-xs">
          <label className="flex flex-col gap-1 text-muted">From
            <input type="date" name="from" defaultValue={range.from} className="rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2 py-1 text-[13px] text-fg" />
          </label>
          <label className="flex flex-col gap-1 text-muted">To
            <input type="date" name="to" defaultValue={range.to} className="rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2 py-1 text-[13px] text-fg" />
          </label>
          <button type="submit" data-archway-action="finance.range" className={BUTTON_SECONDARY}>Apply</button>
        </form>
        {s.totals.length === 0 ? (
          <p className="text-sm text-muted">No payments in this period.</p>
        ) : (
          s.totals.map((t) => (
            <div key={t.currencyCode} className="mb-3 last:mb-0" data-testid={`totals-${t.currencyCode}`}>
              {s.totals.length > 1 && <p className="mb-1 text-xs font-semibold text-fg">{t.currencyCode}</p>}
              <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3 lg:grid-cols-5">
                <Figure label="Charges" value={t.charges} testId="total-charges" />
                <Figure label="Refunds" value={t.refunds} testId="total-refunds" />
                <Figure label="Fees" value={t.fees} testId="total-fees" />
                <Figure label="Chargebacks" value={t.disputes} testId="total-disputes" />
                <Figure label="Net" value={t.net} testId="total-net" />
              </dl>
            </div>
          ))
        )}
      </Card>

      <Card className="mt-4" title="Recent payouts" actions={<Link href="/finance/payouts" prefetch={false} className={BUTTON_SECONDARY}>All payouts</Link>}>
        {s.recentPayouts.length === 0 ? (
          <p className="text-sm text-muted">Payouts will show here once your payment provider sends the first one.</p>
        ) : (
          <div className="-mx-4 sm:-mx-5">
            <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
              <table data-testid="recent-payouts" className="w-full border-collapse text-left text-[13px]">
                <thead>
                  <tr className="border-b border-line text-xs font-medium text-muted">
                    <th className="px-4 py-1.5 font-medium sm:px-5">Payout date</th>
                    <th className="px-3 py-1.5 font-medium">Status</th>
                    <th className="px-4 py-1.5 text-right font-medium sm:px-5">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {s.recentPayouts.map((p) => (
                    <tr key={p.id} className="h-9 hover:bg-hover">
                      <td className="whitespace-nowrap px-4 py-1 sm:px-5"><Link href={`/finance/payouts/${gidTail(p.id)}`} prefetch={false} className="font-medium text-fg hover:underline">{formatDateShort(p.arrivalDate, timeZone)}</Link></td>
                      <td className="whitespace-nowrap px-3 py-1"><StatusBadge label={payoutStatus(p.status).label} tone={payoutStatus(p.status).tone} /></td>
                      <td className="whitespace-nowrap px-4 py-1 text-right tabular-nums sm:px-5">{formatMoneyV2(p.net)}</td>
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
