import Link from "next/link";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { Pill, SectionCard, SettingsFrame } from "../../../../components/settings-screen.tsx";
import { StatusBadge } from "../../../../components/ui.tsx";
import type { FinancePayoutListResponse, FinanceSummaryResponse } from "../../../../lib/engine-types.ts";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import { financeRead } from "../../../../lib/finance-reads.ts";
import { formatMoneyV2, gidTail, payoutStatus } from "../../../../lib/finance.ts";
import { formatDateShort } from "../../../../lib/format.ts";
import type { PaymentsView } from "../../../../lib/settings-types.ts";

export const metadata = { title: "Payouts" };
export const dynamic = "force-dynamic";

const moneyList = (list: { amount: string; currencyCode: string }[]) => (list.length ? list.map((m) => formatMoneyV2(m)).join(", ") : "None");

export default async function PayoutsPage() {
  const gate = await settingsSession(metadata.title, { ownerOnly: true });
  if (gate.denied) return gate.denied;
  const [rawSummary, rawPayouts, payments] = await Promise.all([
    financeRead<FinanceSummaryResponse>(gate.session, "summary"),
    financeRead<FinancePayoutListResponse>(gate.session, "payouts", { limit: "5" }),
    engineOrgFetch<PaymentsView>(gate.session, "/payments"),
  ]);
  // If one parallel finance read won the cold-cache sync lease while the sibling returned busy/stale, re-read the stale one once.
  const [summary, payouts] =
    rawSummary.kind === "ok" && rawPayouts.kind === "ok" && rawSummary.data.stale !== rawPayouts.data.stale
      ? await Promise.all([
          rawSummary.data.stale ? financeRead<FinanceSummaryResponse>(gate.session, "summary") : Promise.resolve(rawSummary),
          rawPayouts.data.stale ? financeRead<FinancePayoutListResponse>(gate.session, "payouts", { limit: "5" }) : Promise.resolve(rawPayouts),
        ])
      : [rawSummary, rawPayouts];
  if (summary.kind !== "ok" || payouts.kind !== "ok") return <SettingsFrame title={metadata.title}><LoadError what="Payouts" /></SettingsFrame>;
  const connect = payments.ok ? payments.data.connect : undefined;
  const { balance, pendingBalance, nextPayout, configured } = summary.data;
  // The currency the store settles in: the one its balance and payouts are held in, else the store's own.
  const settlement = balance[0]?.currencyCode ?? nextPayout?.net.currencyCode ?? payouts.data.payouts[0]?.net.currencyCode ?? gate.session.principal.currency;
  const recent = payouts.data.payouts;
  return (
    <SettingsFrame title={metadata.title}>
      <SectionCard title="Next payout">
        <SummaryList>
          <SummaryRow label="Payouts" value={!configured ? "Connect a payment provider (Stripe, PayPal, or Braintree) in Payments to receive payouts." : !payments.ok ? "Payout status could not be loaded." : connect ? (connect.payoutsEnabled ? "Your payment provider can pay out to your bank account." : "Payouts are not enabled for this payment account yet.") : "Payout readiness is not reported for this payment setup."}
            aside={configured ? <Pill tone={connect?.payoutsEnabled ? "success" : "warning"}>{connect?.payoutsEnabled ? "Payouts enabled" : connect ? "Payouts not enabled" : "Unknown"}</Pill> : null} href="/settings/payments" />
          <SummaryRow label="Next payout" value={nextPayout ? `${formatMoneyV2(nextPayout.net)}, arriving ${formatDateShort(nextPayout.arrivalDate)}` : "No payout is scheduled"} />
          <SummaryRow label="Settlement currency" value={settlement} />
          <SummaryRow label="Available balance" value={moneyList(balance)} />
          <SummaryRow label="Pending balance" value={moneyList(pendingBalance)} />
        </SummaryList>
      </SectionCard>
      <SectionCard title="Recent payouts" actions={<Link href="/finance/payouts" className="text-xs font-medium text-fg underline underline-offset-4">All payouts</Link>}>
        {recent.length ? (
          <div className="min-w-0 max-w-full overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead><tr className="text-xs text-muted"><th scope="col" className="py-1.5 font-medium">Arrival</th><th scope="col" className="py-1.5 font-medium">Status</th><th scope="col" className="py-1.5 text-right font-medium">Amount</th></tr></thead>
            <tbody className="divide-y divide-line">
              {recent.map((p) => {
                const status = payoutStatus(p.status);
                return (
                  <tr key={p.id}>
                    <td className="py-2"><Link href={`/finance/payouts/${gidTail(p.id)}`} className="underline underline-offset-4">{formatDateShort(p.arrivalDate)}</Link></td>
                    <td className="py-2"><StatusBadge label={status.label} tone={status.tone} /></td>
                    <td className="py-2 text-right tabular-nums">{formatMoneyV2(p.net)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
        ) : <p className="text-sm text-muted">No payouts yet. They appear here once your payment provider sends the first one.</p>}
      </SectionCard>
    </SettingsFrame>
  );
}
