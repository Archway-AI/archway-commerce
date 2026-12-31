import type { Metadata } from "next";
import TaxesPage from "./taxes/page.tsx";
import { notFound } from "next/navigation";
import SearchPage from "./search/page.tsx";
import { settingsSession } from "../../../components/settings-gate.tsx";

import { isSettingsSection } from "../../../lib/settings-sections.ts";
import MarketsPage from "../markets/page.tsx";
import GeneralSettingsPage from "./general/page.tsx";
import { ShippingAndDelivery } from "./shipping/shipping-page.tsx";
import { SettingsBookmark } from "./settings-bookmark.tsx";

export const metadata: Metadata = { title: "Settings" };
export const dynamic = "force-dynamic";

export default async function SettingsPage({ searchParams }: { searchParams: Promise<{ section?: string | string[] }> }) {
  const { section } = await searchParams;
  if (!section) return <><SettingsBookmark /><GeneralSettingsPage /></>;
  // proxy.ts answers 404 for an unknown section before streaming starts; this covers a render that does not pass through it.
  if (!isSettingsSection(section)) notFound();
  const gate = await settingsSession("Settings");
  if (gate.denied) return gate.denied;
  switch (section) {
    case "shipping": return <ShippingAndDelivery session={gate.session} />;
    case "taxes": return <TaxesPage />;
    case "filters": return <SearchPage />;
    case "markets": return <MarketsPage />;
  }
}
