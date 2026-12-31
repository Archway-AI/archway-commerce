import { TriangleAlert } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { LoadError, settingsSession } from "../../../../../../components/settings-gate.tsx";
import { SummaryList, SummaryRow } from "../../../../../../components/settings-patterns.tsx";
import { EmptyNote, Pill, SectionCard, SettingsFrame, secondaryButton } from "../../../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../../../lib/engine.ts";
import { formatMoney } from "../../../../../../lib/format.ts";
import { addressLine } from "../../../locations/location-values.ts";
import { countryNames, loadShipping } from "../../shipping-data.ts";
import { AddShippingProfile } from "../../shipping-profiles-card.tsx";
import { loadShippingProfiles } from "../../shipping-profiles-data.ts";
import { ProfileRates } from "../../profile-rates.tsx";
import { CreateZoneButton, ZoneCard } from "../../zone-cards.tsx";

export const metadata: Metadata = { title: "General profile" };
export const dynamic = "force-dynamic";

export default async function GeneralProfilePage() {
  const gate = await settingsSession("General profile");
  if (gate.denied) return gate.denied;
  const canWrite = gate.session.principal.role === "owner" || gate.session.principal.role === "staff";
  const [{ shipping, currency, locations }, profiles, marketsRes] = await Promise.all([
    loadShipping(gate.session),
    canWrite ? loadShippingProfiles(gate.session) : null,
    engineOrgFetch<{ markets: { enabled?: boolean; status?: string; regions?: { countryCode: string }[] }[] }>(gate.session, "/markets"),
  ]);
  const back = { label: "Shipping and locations", href: "/settings?section=shipping" };
  if (!shipping.ok) return <SettingsFrame title="General profile" back={back}><LoadError what="The shipping profile" /></SettingsFrame>;
  const { zones, fallbackFlatMinor } = shipping.data;
  const markets = marketsRes.ok ? marketsRes.data.markets : [];
  const countriesOf = (m: { regions?: { countryCode: string }[] }) => (m.regions ?? []).map((r) => r.countryCode.toUpperCase());
  const isActiveMarket = (m: { enabled?: boolean; status?: string }) => (m.enabled !== undefined ? m.enabled : m.status === "ACTIVE");
  const activeMarketCountries = new Set(markets.filter(isActiveMarket).flatMap(countriesOf));
  const inactiveMarketCountries = new Set(markets.filter((m) => !isActiveMarket(m)).flatMap(countriesOf));
  const activeZoneCountries = zones.filter((z) => z.active).flatMap((z) => z.countries.map((c) => c.toUpperCase())).filter((c) => c !== "*");
  const zoneInInactiveMarket = [...new Set(activeZoneCountries.filter((c) => inactiveMarketCountries.has(c) && !activeMarketCountries.has(c)))];
  const rated = zones.filter(z => z.active && z.rates.some(r => r.active));
  const activeZonesHaveWildcard = rated.some(z => z.countries.includes("*"));
  const unshippedActiveMarketCountries = activeZonesHaveWildcard || !zones.some(z => z.active)
    ? []
    : [...activeMarketCountries].filter((c) => !rated.some(z => z.countries.includes(c)));
  const names = countryNames([...zones.flatMap((z) => z.countries), ...zoneInInactiveMarket, ...unshippedActiveMarketCountries]);
  const fulfilling = (locations ?? []).filter((l) => l.active && l.fulfillsOnlineOrders);
  return (
    <SettingsFrame title="General profile" back={back}>
      {!marketsRes.ok && <LoadError what="Market coverage" />}
      {(zoneInInactiveMarket.length > 0 || unshippedActiveMarketCountries.length > 0) && (
        <div role="status" className="space-y-2 rounded-lg border border-line bg-hover px-4 py-3 text-sm" data-testid="shipping-market-warnings">
          {zoneInInactiveMarket.length > 0 && (
            <p>
              <strong>Inactive market countries in shipping zones:</strong>{" "}
              {zoneInInactiveMarket.map((c) => names[c] ?? c).join(", ")}. Shoppers in inactive markets cannot check out until you activate their market in{" "}
              <Link href="/markets" className="font-medium underline underline-offset-4">Markets</Link>.
            </p>
          )}
          {unshippedActiveMarketCountries.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <TriangleAlert className="size-4 text-warning" aria-hidden />
              <strong className="font-medium">{unshippedActiveMarketCountries.map(c => names[c] ?? c).join(", ")} {unshippedActiveMarketCountries.length === 1 ? "has" : "have"} no shipping rates</strong>
              <span className="text-xs text-muted">Customers there cannot check out for shipping.</span>
              <Link className={`ml-auto ${secondaryButton}`} href="#shipping-zones">Add rates</Link>
            </div>
          )}
        </div>
      )}
      <SectionCard title="Products" actions={<Link className="text-[13px] font-medium underline" href="/products">View products</Link>}><p className="flex justify-between text-[13px] text-muted">Products in this profile <span className="text-fg">All products</span></p></SectionCard>
      <SectionCard title="Fulfill from" actions={<Link href="/settings/locations" className={secondaryButton}>Manage locations</Link>}>
        {locations === null ? <LoadError what="The locations" /> : fulfilling.length === 0 ? (
          <EmptyNote title="No location fulfills online orders">Turn on fulfillment for a location on its page.</EmptyNote>
        ) : (
          <SummaryList>
            {fulfilling.map((l) => <SummaryRow key={l.id} label={l.name} value={addressLine({ address1: l.address.address1 ?? null, city: l.address.city ?? null })} aside={<Pill tone="success">Fulfills online orders</Pill>} />)}
          </SummaryList>
        )}
      </SectionCard>
        {zones.some((z) => z.active) ? null : (
          <p role="status" className="banner banner-warn text-sm">While no shipping zone is active, {fallbackFlatMinor === "0" ? "Free shipping applies to every order." : <>every order is charged a flat rate of {formatMoney(fallbackFlatMinor, currency)}.</>}</p>
        )}
      <section id="shipping-zones" aria-label="Ship to" className="space-y-5">
        {zones.length === 0 && <EmptyNote title="No shipping zones">Create a zone to set rates for the countries you ship to.</EmptyNote>}
        {canWrite ? <ProfileRates zones={zones} currency={currency} names={names} /> : zones.map(zone => <ZoneCard key={zone.id} zone={zone} currency={currency} names={names} existingZones={zones} />)}
        <div className="flex flex-wrap gap-2">
          <CreateZoneButton existingZones={zones} />
          {profiles?.ok && <AddShippingProfile />}
        </div>
      </section>
    </SettingsFrame>
  );
}
