"use client";

import { SummaryList } from "../../../../../components/settings-patterns.tsx";
import { NoticeBanner, Pill, Row, SectionCard, secondaryButton } from "../../../../../components/settings-screen.tsx";
import { useSettingsWrite } from "../../../../../components/use-settings-write.ts";

const payments = ["stripe", "braintree", "adyen", "nmi", "authorizenet", "paypal"] as const;
const taxes = ["avalara", "anrok"] as const;
const fraud = ["signifyd", "nofraud"] as const;
const names = {
  zonos: "Zonos DDP", signifyd: "Signifyd v3", nofraud: "NoFraud",
  paypal: "Direct PayPal", stripe: "Stripe", braintree: "Braintree", adyen: "Adyen", nmi: "NMI", authorizenet: "Authorize.Net",
  avalara: "Avalara", anrok: "Anrok", stripe_tax: "Stripe Tax", none: "None", built_in_rates: "Built-in rates", taxjar: "TaxJar",
};

type Payment = typeof payments[number];
type Fraud = typeof fraud[number];
type Provider = Payment | Fraud | "zonos";
type Tax = typeof taxes[number];
type Readiness = { configured: boolean; usable: boolean; mode: "test" | "live" | null; problems: string[] };
export type PaymentProviderStatus = {
  routing: { primary: Payment; wallet: "braintree" | "none" };
  livePaymentsAllowed: boolean;
  landedCostProvider: "zonos" | "none";
  fraudProvider: Fraud | "none";
  providers: Record<Provider, Readiness>;
  webhooks: Record<Payment | Fraud, string | null>;
  tax: Readiness & { provider: Exclude<keyof typeof names, Provider> };
  taxProviders: Record<Tax, Readiness>;
};

function ProviderRow({ provider, readiness, webhook, compact = false }: { compact?: boolean; provider: Provider | Tax; readiness: Readiness; webhook?: string | null | undefined }) {
  const write = useSettingsWrite();
  const { configured, usable, mode, problems } = readiness;
  const name = names[provider];
  async function check() {
    const result = await write.run<{ summary: string; latencyMs: number }>("/settings-pages/payment-provider/test-connection", { body: { provider } });
    if (result.kind === "ok") {
      write.setNotice({ kind: "ok", message: `${result.data.summary} (${result.data.latencyMs} ms)` });
    }
  }

  if (compact) return <div className="space-y-3">
    <div className="flex items-center justify-between">
      <Pill tone={usable ? "success" : "warning"}>{!configured ? "Not set up" : usable ? "Connected" : "Blocked"}</Pill>
      <button type="button" className={secondaryButton} disabled={write.busy || !configured || !usable} onClick={check}>
        {write.busy ? "Checking…" : "Test connection"}
      </button>
    </div>
    <NoticeBanner notice={write.notice} />
    {problems.map(problem => <p key={problem} className="text-xs text-warning">{problem}</p>)}
    <div className="space-y-1.5 text-[13px] font-medium">Mode
      <div className="mt-1 rounded-[var(--radius-sm)] border border-line-strong px-3 py-2 text-sm font-normal">{mode === "live" ? "Live" : mode === "test" ? "Test" : "Not known"}</div>
    </div>
    {webhook && <p className="break-all text-xs text-muted">Webhook URL {webhook}</p>}
  </div>;
  return (
    <li className="space-y-2 px-3 py-2.5">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-medium text-fg">{name}</h3>
            {!configured ? <Pill>Not set up</Pill> : !usable ? <Pill tone="warning">Blocked</Pill> : <Pill tone="success">Ready</Pill>}
            {mode && <Pill tone={mode === "live" ? "info" : "neutral"}>{mode === "live" ? "Live" : "Test mode"}</Pill>}
          </div>
          {problems.map(problem => <p key={problem} className="text-xs text-muted">{problem}</p>)}
          {!configured && !problems.length && <p className="text-xs text-muted">Save your {name} credentials below.</p>}
          {webhook && <p className="text-xs text-muted">Webhook URL <code className="select-all break-all text-fg">{webhook}</code></p>}
        </div>
        <button type="button" className={`${secondaryButton} shrink-0 whitespace-nowrap`} aria-label={`Test connection for ${name}`} disabled={write.busy || !configured || !usable} onClick={check}>
          {write.busy ? "Checking…" : "Test connection"}
        </button>
      </div>
      <NoticeBanner notice={write.notice} />
    </li>
  );
}

function StripeStatus({ status }: { status: PaymentProviderStatus }) {
  return <div className="space-y-2">
    <ProviderRow compact provider="stripe" readiness={status.providers.stripe} webhook={status.webhooks.stripe} />
    {!status.livePaymentsAllowed && <p className="text-xs text-warning">Live payments are off for this deployment.</p>}
    <p className="text-xs text-muted">The saved key sets the mode. Test the saved connection up to five times per store every 10 minutes.</p>
  </div>;
}

export function PrimaryPaymentConnection({ status }: { status: PaymentProviderStatus }) {
  const id = status.routing.primary;
  if (id === "stripe") return <StripeStatus status={status} />;
  return (
    <SectionCard title={`${names[id]} connection`} description="Tests use saved credentials. You can run up to five tests per store every 10 minutes.">
      {!status.livePaymentsAllowed && <p className="text-xs text-warning">Live payments are off for this deployment.</p>}
      <SummaryList label="Primary provider">
        <ProviderRow provider={id} readiness={status.providers[id]} webhook={status.webhooks[id]} />
      </SummaryList>
    </SectionCard>
  );
}

export function PaymentProviderPanel({ status }: { status: PaymentProviderStatus }) {
  const { routing, livePaymentsAllowed, providers, webhooks, tax, taxProviders } = status;
  return (
    <>
      <SectionCard title="Active routing">
        <dl>
          <Row label="Primary payment provider">{names[routing.primary]}</Row>
          <Row label="Wallet provider">{routing.wallet === "braintree" ? "Braintree PayPal & Venmo" : "None"}</Row>
          <Row label="Tax engine">
            {names[tax.provider]}
            {tax.problems.map(problem => <p key={problem} className="mt-1 text-xs text-muted">{problem}</p>)}
          </Row>
          <Row label="Landed cost provider">{names[status.landedCostProvider]}</Row>
          <Row label="Fraud provider">{names[status.fraudProvider]}</Row>
          <Row label="Live payments">
            {livePaymentsAllowed ? <Pill tone="success">On</Pill> : <Pill>Off</Pill>}
            <p className="mt-1 text-xs text-muted">The deployment operator controls whether live credentials can be used.</p>
          </Row>
        </dl>
      </SectionCard>
      <SectionCard title="Provider readiness" description="Tests use saved credentials. You can run up to five tests per store every 10 minutes.">
        <SummaryList label="Payment providers">
          {payments.map(id => <ProviderRow key={id} provider={id} readiness={providers[id]} webhook={webhooks[id]} />)}
        </SummaryList>
      </SectionCard>
      <SectionCard title="Taxes and duties">
        <SummaryList label="Tax and duty providers">
          {taxes.map(id => <ProviderRow key={id} provider={id} readiness={taxProviders[id]} />)}
          <ProviderRow provider="zonos" readiness={providers.zonos} />
        </SummaryList>
      </SectionCard>
      <SectionCard title="Fraud protection" description="Tests look up a test case without creating an order.">
        <SummaryList label="Fraud providers">
          {fraud.map(id => <ProviderRow key={id} provider={id} readiness={providers[id]} webhook={webhooks[id]} />)}
        </SummaryList>
      </SectionCard>
    </>
  );
}
