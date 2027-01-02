import type { Metadata } from "next";
import Link from "next/link";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { Pill, SectionCard, SettingsFrame, secondaryButton } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { TaxModeResponse } from "../../../../lib/engine-types.ts";
import type { PaymentsView } from "../../../../lib/settings-types.ts";
import { PayPalConnect } from "./paypal-connect.tsx";
import { StripeConnect } from "./stripe-connect.tsx";
import { CaptureSettings } from "./capture-settings.tsx";
import { Acceptance } from "./acceptance.tsx";
import { ProviderCapabilities } from "./capabilities.tsx";
import type { ReconciliationQueueResponse } from "./reconciliation/reconciliation.ts";
import { RoutingRules } from "./routing-rules.tsx";
import { pageSize, type AcceptancePage, type RoutingSettings } from "./routing.ts";
import { PaymentMethodsRow } from "./payment-rows.tsx";

export const metadata: Metadata = { title: "Payments" };
export const dynamic = "force-dynamic";

/** Show provider status, manual payment methods and capture settings here. Manage keys in Archway Commerce > Payment provider credentials. */
export default async function PaymentsPage({ searchParams }: { searchParams: Promise<{ offset?: string }> }) {
  const gate = await settingsSession("Payments");
  if (gate.denied) return gate.denied;
  const requested = Number((await searchParams).offset);
  const offset = Number.isSafeInteger(requested) && requested > 0 ? requested : 0;
  const [res, routing, acceptance, tax, reconciliation] = await Promise.all([
    engineOrgFetch<PaymentsView>(gate.session, "/payments"),
    engineOrgFetch<RoutingSettings>(gate.session, "/payments/routing-rules"),
    engineOrgFetch<AcceptancePage>(gate.session, `/payments/acceptance?limit=${pageSize}&offset=${offset}`),
    gate.session.principal.role === "agent"
      ? Promise.resolve(null)
      : engineOrgFetch<TaxModeResponse>(gate.session, "/tax"),
    engineOrgFetch<ReconciliationQueueResponse>(gate.session, "/payments/reconciliation"),
  ]);
  if (!res.ok) return <SettingsFrame title="Payments"><LoadError what="Payment settings" /></SettingsFrame>;
  const { provider, methods } = res.data;
  const experimentalAdaptersEnabled = res.data.experimentalAdaptersEnabled === true;
  const manual = methods.find((m) => m.id === "manual");
  const liveOff = provider.mode === "live" && !provider.livePaymentsAllowed;
  const shownProblems = (provider.problems ?? []).filter(
    (problem) =>
      !(liveOff && problem === "Live payments are off for this deployment.") &&
      problem !== res.data.connect?.banner &&
      problem !== res.data.paypalConnect?.banner,
  );
  const taxMode = tax?.ok ? tax.data.taxMode : null;
  const reconCounts = reconciliation.ok ? reconciliation.data.counts : null;

  return (
    <SettingsFrame title="Payments">
      <SectionCard
        title={provider.name}
        actions={<Link href="/settings/archway/payment-provider" aria-label="Manage payment provider credentials" className={secondaryButton}>Manage</Link>}
      >
        <div className="flex flex-wrap items-center gap-2">
          {provider.usable ? <Pill tone="success">Accepting payments</Pill> : provider.connected ? <Pill tone="warning">Not accepting payments</Pill> : <Pill tone="warning">Not set up</Pill>}
          {provider.mode === "live" ? <Pill tone="info">Live</Pill> : provider.mode === "test" ? <Pill>Test mode</Pill> : null}
        </div>
        {liveOff && <p className="text-xs text-warning">Live payments are turned off where this store is hosted, so the live key is not used yet.</p>}
        {shownProblems.map((problem) => <p key={problem} className="text-xs text-warning">{problem}</p>)}
        {provider.mode === "test" && <p className="text-xs text-muted">Test mode takes no real money.</p>}
        {!experimentalAdaptersEnabled && (
          <p data-testid="payments-phase1-note" className="text-xs text-muted">
            Built-in providers include Stripe, PayPal, and Braintree. Enable experimental providers for sandbox testing with ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1.
          </p>
        )}
        <SummaryList>
          <PaymentMethodsRow methods={methods} />
          <SummaryRow label="Payouts" value="The payout currency and your payout settings are in payment provider settings" href="/settings/archway/payment-provider" />
        </SummaryList>
      </SectionCard>

      <SectionCard
        id="payment-reconciliation"
        title="Payment reconciliation"
        description="Review unresolved PayPal, Braintree, and Stripe operations, post-capture mismatches, and ambiguous refunds."
        actions={
          <Link href="/settings/payments/reconciliation" className={secondaryButton}>
            {reconCounts && reconCounts.total > 0 ? `Review queue (${reconCounts.total})` : "Open queue"}
          </Link>
        }
      >
        {reconCounts && reconCounts.total > 0 ? (
          <div role="status" data-testid="reconciliation-open-banner" className="banner banner-warn flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-0.5">
              <p className="text-xs font-semibold text-fg">
                {reconCounts.total} unresolved payment {reconCounts.total === 1 ? "operation requires" : "operations require"} review
              </p>
              <p className="text-xs text-fg tabular-nums">
                {reconCounts.needsManualResolution} needs manual resolution · {reconCounts.reconciling} reconciling · {reconCounts.unknown} unknown
              </p>
            </div>
            <Pill tone="warning">{`${reconCounts.total} open`}</Pill>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted" data-testid="reconciliation-clear-status">
            <Pill tone="success">All clear</Pill>
            <span>No unresolved provider captures, authorizations, or refunds are waiting for manual resolution.</span>
          </div>
        )}
      </SectionCard>

      {gate.session.principal.role === "owner" && (
        <PayPalConnect summary={res.data.paypalConnect} orgId={gate.session.principal.orgId} taxMode={taxMode} />
      )}
      {res.data.connect && <StripeConnect summary={res.data.connect} orgId={gate.session.principal.orgId} />}

      <SectionCard title="Manual payment methods" description="Accept payments outside your online store, like bank deposits or cash on delivery">
        <SummaryList>
          <SummaryRow label="Mark draft orders as paid" value={manual?.detail ?? "Staff can mark a draft order as paid."} />
        </SummaryList>
      </SectionCard>

      <CaptureSettings capture={res.data.capture} />

      <ProviderCapabilities
        payments={res.data}
        routingTargets={routing.ok ? routing.data.targets : []}
        taxMode={taxMode}
      />

      {routing.ok ? <RoutingRules {...routing.data} taxMode={taxMode} shopCountry={res.data.shopCountry ?? null} /> : <LoadError what="Payment routing rules" />}
      {acceptance.ok ? <Acceptance {...acceptance.data} offset={offset} /> : <LoadError what="Acceptance telemetry" />}
    </SettingsFrame>
  );
}
