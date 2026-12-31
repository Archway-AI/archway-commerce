import { StorefrontFilters } from "./filters.tsx";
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
  const [synonyms, boosts, filters] = await Promise.all([
    engineOrgFetch<SynonymListResponse>(session, "/search/synonyms"),
    engineOrgFetch<BoostListResponse>(session, "/search/boosts"),
    StorefrontFilters({ session }),
  ]);
  return (
    <SettingsFrame
      title="Search"
      wide
    >
      {synonyms.ok ? <SynonymSection groups={synonyms.data.synonyms} limit={synonyms.data.limit} /> : <LoadError what="The synonym groups" />}
      {boosts.ok ? <BoostSection rules={boosts.data.boosts} limit={boosts.data.limit} /> : <LoadError what="The product boosts" />}
      {filters}
    </SettingsFrame>
  );
}
