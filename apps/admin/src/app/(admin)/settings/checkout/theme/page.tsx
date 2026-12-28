import type { Metadata } from "next";
import { settingsSession } from "../../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import type { ExchangeRatesResponse, MarketsListResponse } from "../../../../../lib/markets.ts";
import type { CheckoutThemeResponse } from "../../../../../lib/settings-types.ts";
import type { BlocksResponse } from "./checkout-blocks.ts";
import { parseInitialPreviewPage } from "./theme-history.ts";
import { ThemeForm } from "./theme-form.tsx";

export const metadata: Metadata = { title: "Customize checkout" };
export const dynamic = "force-dynamic";

export default async function CheckoutThemePage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string }>;
}) {
  const gate = await settingsSession("Checkout");
  if (gate.denied) return gate.denied;
  const [params, theme, blocks, marketsRes, ratesRes] = await Promise.all([
    searchParams,
    engineOrgFetch<CheckoutThemeResponse>(gate.session, "/checkout-theme"),
    engineOrgFetch<BlocksResponse>(gate.session, "/checkout-blocks"),
    engineOrgFetch<MarketsListResponse>(gate.session, "/markets?first=50"),
    engineOrgFetch<ExchangeRatesResponse>(gate.session, "/exchange-rates?limit=100"),
  ]);
  return (
    <SettingsFrame wide title="Customize checkout" back={{ href: "/settings/checkout", label: "Checkout" }}>
      {theme.ok ? (
        <ThemeForm
          data={theme.data}
          shopName={gate.session.principal.orgName}
          placements={blocks.ok ? blocks.data : null}
          initialPage={parseInitialPreviewPage(params.page)}
          markets={marketsRes.ok ? marketsRes.data.markets : []}
          exchangeRates={ratesRes.ok ? ratesRes.data.exchangeRates : []}
          shopCurrency={gate.session.principal.currency}
        />
      ) : (
        <div role="alert" className="banner banner-err">We could not load your checkout theme. {theme.error}</div>
      )}
    </SettingsFrame>
  );
}
