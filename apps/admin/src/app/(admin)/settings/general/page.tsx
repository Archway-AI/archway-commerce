import type { Metadata } from "next";
import { SettingsGateNotice } from "../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../components/settings-screen.tsx";
import Link from "next/link";
import { BUTTON_SECONDARY } from "../../../../components/page.tsx";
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
  return (
    <SettingsFrame title="General" actions={<Link className={BUTTON_SECONDARY} href="/settings/general/branding">Brand</Link>}>
      {res.ok ? (
        <GeneralForm shop={res.data} checkout={checkout.ok ? checkout.data : null} zones={timeZoneOptions(res.data.ianaTimezone)} countries={countryOptions(res.data.address?.countryCode ?? "")} />
      ) : (
        <>
          <div role="alert" className="banner banner-err">We could not load your store details. {res.error}</div>
          <Link className="underline" href="/settings/custom-data/metafields/shop">Metafields</Link>
        </>
      )}
    </SettingsFrame>
  );
}
