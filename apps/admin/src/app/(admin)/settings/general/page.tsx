import type { Metadata } from "next";
import { SettingsGateNotice } from "../../../../components/settings-gate.tsx";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { SectionCard, SettingsFrame } from "../../../../components/settings-screen.tsx";
import { StoreAvatar } from "../../../../components/store-avatar.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import { countryOptions, timeZoneOptions } from "../../../../lib/general-form.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import type { CheckoutSettingsResponse, ShopDetailsResponse } from "../../../../lib/settings-types.ts";
import { GeneralForm } from "./general-form.tsx";

export const metadata: Metadata = { title: "General settings" };
export const dynamic = "force-dynamic";

export default async function GeneralSettingsPage() {
  const session = await requireServerSession();
  if (session.principal.role === "agent") return <SettingsGateNotice title="General" />;
  const [res, checkout] = await Promise.all([
    engineOrgFetch<ShopDetailsResponse>(session, "/shop"),
    engineOrgFetch<CheckoutSettingsResponse>(session, "/checkout-settings"),
  ]);
  const storeName = res.ok ? res.data.name : session.principal.orgName;
  return (
    <SettingsFrame title="General" context={
      <div className="ml-2 flex min-w-0 items-center gap-2">
        <StoreAvatar name={storeName} />
        <span className="truncate text-sm font-semibold text-fg">{storeName}</span>
      </div>
    }>
      {res.ok ? (
        <GeneralForm shop={res.data} checkout={checkout.ok ? checkout.data : null} zones={timeZoneOptions(res.data.ianaTimezone)} countries={countryOptions(res.data.address?.countryCode ?? "")} />
      ) : (
        <div role="alert" className="banner banner-err">We could not load your store details. {res.error}</div>
      )}
      <SectionCard title="Store assets">
        <SummaryList>
          <SummaryRow label="Metafields" value="Available in themes and configurable for Storefront API" href="/settings/custom-data/metafields/shop" />
          <SummaryRow label="Brand" value="Integrate brand assets across sales channels, themes and apps" href="/settings/general/branding" />
        </SummaryList>
      </SectionCard>
    </SettingsFrame>
  );
}
