import type { Metadata } from "next";
import { settingsSession } from "../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { CustomerAccountClientsResponse, CustomerAccountSettingsResponse } from "../../../../lib/settings-types.ts";
import { CustomerAccountsForm } from "./customer-accounts-form.tsx";

export const metadata: Metadata = { title: "Customer accounts" };
export const dynamic = "force-dynamic";

export default async function CustomerAccountsPage() {
  const gate = await settingsSession("Customer accounts");
  if (gate.denied) return gate.denied;
  const [settings, clients] = await Promise.all([
    engineOrgFetch<CustomerAccountSettingsResponse>(gate.session, "/customer-account/settings"),
    engineOrgFetch<CustomerAccountClientsResponse>(gate.session, "/customer-account/clients"),
  ]);
  return (
    <SettingsFrame title="Customer accounts">
      {settings.ok ? (
        <CustomerAccountsForm settings={settings.data} clients={clients.ok ? clients.data.clients : null} />
      ) : (
        <div role="alert" className="banner banner-err">We could not load your customer account settings. {settings.error}</div>
      )}
    </SettingsFrame>
  );
}
