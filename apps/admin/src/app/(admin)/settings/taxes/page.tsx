import type { Metadata } from "next";
import { Landmark } from "lucide-react";
import { Page } from "../../../../components/page.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type {
  TaxModeResponse,
  TaxOriginResponse,
  TaxRegistrationsListResponse,
} from "../../../../lib/engine-types.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { TaxesAndDutiesClient, TaxProviderBanner } from "./taxes-client.tsx";

export const metadata: Metadata = { title: "Taxes and duties" };
export const dynamic = "force-dynamic";

export default async function TaxesAndDutiesPage() {
  const session = await requireServerSession();

  if (session.principal.role === "agent") {
    return (
      <Page title="Taxes and duties" icon={Landmark} breadcrumb={[{ label: "Settings", href: "/settings" }]}>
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
      <Page title="Taxes and duties" icon={Landmark} breadcrumb={[{ label: "Settings", href: "/settings" }]}>
        <TaxProviderBanner provider={active} />
      </Page>
    );
  }

  const [regsRes, originRes] = await Promise.all([
    engineOrgFetch<TaxRegistrationsListResponse>(session, "/tax/registrations?status=all"),
    engineOrgFetch<TaxOriginResponse>(session, "/tax/origin"),
  ]);

  const taxMode = taxRes.ok ? taxRes.data.taxMode : "none";
  const configured =
    (regsRes.ok && regsRes.data.configured) ||
    (originRes.ok && originRes.data.configured);
  const registrations = regsRes.ok ? regsRes.data.registrations : [];
  const origin = originRes.ok && originRes.data.configured ? originRes.data.origin : null;
  const originStatus = originRes.ok && originRes.data.configured ? originRes.data.status : null;

  const loadError =
    !taxRes.ok || !regsRes.ok || !originRes.ok
      ? "Some tax details could not be loaded right now. Try refreshing the page."
      : null;

  return (
    <TaxesAndDutiesClient
      initialTaxMode={taxMode}
      configured={configured}
      initialRegistrations={registrations}
      initialOrigin={origin}
      initialOriginStatus={originStatus}
      loadError={loadError}
    />
  );
}
