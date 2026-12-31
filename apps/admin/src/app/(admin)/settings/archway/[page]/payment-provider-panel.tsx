"use client";

import { SummaryList } from "../../../../../components/settings-patterns.tsx";
import { NoticeBanner, Pill, Row, SectionCard, secondaryButton } from "../../../../../components/settings-screen.tsx";
import { CopyButton } from "../../../../../components/shown-once.tsx";
import { useSettingsWrite } from "../../../../../components/use-settings-write.ts";
import {
  EXPERIMENTAL_ADAPTERS_NOTE,
  EXPERIMENTAL_PAYMENT_ADAPTERS,
  isExperimentalAdaptersEnabled,
} from "../../../../../lib/platform-settings.ts";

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
  experimentalAdaptersEnabled?: boolean | undefined;
  routing: { primary: Payment; wallet: "braintree" | "none" };
  livePaymentsAllowed: boolean;
  landedCostProvider: "zonos" | "none";
  fraudProvider: Fraud | "none";
  providers: Partial<Record<Provider, Readiness>>;
  webhooks: Partial<Record<Provider | Tax, string | null>>;
  tax: Readiness & { provider: Exclude<keyof typeof names, Provider> };
  taxProviders: Partial<Record<Tax, Readiness>>;
};

function ProviderRow({ provider, readiness, webhook }: { provider: Provider | Tax; readiness: Readiness | undefined; webhook?: string | null | undefined }) {
  const write = useSettingsWrite();
  const { configured, usable, mode, problems } = readiness ?? {
    configured: false, usable: false, mode: null, problems: ["This server did not report provider readiness."],
  };
  const name = names[provider];
  async function check() {
    const result = await write.run<{ summary: string; latencyMs: number }>("/settings-pages/payment-provider/test-connection", { body: { provider } });
    if (result.kind === "ok") {
      write.setNotice({ kind: "ok", message: `${result.data.summary} (${result.data.latencyMs} ms)` });
    }
  }

  return (
    <li className="space-y-2 px-3 py-2.5">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-medium text-fg">{name}</h3>
            {!readiness ? <Pill tone="warning">Unavailable</Pill> : !configured ? <Pill>Not set up</Pill> : !usable ? <Pill tone="warning">Blocked</Pill> : <Pill tone="success">Ready</Pill>}
            {mode && <Pill tone={mode === "live" ? "info" : "neutral"}>{mode === "live" ? "Live" : "Test mode"}</Pill>}
          </div>
          {problems.map(problem => <p key={problem} className="text-xs text-muted">{problem}</p>)}
          {!configured && !problems.length && <p className="text-xs text-muted">Save your {name} credentials below.</p>}
          {webhook && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
              <span>Webhook URL</span>
              <code className="select-all break-all text-fg">{webhook}</code>
              <CopyButton value={webhook} label="Copy URL" />
            </div>
          )}
        </div>
        <button type="button" className={secondaryButton} aria-label={`Test connection for ${name}`} disabled={write.busy || !configured || !usable} onClick={check}>
          {write.busy ? "Checking…" : "Test connection"}
        </button>
      </div>
      <NoticeBanner notice={write.notice} />
    </li>
  );
}

export function PaymentProviderPanel({ status }: { status: PaymentProviderStatus }) {
  const { routing, livePaymentsAllowed, providers, webhooks, tax, taxProviders } = status;
  const experimentalEnabled = isExperimentalAdaptersEnabled(status);
  const visiblePayments = experimentalEnabled
    ? payments
    : payments.filter((id) => !EXPERIMENTAL_PAYMENT_ADAPTERS.has(id) || routing.primary === id);
  const showLandedCost = experimentalEnabled || status.landedCostProvider !== "none";
  const visibleTaxes = taxes.filter(id => experimentalEnabled || tax.provider === id);
  const visibleFraud = fraud.filter(id => experimentalEnabled || status.fraudProvider === id);
  const showFraud = visibleFraud.length > 0;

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
          {showLandedCost && <Row label="Landed cost provider">{names[status.landedCostProvider]}</Row>}
          {showFraud && <Row label="Fraud provider">{names[status.fraudProvider]}</Row>}
          <Row label="Live payments">
            {livePaymentsAllowed ? <Pill tone="success">On</Pill> : <Pill>Off</Pill>}
            <p className="mt-1 text-xs text-muted">The deployment operator controls whether live credentials can be used.</p>
          </Row>
        </dl>
      </SectionCard>
      <SectionCard title="Provider readiness" description="Tests use saved credentials. You can run up to five tests per store every 10 minutes.">
        <SummaryList label="Payment providers">
          {visiblePayments.map(id => <ProviderRow key={id} provider={id} readiness={providers[id]} webhook={webhooks[id]} />)}
        </SummaryList>
        {!experimentalEnabled && (
          <p data-testid="experimental-adapters-note" className="mt-3 text-xs text-muted">
            {EXPERIMENTAL_ADAPTERS_NOTE}
          </p>
        )}
      </SectionCard>
      {(visibleTaxes.length > 0 || showLandedCost) && (
        <SectionCard title="Taxes and duties">
          <SummaryList label="Tax and duty providers">
            {visibleTaxes.map(id => (
              <ProviderRow key={id} provider={id} readiness={taxProviders[id] ?? (tax.provider === id ? tax : undefined)} webhook={webhooks[id]} />
            ))}
            {showLandedCost && <ProviderRow provider="zonos" readiness={providers.zonos} webhook={webhooks.zonos} />}
          </SummaryList>
        </SectionCard>
      )}
      {showFraud && (
        <SectionCard title="Fraud protection" description="Tests look up a test case without creating an order.">
          <SummaryList label="Fraud providers">
            {visibleFraud.map(id => <ProviderRow key={id} provider={id} readiness={providers[id]} webhook={webhooks[id]} />)}
          </SummaryList>
        </SectionCard>
      )}
    </>
  );
}
