import type { Metadata } from "next";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { SectionCard, SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import { LocationEditor } from "./location-editor.tsx";
import { LocationsList } from "./locations-list.tsx";
import { addressLine } from "./location-values.ts";
import type { LocationSummary } from "./locations-filter.ts";

import { SettingsListPagination } from "../../../../components/settings-list-pagination.tsx";
import type { PageInfo } from "../../../../lib/engine-types.ts";
import type { RawParams } from "../../../../lib/index-query.ts";
import { flat } from "../../../../lib/list-page.tsx";
import { pagingQuery } from "../../../../lib/reads.ts";

export const metadata: Metadata = { title: "Locations" };
export const dynamic = "force-dynamic";

export default async function LocationsPage({ searchParams }: { searchParams?: Promise<RawParams> } = {}) {
  const gate = await settingsSession("Locations");
  if (gate.denied) return gate.denied;
  const params = flat((await searchParams) ?? {});
  const result = await engineOrgFetch<{ locations: LocationSummary[]; pageInfo: PageInfo }>(gate.session, `/locations?${pagingQuery(params)}`);
  // The default location is named from the page in view; on a later page it may be on an earlier one, so only a found default is shown.
  const locations = result.ok ? result.data.locations : [];
  const fallback = locations.find((l) => l.isDefault);
  const defaultCountry = fallback?.address.countryCode ?? "US";

  return (
    <SettingsFrame title="Locations" actions={<LocationEditor defaultCountry={defaultCountry} />}>
      {!result.ok ? <LoadError what="Locations" /> : (
        <>
          <SectionCard title="All locations" description="Places where you stock inventory or fulfill orders.">
            <LocationsList locations={locations} />
          </SectionCard>
          {fallback && (
            <SectionCard title="Default location" description="This location is used when no other location is specified.">
              <SummaryList>
                <SummaryRow label={fallback.name} value={addressLine(fallback.address)} href={`/settings/locations/${fallback.id}`} />
              </SummaryList>
            </SectionCard>
          )}
        </>
      )}
      {result.ok && <SettingsListPagination path="/settings/locations" params={params} nextCursor={result.data.pageInfo?.nextCursor ?? null} />}
    </SettingsFrame>
  );
}
