import Link from "next/link";
import type { Metadata } from "next";
import { Page } from "../../../components/page.tsx";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { ShippingListResponse } from "../../../lib/engine-types.ts";
import type { ExchangeRatesResponse, MarketsListResponse } from "../../../lib/markets.ts";
import { requireServerSession } from "../../../lib/principal.ts";
import type { ShopDetailsResponse } from "../../../lib/settings-types.ts";
import { CurrencyFormatsForm } from "./currency-formats-form.tsx";
import { MarketCatalogDialog } from "./market-catalog-dialog.tsx";
import { MarketsManager } from "./markets-manager.tsx";

export const metadata: Metadata = { title: "Markets" };
export const dynamic = "force-dynamic";

export default async function MarketsPage({ searchParams }: { searchParams?: Promise<{ market?: string; view?: string }> } = {}) {
  const { market, view } = await searchParams ?? {};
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

  const selected = market && isPerson ? markets.find(m => m.uuid === market) : undefined;
  if (market && !selected) return <Page title="Markets"><p role="alert">This market is unavailable. Check your access or return to the market list.</p></Page>;
  const catalog = selected && view !== "catalog" ? await engineOrgFetch<{ includedCount: number }>(session, `/markets/${encodeURIComponent(selected.uuid)}/catalog`) : null;
  return (
    <Page title={selected?.name ?? "Markets"} breadcrumb={selected ? [{ label: "Markets", href: "/markets" }] : undefined}
      secondary={!selected && shopRes?.ok ? [{ label: "Currency formatting", variant: "outline", action: "shop.view", href: "/markets?view=formats" }] : []}>
      {selected && <nav aria-label="Market views" className="mb-4 flex gap-5 border-b border-line text-sm">
        {[["catalog","Catalog and prices"],["edit","Market"]].map(([key,label]) =>
          <Link key={key} className="py-2 text-muted aria-[current=page]:font-medium aria-[current=page]:text-fg aria-[current=page]:border-b-2 aria-[current=page]:border-fg" aria-current={(view === "catalog" ? "catalog" : "edit") === key ? "page" : undefined}
            href={`/markets?market=${encodeURIComponent(selected.uuid)}&view=${key}`}>{label}</Link>)}
      </nav>}
      {(!zonesRes.ok || !ratesRes.ok) && <p role="alert">Shipping coverage or exchange rates could not be read. Verify before changing prices.</p>}
      {!marketsRes.ok && (
        <div role="alert" className="banner banner-err mb-4">
          Could not load markets. {marketsRes.error}
        </div>
      )}

      <div className={selected && view === "catalog" ? "grid min-w-0 items-start gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(21rem,1fr)]" : undefined}>
      {selected && view === "catalog" && <MarketCatalogDialog key={`catalog-${selected.uuid}`} market={selected} shopCurrency={shopCurrency} canEdit={isPerson} />
      }
      {marketsRes.ok && <MarketsManager key={selected?.uuid ?? "list"} selected={selected} count={catalog?.ok ? catalog.data.includedCount : null} coverageKnown={zonesRes.ok}
        initialMarkets={markets}
        zones={zones}
        exchangeRates={exchangeRates}
        shopCurrency={shopCurrency}
        canEdit={isPerson}
      />}
      </div>
      {view === "formats" && shopRes?.ok && <CurrencyFormatsForm shop={shopRes.data} />}
      {!selected && <nav className="mt-4 grid divide-y divide-line rounded-lg border border-line text-sm">
        <Link className="px-4 py-3 font-medium" href="/settings/shipping"><span className="float-right text-muted" aria-hidden>›</span>Shipping and delivery<small className="block text-[13px] font-normal text-muted">Zones and rates for each country</small></Link>
        <Link className="px-4 py-3 font-medium" href="/settings/languages"><span className="float-right text-muted" aria-hidden>›</span>Languages<small className="block text-[13px] font-normal text-muted">The languages each market shows</small></Link>
      </nav>}
    </Page>
  );
}
