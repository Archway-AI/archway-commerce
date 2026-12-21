import type { Metadata } from "next";
import { settingsSession } from "../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { CheckoutSettingsResponse, CustomerAccountSettingsResponse, SettingsPageView } from "../../../../lib/settings-types.ts";
import { CheckoutForm } from "./checkout-form.tsx";

export const metadata: Metadata = { title: "Checkout settings" };
export const dynamic = "force-dynamic";

export default async function CheckoutSettingsPage() {
  const gate = await settingsSession("Checkout");
  if (gate.denied) return gate.denied;
  const [res, tipping, accounts] = await Promise.all([
    engineOrgFetch<CheckoutSettingsResponse>(gate.session, "/checkout-settings"),
    engineOrgFetch<SettingsPageView>(gate.session, "/settings-pages/checkout"),
    engineOrgFetch<CustomerAccountSettingsResponse>(gate.session, "/customer-account/settings"),
  ]);
  return (
    <SettingsFrame title="Checkout">
      {res.ok ? (
        <CheckoutForm settings={res.data} tipping={tipping.ok ? tipping.data.settings : null} accounts={accounts.ok ? accounts.data : null} />
      ) : (
        <div role="alert" className="banner banner-err">We could not load your checkout settings. {res.error}</div>
      )}
    </SettingsFrame>
  );
}
