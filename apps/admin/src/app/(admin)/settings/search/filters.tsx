import { EmptyState } from "../../../../components/ui.tsx";
import { LoadError } from "../../../../components/settings-gate.tsx";
import { SectionCard } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { FilterSettingsResponse } from "../../../../lib/engine-types.ts";
import type { SessionData } from "../../../../lib/session.ts";
import { AddDefaultFilters, FilterEditsProvider, FilterList } from "../settings-actions.tsx";

export async function StorefrontFilters({ session }: { session: SessionData }) {
  const res = await engineOrgFetch<FilterSettingsResponse>(session, "/filters/settings");
  if (!res.ok) return <LoadError what="The storefront filters" />;
  const filters = res.data.filters.map(({ key, label, enabled }) => ({ key, label, enabled }));
  return (
    <FilterEditsProvider digest={res.data.digest}>
      <div className="space-y-3">
        {filters.length > 0 ? <FilterList filters={filters} /> : (
          <SectionCard id="filters" title="Filters on collection and search pages">
            <EmptyState title="No filters yet" description="Add the default filters (availability, price, type, vendor, tag) to let shoppers narrow collection and search pages."
              action={<AddDefaultFilters primary />} />
          </SectionCard>
        )}
      </div>
    </FilterEditsProvider>
  );
}
