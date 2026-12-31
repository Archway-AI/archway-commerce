import { MetricStrip } from "@archwayai/ui/ui";
import { SettingsTabs } from "../../../../components/settings-tabs.tsx";
import Link from "next/link";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { SectionCard, SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import { moneyMapText, type BillingView } from "../../../../lib/settings-billing.ts";

export const metadata = { title: "Plan" };
export const dynamic = "force-dynamic";

export default async function PlanPage() {
  const gate = await settingsSession(metadata.title, { ownerOnly: true });
  if (gate.denied) return gate.denied;
  const res = await engineOrgFetch<BillingView>(gate.session, "/billing");
  if (!res.ok || !res.data.usage) return <SettingsFrame title="Plan and billing">
      <SettingsTabs group="billing" active="/settings/plan" /><LoadError what="Your plan" /></SettingsFrame>;
  const { last30Days: recent, allTime } = res.data.usage;
  const since = new Date(res.data.usage.window.from).toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "short" });
  return (
    <SettingsFrame title="Plan and billing">
      <SettingsTabs group="billing" active="/settings/plan" />
      <SectionCard title="Plan details">
        <dl className="grid grid-cols-[auto_1fr] gap-3 text-[13px]">
          <dt className="text-muted">Billing basis</dt>
          <dd className="text-right">Stripe fees and shipping labels</dd>
          <dt className="text-muted"><Link className="hover:underline" href="/settings/apps">Installed apps</Link></dt>
          <dd className="text-right tabular-nums">{recent.apps.installed}</dd>
        </dl>
      </SectionCard>
      <MetricStrip label="Last 30 days" items={[
        { label: "Orders, last 30 days", value: recent.orders.count.toLocaleString("en-US"), caption: allTime.orders.count.toLocaleString("en-US") + " in all" },
        { label: "Sales, last 30 days", value: moneyMapText(recent.orders.gmvMinorByCurrency), caption: moneyMapText(allTime.orders.gmvMinorByCurrency) + " in all" },
        { label: "Events sent, last 30 days", value: recent.outbox.events.toLocaleString("en-US") },
      ]} />
      <SectionCard title="Charges"
        actions={<Link href="/finance" className="text-[13px] font-medium underline">See each fee in Finance</Link>}>
        <div className="settings-rows min-w-0 max-w-full overflow-x-auto">
          <table className="w-full text-left text-sm [&_td]:px-4 [&_td]:py-3 [&_th]:px-4 [&_th]:py-2 [&_th]:font-normal">
            <thead className="text-xs text-muted"><tr><th>Charge</th><th className="text-right">Amount</th></tr></thead>
            <tbody className="divide-y divide-line border-t border-line [&_td:last-child]:text-right [&_td:last-child]:tabular-nums">
              <tr><th scope="rowgroup" colSpan={2} className="text-[13px] text-muted">Last 30 days, from {since}</th></tr>
              {res.data.processingFees.byCurrency.map(fee => <tr key={fee.currency}>
                <td>Stripe processing fees{res.data.processingFees.byCurrency.length > 1 && ` · ${fee.currency}`}</td>
                <td>{moneyMapText({ [fee.currency]: fee.recentFeeMinor })}</td>
              </tr>)}
              {!res.data.processingFees.byCurrency.length && <tr><td>Stripe processing fees</td><td>—</td></tr>}
            </tbody>
            <tbody className="divide-y divide-line border-t border-line [&_td:last-child]:text-right [&_td:last-child]:tabular-nums">
              <tr><td><Link href="/settings/partner-billing" className="hover:underline">Shipping labels, all time</Link></td><td>{moneyMapText(res.data.shipping.labels.billedMinor)}</td></tr>
              <tr><td>Platform fee</td><td>—</td></tr>
            </tbody>
          </table>
        </div>
      </SectionCard>
    </SettingsFrame>
  );
}
