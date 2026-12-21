import type { Metadata } from "next";
import { settingsSession } from "../../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import type { CheckoutThemeResponse } from "../../../../../lib/settings-types.ts";
import type { BlocksResponse } from "./checkout-blocks.ts";
import { ThemeForm } from "./theme-form.tsx";

export const metadata: Metadata = { title: "Customize checkout" };
export const dynamic = "force-dynamic";

export default async function CheckoutThemePage() {
  const gate = await settingsSession("Checkout");
  if (gate.denied) return gate.denied;
  const [theme, blocks] = await Promise.all([
    engineOrgFetch<CheckoutThemeResponse>(gate.session, "/checkout-theme"),
    engineOrgFetch<BlocksResponse>(gate.session, "/checkout-blocks"),
  ]);
  return (
    <SettingsFrame title="Customize checkout" back={{ href: "/settings/checkout", label: "Checkout" }}>
      {theme.ok ? (
        <ThemeForm data={theme.data} shopName={gate.session.principal.orgName} placements={blocks.ok ? blocks.data : null} />
      ) : <div role="alert" className="banner banner-err">We could not load your checkout theme. {theme.error}</div>}
    </SettingsFrame>
  );
}
