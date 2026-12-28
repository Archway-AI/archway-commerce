import { Disclosure } from "@archwayai/ui/ui";
import type { Metadata } from "next";
import Link from "next/link";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { Pill, SectionCard, SettingsFrame, secondaryButton } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import { readPayments } from "./read-payments.ts";
import { PayPalConnect } from "./paypal-connect.tsx";
import { StripeConnect } from "./stripe-connect.tsx";
import { CaptureSettings } from "./capture-settings.tsx";
import { Acceptance, AcceptancePanel } from "./acceptance.tsx";
import { RoutingRules } from "./routing-rules.tsx";
import { pageSize, type AcceptancePage, type RoutingSettings } from "./routing.ts";
import { PaymentMethodsRow } from "./payment-rows.tsx";

export const metadata: Metadata = { title: "Payments" };
export const dynamic = "force-dynamic";

/** Show provider status, manual payment methods and capture settings here. Manage keys in Archway Commerce > Payment provider credentials. */
export default async function PaymentsPage({ searchParams }: { searchParams: Promise<{ offset?: string }> }) {
  const gate = await settingsSession("Payments");
  if (gate.denied) return gate.denied;
  const { offset: rawOffset } = await searchParams;
  const requested = Number(rawOffset);
  const offset = Number.isSafeInteger(requested) && requested > 0 ? requested : 0;
  const showAcceptance = rawOffset !== undefined && requested === offset;
  const [res, routing, acceptance] = await Promise.all([
    readPayments(gate.session),
    engineOrgFetch<RoutingSettings>(gate.session, "/payments/routing-rules"),
    engineOrgFetch<AcceptancePage>(gate.session, `/payments/acceptance?limit=${pageSize}&offset=${offset}`),
  ]);
  if (!res.ok) return <SettingsFrame title="Payments"><LoadError what="Payment settings" /></SettingsFrame>;
  const { provider, methods } = res.data;
  const stripeMethods = methods.filter(m => m.enabled && ["stripe", "apple_pay", "google_pay"].includes(m.id))
    .map(m => m.id === "stripe" ? "Cards" : m.name);
  const manual = methods.find((m) => m.id === "manual");
  const liveOff = provider.mode === "live" && provider.livePaymentsAllowed === false;
  const shownProblems = (provider.problems ?? []).filter(
    (problem) =>
      !(liveOff && problem === "Live payments are off for this deployment.") &&
      problem !== res.data.connect?.banner &&
      problem !== res.data.paypalConnect?.banner,
  );

  return (
    <SettingsFrame title="Payments">
      <SectionCard
        title="Payment providers"
        className="[&>div:last-child]:py-3"
        actions={provider.mode && <span className="rounded bg-surface-strong px-2 py-0.5 text-xs text-muted">{provider.mode === "live" ? "Live" : "Test mode"}</span>}
      >
        <div className="flex flex-wrap items-center gap-2">
          <div className="mr-auto min-w-32 flex-1">
            <p className="text-sm font-medium">{provider.name}</p>
            {provider.name === "Stripe" && stripeMethods.length > 0 && <p className="text-[13px] text-muted">{new Intl.ListFormat("en-GB").format(stripeMethods)}</p>}
          </div>
          {provider.usable == null || provider.connected == null ? <Pill tone="warning">Not known</Pill> : provider.usable ? <Pill tone="success">Connected</Pill> : provider.connected ? <Pill tone="warning">Not accepting payments</Pill> : <Pill tone="warning">Not connected</Pill>}
          <Link href="/settings/archway/payment-provider?connection=1" aria-label={`Manage ${provider.name} connection`} className={secondaryButton}>Manage</Link>
        </div>
        {liveOff && <p className="text-xs text-warning">Live payments are turned off where this store is hosted, so the live key is not used yet.</p>}
        {shownProblems.map((problem) => <p key={problem} className="text-xs text-warning">{problem}</p>)}
        {provider.mode === "test" && <p className="text-xs text-muted">Test mode takes no real money.</p>}
        {gate.session.principal.role === "owner" && <PayPalConnect summary={res.data.paypalConnect} orgId={gate.session.principal.orgId} />}
      </SectionCard>


      {res.data.connect && <StripeConnect summary={res.data.connect} orgId={gate.session.principal.orgId} />}

      <SectionCard><SummaryList>
        <SummaryRow label="Payouts" value="Your payment provider manages your payout currency and payout settings."
          {...(gate.session.principal.role === "owner" ? { href: "/settings/payouts", aside: "View" } : {})} />
      </SummaryList></SectionCard>
      <SectionCard>
        <div>
          <h2 className="text-sm font-medium">Manual payment methods</h2>
          <p className="text-[13px] text-muted">Payments outside your online store. Mark a draft order paid only after receiving payment.</p>
        </div>
      </SectionCard>
      <SectionCard>
        <SummaryList>
          <SummaryRow label="Mark draft orders as paid" href="/drafts" value={manual?.detail ?? "Staff can mark a draft order as paid."} />
        </SummaryList>
      </SectionCard>
      <Disclosure summary="More" open={showAcceptance || !routing.ok || !acceptance.ok}>
        <div className="space-y-4">
          <SectionCard><SummaryList><PaymentMethodsRow methods={methods} /></SummaryList></SectionCard>
          <CaptureSettings capture={res.data.capture} />
          <div className="flex flex-wrap gap-2">
            {acceptance.ok ? <AcceptancePanel paged={showAcceptance}>
              <Acceptance {...acceptance.data} offset={offset} targets={routing.ok ? routing.data.targets : []} />
            </AcceptancePanel> : <LoadError what="Payment acceptance" />}
            <Link href="/settings/archway/payment-provider" className={secondaryButton}>Manage payment provider credentials</Link>
          </div>
          {routing.ok ? <RoutingRules {...routing.data} storeCurrency={gate.session.principal.currency} /> : <LoadError what="Payment routing rules" />}
        </div>
      </Disclosure>
    </SettingsFrame>
  );
}
