import type { Metadata } from "next";
import { Globe } from "lucide-react";
import { Page } from "../../../components/page.tsx";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { ShippingListResponse } from "../../../lib/engine-types.ts";
import type { ExchangeRatesResponse, MarketsListResponse } from "../../../lib/markets.ts";
import { requireServerSession } from "../../../lib/principal.ts";
import type { ShopDetailsResponse } from "../../../lib/settings-types.ts";
import { CurrencyFormatsForm } from "./currency-formats-form.tsx";
import { MarketsManager } from "./markets-manager.tsx";

export const metadata: Metadata = { title: "Markets" };
export const dynamic = "force-dynamic";

export default async function MarketsPage() {
  const session = await requireServerSession();
  const isPerson = session.principal.role === "owner" || session.principal.role === "staff";

  const [marketsRes, zonesRes, ratesRes, shopRes] = await Promise.all([
    engineOrgFetch<MarketsListResponse>(session, "/markets?first=50"),
    engineOrgFetch<ShippingListResponse>(session, "/shipping/zones"),
    engineOrgFetch<ExchangeRatesResponse>(session, "/exchange-rates?limit=100"),
    isPerson ? engineOrgFetch<ShopDetailsResponse>(session, "/shop") : Promise.resolve(null),
  ]);

  const markets = marketsRes.ok ? marketsRes.data.markets : [];
  const zones = zonesRes.ok ? zonesRes.data.zones : [];
  const exchangeRates = ratesRes.ok ? ratesRes.data.exchangeRates : [];
  const shopCurrency = (shopRes?.ok ? shopRes.data.currencyCode : null) ?? session.principal.currency ?? "USD";

  return (
    <Page
      title="Markets"
      icon={Globe}
      secondary={[
        { label: "Shipping & delivery", action: "shipping.view", href: "/settings/shipping" },
        { label: "Languages", action: "languages.view", href: "/settings/languages" },
      ]}
    >
      {!marketsRes.ok && (
        <div role="alert" className="banner banner-err mb-4">
          Could not load markets. {marketsRes.error}
        </div>
      )}

      <MarketsManager
        initialMarkets={markets}
        zones={zones}
        exchangeRates={exchangeRates}
        shopCurrency={shopCurrency}
        canEdit={isPerson}
      />

      {shopRes?.ok ? (
        <div className="pt-2">
          <CurrencyFormatsForm shop={shopRes.data} />
        </div>
      ) : null}
    </Page>
  );
}
