import type { Metadata } from "next";
import Link from "next/link";
import { LoadError, settingsSession } from "../../../../../../components/settings-gate.tsx";
import { SummaryList, SummaryRow } from "../../../../../../components/settings-patterns.tsx";
import { EmptyNote, SectionCard, SettingsFrame } from "../../../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../../../lib/engine.ts";
import { formatMoney } from "../../../../../../lib/format.ts";
import { addressLine } from "../../../locations/location-values.ts";
import { countryNames, loadShipping } from "../../shipping-data.ts";
import { CreateZoneButton, ZoneCard } from "../../zone-cards.tsx";

export const metadata: Metadata = { title: "General profile" };
export const dynamic = "force-dynamic";

export default async function GeneralProfilePage() {
  const gate = await settingsSession("General profile");
  if (gate.denied) return gate.denied;
  const [{ shipping, currency, locations }, marketsRes] = await Promise.all([
    loadShipping(gate.session),
    engineOrgFetch<{ markets: { enabled?: boolean; status?: string; regions?: { countryCode: string }[] }[] }>(gate.session, "/markets"),
  ]);
  const back = { label: "Shipping and delivery", href: "/settings?section=shipping" };
  if (!shipping.ok) return <SettingsFrame title="General profile" back={back}><LoadError what="The shipping profile" /></SettingsFrame>;
  const { zones: allZones, fallbackFlatMinor } = shipping.data;
  const zones = allZones.filter((z) => !z.profileId);
  const markets = marketsRes.ok ? marketsRes.data.markets : [];
  const countriesOf = (m: { regions?: { countryCode: string }[] }) => (m.regions ?? []).map((r) => r.countryCode.toUpperCase());
  const isActiveMarket = (m: { enabled?: boolean; status?: string }) => (m.enabled !== undefined ? m.enabled : m.status === "ACTIVE");
  const activeMarketCountries = new Set(markets.filter(isActiveMarket).flatMap(countriesOf));
  const inactiveMarketCountries = new Set(markets.filter((m) => !isActiveMarket(m)).flatMap(countriesOf));
  const activeZoneCountries = zones.filter((z) => z.active).flatMap((z) => z.countries.map((c) => c.toUpperCase())).filter((c) => c !== "*");
  const zoneInInactiveMarket = [...new Set(activeZoneCountries.filter((c) => inactiveMarketCountries.has(c) && !activeMarketCountries.has(c)))];
  const activeZonesHaveWildcard = zones.some((z) => z.active && z.countries.includes("*"));
  const unshippedActiveMarketCountries = activeZonesHaveWildcard
    ? []
    : [...activeMarketCountries].filter((c) => !activeZoneCountries.includes(c));
  const names = countryNames([...zones.flatMap((z) => z.countries), ...zoneInInactiveMarket, ...unshippedActiveMarketCountries]);
  const fulfilling = (locations ?? []).filter((l) => l.active && l.fulfillsOnlineOrders);
  return (
    <SettingsFrame title="General profile" subtitle="All products" back={back}>
      {(zoneInInactiveMarket.length > 0 || unshippedActiveMarketCountries.length > 0) && (
        <div role="status" className="banner banner-warn space-y-1 text-xs" data-testid="shipping-market-warnings">
          {zoneInInactiveMarket.length > 0 && (
            <p>
              <strong>Inactive market countries in shipping zones:</strong>{" "}
              {zoneInInactiveMarket.map((c) => names[c] ?? c).join(", ")}. Shoppers in inactive markets cannot check out until you activate their market in{" "}
              <Link href="/markets" className="font-medium underline underline-offset-4">Markets</Link>.
            </p>
          )}
          {unshippedActiveMarketCountries.length > 0 && (
            <p>
              <strong>Active market countries without shipping rates:</strong>{" "}
              {unshippedActiveMarketCountries.map((c) => names[c] ?? c).join(", ")}. Add them to an active shipping zone so shoppers there can check out.
            </p>
          )}
        </div>
      )}
      <SectionCard title="Fulfill from" description="Locations that use their inventory to fulfill online orders" actions={<Link href="/settings/locations" className="text-xs font-medium text-fg underline underline-offset-4">Manage locations</Link>}>
        {locations === null ? <LoadError what="The locations" /> : fulfilling.length === 0 ? (
          <EmptyNote title="No location fulfills online orders">Turn on fulfillment for a location on its page.</EmptyNote>
        ) : (
          <SummaryList>
            {fulfilling.map((l) => <SummaryRow key={l.id} label={l.name} value={addressLine(l.address)} href={`/settings/locations/${l.id}`} />)}
          </SummaryList>
        )}
      </SectionCard>
      <SectionCard id="shipping-zones" title="Ship to" description="Zones are the countries you ship to, each with its own rates" actions={<CreateZoneButton existingZones={zones} />}>
        {zones.length === 0 ? (
          <EmptyNote title="No shipping zones">Create a zone to set rates for the countries you ship to.</EmptyNote>
        ) : (
          <div className="space-y-3">{zones.map((zone) => <ZoneCard key={zone.id} zone={zone} currency={currency} names={names} existingZones={zones} />)}</div>
        )}
        {zones.some((z) => z.active) ? null : (
          <p className="text-xs text-muted">While no shipping zone is active, every order is charged a flat rate of {formatMoney(fallbackFlatMinor, currency)}.</p>
        )}
      </SectionCard>
    </SettingsFrame>
  );
}
