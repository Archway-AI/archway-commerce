import type { Metadata } from "next";
import Link from "next/link";
import { BUTTON_PRIMARY, BUTTON_SECONDARY, Page } from "../../../../components/page.tsx";
import type { MetaobjectDefinitionView } from "../../../../lib/custom-data.ts";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { MetaobjectEntryView } from "../../../../lib/metaobjects.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";
import { MetaobjectsDashboard } from "./metaobjects-dashboard.tsx";

export const metadata: Metadata = { title: "Metaobjects" };
export const dynamic = "force-dynamic";

export default async function ContentMetaobjectsPage({
  searchParams,
}: {
  searchParams: Promise<{ view?: string; type?: string; status?: string; q?: string }>;
}) {
  const session = await requireServerSession();
  const params = await searchParams;

  const [defsRes, entriesRes, timeZone] = await Promise.all([
    engineOrgFetch<{ definitions: MetaobjectDefinitionView[] }>(session, "/metaobject-definitions"),
    engineOrgFetch<{ metaobjects: MetaobjectEntryView[] }>(session, "/metaobjects"),
    getShopTimezone(session),
  ]);

  const definitions = defsRes.ok ? defsRes.data.definitions : [];
  const entries = entriesRes.ok ? entriesRes.data.metaobjects : [];
  const loadError = !defsRes.ok ? defsRes.error : !entriesRes.ok ? entriesRes.error : null;

  return (
    <Page
      title="Metaobjects"
      primary={
        definitions.length > 0 ? (
          <Link href={`/content/metaobjects/new${params.type ? `?type=${encodeURIComponent(params.type)}` : ""}`} className={BUTTON_PRIMARY}>
            Add entry
          </Link>
        ) : (
          <Link href="/settings/custom-data/metaobjects/new" className={BUTTON_PRIMARY}>
            Add definition
          </Link>
        )
      }
      secondary={[
        <Link key="defs" href="/settings/custom-data" className={BUTTON_SECONDARY}>
          Manage definitions
        </Link>,
      ]}
    >
      {loadError && (
        <div role="alert" className="banner banner-err mb-4">
          Could not load metaobjects: {loadError}
        </div>
      )}
      <MetaobjectsDashboard
        definitions={definitions}
        entries={entries}
        timeZone={timeZone}
        initialView={params.view === "all" || Boolean(params.type) ? "all" : "definitions"}
        initialType={params.type ?? "all"}
        initialStatus={params.status ?? "all"}
        initialQuery={params.q ?? ""}
      />
    </Page>
  );
}
