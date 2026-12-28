import { marketTaxLabel } from "../../../../lib/markets.ts";
import { TaxServiceRow } from "../settings-actions.tsx";
import { SectionCard } from "../../../../components/settings-screen.tsx";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import type { Metadata } from "next";
import { Page } from "../../../../components/page.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type {
  TaxModeResponse, TaxStripeStatusResponse,
  TaxOriginResponse,
  TaxOverridesResponse,
  TaxRegistrationsListResponse,
  UsNexusResponse,
} from "../../../../lib/engine-types.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { TaxesAndDutiesClient, TaxProviderBanner } from "./taxes-client.tsx";

type TaxMarket = { name: string; enabled: boolean; priceInclusions?: { taxPricingStrategy?: string } };

/** Where the tax service stands, in words: its state for the row, and what is missing when Stripe says so. */
function serviceState(mode: TaxMode | null, stripe: TaxStripeStatusResponse | null): { status: string; detail?: string } {
  if (mode === null) return { status: "Not known" };
  if (mode === "none") return { status: "Off" };
  if (!stripe) return { status: "Not known" };
  if (!stripe.configured) return { status: "Not set up" };
  const missing = stripe.settings.missingFields;
  if (stripe.settings.status === "active") return { status: "Active" };
  return { status: "Needs details", ...(missing.length ? { detail: `Missing: ${missing.join(", ")}` } : {}) };
}
type TaxMode = TaxModeResponse["taxMode"];

export const metadata: Metadata = { title: "Taxes" };
export const dynamic = "force-dynamic";

export default async function TaxesAndDutiesPage() {
  const session = await requireServerSession();

  if (session.principal.role === "agent") {
    return (
      <Page title="Taxes">
        <div role="alert" className="banner banner-warn">
          Agent credentials cannot access tax settings. Sign in with an owner or staff key.
        </div>
      </Page>
    );
  }

  const taxRes = await engineOrgFetch<TaxModeResponse>(session, "/tax");
  const active = taxRes.ok ? taxRes.data.activeTaxProvider : null;
  if (active === "avalara" || active === "anrok") {
    return (
      <Page title="Taxes">
        <TaxProviderBanner provider={active} />
      </Page>
    );
  }

  const [regsRes, originRes, nexusRes, overridesRes, collectionsRes, stripeRes, marketsRes] = await Promise.all([
    engineOrgFetch<TaxRegistrationsListResponse>(session, "/tax/registrations?status=all"),
    engineOrgFetch<TaxOriginResponse>(session, "/tax/origin"),
    engineOrgFetch<UsNexusResponse>(session, "/tax/nexus"),
    engineOrgFetch<TaxOverridesResponse>(session, "/tax/overrides"),
    engineOrgFetch<{ collections: { id: string; title: string }[] }>(session, "/collections?first=100"),
    engineOrgFetch<TaxStripeStatusResponse>(session, "/tax/stripe-status"),
    engineOrgFetch<{ markets: TaxMarket[]; pageInfo?: { hasNextPage?: boolean; nextCursor?: string | null } }>(session, "/markets"),
  ]);

  const taxMode = taxRes.ok ? taxRes.data.taxMode : null;
  const state = serviceState(taxMode, stripeRes.ok ? stripeRes.data : null);
  const markets = marketsRes.ok ? marketsRes.data.markets : [];
  const incomplete = marketsRes.ok && (marketsRes.data.pageInfo?.hasNextPage || marketsRes.data.pageInfo?.nextCursor);
  const taxLabel = incomplete ? "—" : marketTaxLabel(markets);
  const configured =
    (regsRes.ok && regsRes.data.configured) ||
    (originRes.ok && originRes.data.configured);
  const registrations = regsRes.ok ? regsRes.data.registrations : [];
  const origin = originRes.ok && originRes.data.configured ? originRes.data.origin : null;
  const originStatus = originRes.ok && originRes.data.configured ? originRes.data.status : null;
  const originMissingFields = originRes.ok && originRes.data.configured ? originRes.data.missingFields : [];
  const nexus = nexusRes.ok ? nexusRes.data : null;
  const overrides = overridesRes.ok ? overridesRes.data.overrides : [];
  const collections = collectionsRes.ok ? collectionsRes.data.collections : [];

  const loadError =
    !regsRes.ok || !originRes.ok || !nexusRes.ok || !overridesRes.ok || !marketsRes.ok || !collectionsRes.ok
      ? "Some tax details could not be loaded right now. Try refreshing the page."
      : null;

  return (
    <TaxesAndDutiesClient
      service={<SectionCard><TaxServiceRow mode={taxMode} status={state.status} detail={state.detail} /></SectionCard>}
      taxLabel={taxLabel}
      marketPrices={markets.length > 0 && <SectionCard title="Tax on prices" description="Set for each market">
        <SummaryList>{markets.map(m => <SummaryRow key={m.name} label={m.name} href="/markets"
          value={marketTaxLabel([m])} />)}</SummaryList>
      </SectionCard>}
      initialTaxMode={taxMode}
      configured={configured}
      initialRegistrations={registrations}
      initialOrigin={origin}
      initialOriginStatus={originStatus}
      initialOriginMissingFields={originMissingFields}
      initialNexus={nexus}
      initialOverrides={overrides}
      collections={collections}
      loadError={loadError}
    />
  );
}
