import { SettingsTabs } from "../../../../components/settings-tabs.tsx";
import Link from "next/link";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { SectionCard, SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import { formatDateShort, formatMoney } from "../../../../lib/format.ts";
import { countText, moneyMapText, type BillingView } from "../../../../lib/settings-billing.ts";

export const metadata = { title: "Billing" };
export const dynamic = "force-dynamic";

export default async function BillingPage() {
  const gate = await settingsSession(metadata.title, { ownerOnly: true });
  if (gate.denied) return gate.denied;
  const res = await engineOrgFetch<BillingView>(gate.session, "/billing");
  if (!res.ok || !res.data.usage) return <SettingsFrame title="Plan and billing">
      <SettingsTabs group="billing" active="/settings/billing" /><LoadError what="Your billing" /></SettingsFrame>;
  const { usage, processingFees, shipping } = res.data;
  const since = formatDateShort(usage.window.from);
  return (
    <SettingsFrame title="Plan and billing">
      <SettingsTabs group="billing" active="/settings/billing" />
      <SectionCard title="Current billing cycle" description={`The last 30 days, from ${since}.`}>
        <SummaryList>
          <SummaryRow label="Orders" value={countText(usage.last30Days.orders.count, "order")} />
          <SummaryRow label="Webhook deliveries" value={usage.last30Days.webhooks.deliveries.toLocaleString("en-US")} />
          <SummaryRow label="Sales" value={moneyMapText(usage.last30Days.orders.gmvMinorByCurrency)} />
          <SummaryRow label="Stripe processing fees" value={processingFees.byCurrency.length ? processingFees.byCurrency.map((f) => formatMoney(f.recentFeeMinor, f.currency)).join(", ") : "None yet"} href="/finance" />
          <SummaryRow label="Shipping labels billed" value={moneyMapText(shipping.labels.billedMinor)} href="/settings/shipping" />
        </SummaryList>
      </SectionCard>
      <SectionCard title="Billing history" description="Totals since the store began.">
        <SummaryList>
          <SummaryRow label="Orders" value={countText(usage.allTime.orders.count, "order")} />
          <SummaryRow label="Sales" value={moneyMapText(usage.allTime.orders.gmvMinorByCurrency)} />
          <SummaryRow label="Stripe processing fees" value={processingFees.byCurrency.length ? processingFees.byCurrency.map((f) => `${formatMoney(f.feeMinor, f.currency)} on ${countText(f.transactions, "payment")}`).join(", ") : "None yet"} />
        </SummaryList>
        <p className="mt-3 text-xs text-muted">Payouts, balances and each fee are in <Link href="/finance" className="underline underline-offset-4">Finance</Link>.</p>
      </SectionCard>
    </SettingsFrame>
  );
}
