import type { Metadata } from "next";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { BoostListResponse, SynonymListResponse } from "../../../../lib/search-merchandising.ts";
import { BoostSection, SynonymSection } from "./search-forms.tsx";

export const metadata: Metadata = { title: "Search and discovery" };
export const dynamic = "force-dynamic";

export default async function SearchSettingsPage() {
  const gate = await settingsSession("Search and discovery");
  if (gate.denied) return gate.denied;
  const { session } = gate;
  const [synonyms, boosts] = await Promise.all([
    engineOrgFetch<SynonymListResponse>(session, "/search/synonyms"),
    engineOrgFetch<BoostListResponse>(session, "/search/boosts"),
  ]);
  return (
    <SettingsFrame
      title="Search and discovery"
      subtitle="Shape what shoppers find when they search your storefront. Only products that are active and published are ever shown."
    >
      {synonyms.ok ? <SynonymSection groups={synonyms.data.synonyms} limit={synonyms.data.limit} /> : <LoadError what="The synonym groups" />}
      {boosts.ok ? <BoostSection rules={boosts.data.boosts} limit={boosts.data.limit} /> : <LoadError what="The product boosts" />}
    </SettingsFrame>
  );
}
