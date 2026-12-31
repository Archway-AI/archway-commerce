import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { EmptyState, StatusBadge } from "../../../components/ui.tsx";
import { LoadError, settingsSession } from "../../../components/settings-gate.tsx";
import { SummaryList, SummaryRow } from "../../../components/settings-patterns.tsx";
import { SectionCard, SettingsFrame, secondaryButton } from "../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { FilterSettingsResponse, TaxModeResponse, TaxStripeStatusResponse } from "../../../lib/engine-types.ts";
import { isSettingsSection } from "../../../lib/settings-sections.ts";
import type { SessionData } from "../../../lib/session.ts";
import MarketsPage from "../markets/page.tsx";
import GeneralSettingsPage from "./general/page.tsx";
import { ShippingAndDelivery } from "./shipping/shipping-page.tsx";
import { SettingsBookmark } from "./settings-bookmark.tsx";
import { AddDefaultFilters, FilterEditsProvider, FilterList, TaxServiceRow } from "./settings-actions.tsx";

export const metadata: Metadata = { title: "Settings" };
export const dynamic = "force-dynamic";

type TaxMarket = { name: string; enabled: boolean; priceInclusions?: { taxPricingStrategy?: string } };

/** Where the tax service stands, in words: its state for the row, and what is missing when Stripe says so. */
function serviceState(mode: TaxMode | null, stripe: TaxStripeStatusResponse | null): { status: string; detail?: string } {
  if (mode === null) return { status: "Unavailable" };
  if (mode === "none") return { status: "Off" };
  if (!stripe) return { status: "Status unavailable" };
  if (!stripe.configured) return { status: "Not set up" };
  const missing = stripe.settings.missingFields;
  if (stripe.settings.status === "active") return { status: "Active" };
  return { status: "Needs details", ...(missing.length ? { detail: `Missing: ${missing.join(", ")}` } : {}) };
}
type TaxMode = TaxModeResponse["taxMode"];

const REGISTRATION_STATUS: Record<string, { label: string; tone: "success" | "warning" | "neutral" }> = {
  active: { label: "Taxes", tone: "success" },
  scheduled: { label: "Scheduled", tone: "warning" },
  expired: { label: "Expired", tone: "neutral" },
};

async function Taxes({ session }: { session: SessionData }) {
  const [taxRes, stripeRes, marketsRes] = await Promise.all([
    engineOrgFetch<TaxModeResponse>(session, "/tax"),
    engineOrgFetch<TaxStripeStatusResponse>(session, "/tax/stripe-status"),
    engineOrgFetch<{ markets: TaxMarket[] }>(session, "/markets?first=50"),
  ]);
  const mode = taxRes.ok ? taxRes.data.taxMode : null;
  const stripe = stripeRes.ok ? stripeRes.data : null;
  const state = serviceState(mode, stripe);
  const regions = stripe?.configured ? stripe.registrations : [];
  const countries = new Intl.DisplayNames(["en"], { type: "region" });
  const markets = marketsRes.ok ? marketsRes.data.markets : [];
  return (
    <SettingsFrame title="Taxes and duties">
      <SectionCard id="tax" title="Tax service">
        {mode === null ? <LoadError what="The tax service" /> : <TaxServiceRow mode={mode} status={state.status} detail={state.detail} />}
      </SectionCard>

      <SectionCard
        id="tax-regions"
        title="Tax regions"
        description="Where you collect and remit tax from customers."
        actions={<Link href="/settings/taxes" className={secondaryButton}>Manage tax registrations and origin</Link>}
      >
        {regions.length === 0 ? (
          <EmptyState title="No tax regions"
            description={stripe?.configured ? "Regions appear here once you register to collect tax in them with Stripe Tax." : "Set up Stripe Tax to see the regions where you collect tax."} />
        ) : (
          <div className="overflow-hidden rounded-[var(--radius-md)] border border-line">
            <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
              <table className="w-full border-collapse text-left text-sm">
                <thead><tr className="bg-hover text-xs text-muted"><th scope="col" className="px-3 py-2 font-medium">Region</th><th scope="col" className="px-3 py-2 text-right font-medium">Collecting</th></tr></thead>
                <tbody className="divide-y divide-line">
                  {regions.map((r) => {
                    const status = REGISTRATION_STATUS[r.status] ?? { label: r.status, tone: "neutral" as const };
                    return (
                      <tr key={r.id}>
                        <td className="px-3 py-2 text-fg">{[r.state, countries.of(r.country) ?? r.country].filter(Boolean).join(", ")}</td>
                        <td className="whitespace-nowrap px-3 py-2 text-right"><StatusBadge label={status.label} tone={status.tone} /></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
        {stripe?.configured && stripe.registrationsTruncated ? <p className="text-xs text-muted">Showing the first {regions.length} regions.</p> : null}
      </SectionCard>

      {markets.length > 0 && (
        <SectionCard
          title="Additional configuration"
          description="Tax-inclusive pricing is configured per market."
          actions={<Link href="/markets" className={secondaryButton}>Manage markets</Link>}
        >
          <SummaryList>
            {markets.map((m) => (
              <SummaryRow key={m.name} label={m.name}
                value={m.priceInclusions?.taxPricingStrategy === "INCLUDES_TAXES_IN_PRICE" ? "Prices include tax" : "Tax is added at checkout"}
                href="/markets" />
            ))}
          </SummaryList>
        </SectionCard>
      )}
    </SettingsFrame>
  );
}

async function StorefrontFilters({ session }: { session: SessionData }) {
  const res = await engineOrgFetch<FilterSettingsResponse>(session, "/filters/settings");
  if (!res.ok) return <SettingsFrame title="Storefront filters"><LoadError what="The storefront filters" /></SettingsFrame>;
  const filters = res.data.filters.map(({ key, label, enabled }) => ({ key, label, enabled }));
  return (
    <FilterEditsProvider digest={res.data.digest}>
      <SettingsFrame title="Storefront filters" actions={filters.length > 0 ? <AddDefaultFilters /> : undefined}>
        {filters.length > 0 ? <FilterList filters={filters} /> : (
          <SectionCard id="filters" title="Collection and search filters" description="Choose which filters shoppers see on collection and search pages, and in what order.">
            <EmptyState title="No filters yet" description="Add the default filters (availability, price, type, vendor, tag) to let shoppers narrow collection and search pages."
              action={<AddDefaultFilters primary />} />
          </SectionCard>
        )}
      </SettingsFrame>
    </FilterEditsProvider>
  );
}

export default async function SettingsPage({ searchParams }: { searchParams: Promise<{ section?: string | string[] }> }) {
  const { section } = await searchParams;
  if (!section) return <><SettingsBookmark /><GeneralSettingsPage /></>;
  // proxy.ts answers 404 for an unknown section before streaming starts; this covers a render that does not pass through it.
  if (!isSettingsSection(section)) notFound();
  const gate = await settingsSession("Settings");
  if (gate.denied) return gate.denied;
  switch (section) {
    case "shipping": return <ShippingAndDelivery session={gate.session} />;
    case "taxes": return <Taxes session={gate.session} />;
    case "filters": return <StorefrontFilters session={gate.session} />;
    case "markets": return <MarketsPage />;
  }
}
