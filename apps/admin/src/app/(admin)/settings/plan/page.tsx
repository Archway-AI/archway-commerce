import Link from "next/link";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { SectionCard, SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import { countText, moneyMapText, type BillingView } from "../../../../lib/settings-billing.ts";

export const metadata = { title: "Plan" };
export const dynamic = "force-dynamic";

export default async function PlanPage() {
  const gate = await settingsSession(metadata.title, { ownerOnly: true });
  if (gate.denied) return gate.denied;
  const isPlatformMode = Boolean(process.env.CONSOLE_OIDC_ENABLED === "true" || process.env.ARCHWAY_PLATFORM_MODE === "1");
  const res = await engineOrgFetch<BillingView>(gate.session, "/billing");
  if (!res.ok || !res.data.usage) return <SettingsFrame title={metadata.title}><LoadError what="Your plan" /></SettingsFrame>;
  const { last30Days: recent, allTime } = res.data.usage;
  return (
    <SettingsFrame title={metadata.title}>
      <SectionCard
        title="Plan details"
        description={
          isPlatformMode
            ? "Archway Commerce is billed on what this store uses. These figures come from the store’s own records."
            : "Self-hosted (Apache-2.0) — 0% revenue share. These figures come from this store’s own records."
        }
      >
        <SummaryList>
          {isPlatformMode ? (
            <SummaryRow label="Billing basis" value="Usage: orders and sales, events and webhook deliveries, and installed apps" />
          ) : (
            <SummaryRow label="Plan" value="Self-hosted (Apache-2.0) — 0% revenue share" />
          )}
          <SummaryRow label="Orders, last 30 days" value={countText(recent.orders.count, "order")} />
          <SummaryRow label="Sales, last 30 days" value={moneyMapText(recent.orders.gmvMinorByCurrency)} />
          <SummaryRow label="Orders, all time" value={countText(allTime.orders.count, "order")} />
          <SummaryRow label="Sales, all time" value={moneyMapText(allTime.orders.gmvMinorByCurrency)} />
          <SummaryRow label="Events sent, last 30 days" value={`${countText(recent.outbox.events, "event")}, ${countText(recent.webhooks.deliveries, "webhook delivery", "webhook deliveries")}`} />
          <SummaryRow
            label="Installed apps"
            value={isPlatformMode ? `${recent.apps.installed} installed, ${recent.apps.platform} from the platform` : `${recent.apps.installed} installed`}
            href="/settings/apps"
          />
        </SummaryList>
        {isPlatformMode ? (
          <p className="mt-3 text-xs text-muted">
            Bills and processing fees are on <Link href="/settings/billing" className="underline underline-offset-4">Billing</Link>; shipping and partner charges are on{" "}
            <Link href="/settings/partner-billing" className="underline underline-offset-4">Partner billing</Link>.
          </p>
        ) : (
          <p className="mt-3 text-xs text-muted">
            Payment processing fees and shipping label totals are on <Link href="/settings/billing" className="underline underline-offset-4">Billing</Link>.
          </p>
        )}
      </SectionCard>
    </SettingsFrame>
  );
}
