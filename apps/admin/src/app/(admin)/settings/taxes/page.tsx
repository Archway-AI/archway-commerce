import type { Metadata } from "next";
import { Page } from "../../../../components/page.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type {
  TaxModeResponse,
  TaxOriginResponse,
  TaxOverridesResponse,
  TaxRegistrationsListResponse,
  UsNexusResponse,
} from "../../../../lib/engine-types.ts";
import type { PaymentsView } from "../../../../lib/settings-types.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { TaxesAndDutiesClient, TaxProviderBanner, type TaxMarketSummary } from "./taxes-client.tsx";

export const metadata: Metadata = { title: "Taxes and duties" };
export const dynamic = "force-dynamic";

export default async function TaxesAndDutiesPage() {
  const session = await requireServerSession();

  if (session.principal.role === "agent") {
    return (
      <Page title="Taxes and duties">
        <div role="alert" className="banner banner-warn">
          Agent credentials cannot access tax settings. Sign in with an owner or staff key.
        </div>
      </Page>
    );
  }

  const [taxRes, paymentsRes] = await Promise.all([
    engineOrgFetch<TaxModeResponse>(session, "/tax"),
    engineOrgFetch<PaymentsView>(session, "/payments"),
  ]);
  const experimentalAdaptersEnabled = paymentsRes.ok && paymentsRes.data.experimentalAdaptersEnabled === true;
  const active = taxRes.ok ? taxRes.data.activeTaxProvider : null;
  if (active === "avalara" || active === "anrok") {
    return (
      <Page title="Taxes and duties">
        <TaxProviderBanner provider={active} experimentalAdaptersEnabled={experimentalAdaptersEnabled} />
      </Page>
    );
  }

  const [regsRes, originRes, nexusRes, overridesRes, collectionsRes, marketsRes] = await Promise.all([
    engineOrgFetch<TaxRegistrationsListResponse>(session, "/tax/registrations?status=all"),
    engineOrgFetch<TaxOriginResponse>(session, "/tax/origin"),
    engineOrgFetch<UsNexusResponse>(session, "/tax/nexus"),
    engineOrgFetch<TaxOverridesResponse>(session, "/tax/overrides"),
    engineOrgFetch<{ collections: { id: string; title: string }[] }>(session, "/collections?first=100"),
    engineOrgFetch<{ markets: TaxMarketSummary[] }>(session, "/markets?first=50"),
  ]);

  const taxMode = taxRes.ok ? taxRes.data.taxMode : "none";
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
  const markets = marketsRes.ok && Array.isArray(marketsRes.data.markets) ? marketsRes.data.markets : [];

  const loadError =
    !taxRes.ok || !regsRes.ok || !originRes.ok
      ? "Some tax details could not be loaded right now. Try refreshing the page."
      : null;

  const paymentProviders = paymentsRes.ok
    ? {
        primaryProvider: paymentsRes.data.provider?.connected
          ? (paymentsRes.data.provider.id ?? paymentsRes.data.provider.name)
          : null,
        enabledProviders: [
          ...(paymentsRes.data.paypalConnect && paymentsRes.data.paypalConnect.authMode !== null && !paymentsRes.data.paypalConnect.disconnected ? ["paypal"] : []),
          ...(paymentsRes.data.methods ?? [])
            .filter((m) => m.enabled && (m.id === "stripe" || m.id === "paypal" || m.id === "braintree"))
            .map((m) => m.id),
        ],
      }
    : undefined;

  return (
    <TaxesAndDutiesClient
      initialTaxMode={taxMode}
      configured={configured}
      initialRegistrations={registrations}
      initialOrigin={origin}
      initialOriginStatus={originStatus}
      initialOriginMissingFields={originMissingFields}
      initialNexus={nexus}
      initialOverrides={overrides}
      collections={collections}
      markets={markets}
      experimentalAdaptersEnabled={experimentalAdaptersEnabled}
      paymentProviders={paymentProviders}
      loadError={loadError}
    />
  );
}
