import Link from "next/link";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { SectionCard, SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import { formatDateShort } from "../../../../lib/format.ts";
import { billingModeText, countText, markupText, moneyMapText, type BillingView } from "../../../../lib/settings-billing.ts";

export const metadata = { title: "Partner billing" };
export const dynamic = "force-dynamic";

export default async function PartnerBillingPage() {
  const gate = await settingsSession(metadata.title, { ownerOnly: true });
  if (gate.denied) return gate.denied;
  const isPlatformMode = Boolean(process.env.CONSOLE_OIDC_ENABLED === "true" || process.env.ARCHWAY_PLATFORM_MODE === "1");
  if (!isPlatformMode) {
    return (
      <SettingsFrame title={metadata.title}>
        <SectionCard
          title="Standalone self-hosted store"
          description="Partner billing applies only to stores managed through a hosted platform or Console."
        >
          <p className="text-sm text-muted">
            This store runs in standalone self-hosted mode (Apache-2.0) with no platform partner charges. Payment processing fees and shipping label totals are on{" "}
            <Link href="/settings/billing" className="underline underline-offset-4">Billing</Link> and in{" "}
            <Link href="/finance" className="underline underline-offset-4">Finance</Link>.
          </p>
        </SectionCard>
      </SettingsFrame>
    );
  }
  const res = await engineOrgFetch<BillingView>(gate.session, "/billing");
  if (!res.ok) return <SettingsFrame title={metadata.title}><LoadError what="Partner billing" /></SettingsFrame>;
  const { shipping, platformApps } = res.data;
  const account = shipping.account;
  return (
    <SettingsFrame title={metadata.title}>
      <SectionCard title="Partner expenses" description="Charges from partners that run on this store: Archway Shipping labels and platform apps.">
        <SummaryList>
          {account ? (
            <>
              <SummaryRow label="Archway Shipping" value={`${billingModeText(account.billingMode)}. ${account.status === "active" ? "Active" : account.status}, ${account.mode} mode.`} href="/settings/shipping" />
              <SummaryRow label="Markup on carrier cost" value={markupText(account.markupBps)} />
              <SummaryRow label="Wallet" value={account.walletFunded ? `Funded${account.walletMethodPriority ? ` (${account.walletMethodPriority} method)` : ""}` : "Not funded yet"} />
            </>
          ) : <SummaryRow label="Archway Shipping" value="Not connected" href="/settings/shipping" />}
          <SummaryRow label="Labels purchased" value={`${countText(shipping.labels.labelCount, "label")}, ${shipping.labels.voidedCount} voided`} />
          <SummaryRow label="Carrier cost" value={moneyMapText(shipping.labels.carrierCostMinor)} />
          <SummaryRow label="Platform fee" value={moneyMapText(shipping.labels.platformFeeMinor)} />
          <SummaryRow label="Billed to this store" value={moneyMapText(shipping.labels.billedMinor)} />
        </SummaryList>
      </SectionCard>
      <SectionCard title="Platform apps" description="Apps installed from the platform's catalogue.">
        {platformApps.length ? (
          <SummaryList>
            {platformApps.map((a) => <SummaryRow key={a.id} label={a.title} value={`Installed ${formatDateShort(a.installedAt)}`} href="/settings/apps" />)}
          </SummaryList>
        ) : <p className="text-sm text-muted">No platform apps are installed. <Link href="/settings/apps" className="underline underline-offset-4">Browse apps</Link></p>}
        <p className="mt-3 text-xs text-muted">Payment processing fees are on <Link href="/settings/billing" className="underline underline-offset-4">Billing</Link> and in <Link href="/finance" className="underline underline-offset-4">Finance</Link>.</p>
      </SectionCard>
    </SettingsFrame>
  );
}
