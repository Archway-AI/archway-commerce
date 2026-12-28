import { notFound } from "next/navigation";
import { settingsSession } from "@/components/settings-gate.tsx";
import { MetaobjectDefinitionForm } from "../../settings/custom-data/metaobject-definition-form.tsx";
import { EmptyState } from "@archwayai/ui/ui";
import { TriangleAlert } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { BUTTON_PRIMARY, BUTTON_SECONDARY, Page } from "../../../../components/page.tsx";
import type { MetaobjectDefinitionView } from "../../../../lib/custom-data.ts";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { MetaobjectEntryView } from "../../../../lib/metaobjects.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";
import { MetaobjectsDashboard } from "./metaobjects-dashboard.tsx";

export const metadata: Metadata = { title: "Content types" };
export const dynamic = "force-dynamic";

export default async function ContentMetaobjectsPage({
  searchParams,
}: {
  searchParams: Promise<{ definition?: string; view?: string; type?: string; status?: string; q?: string }>;
}) {
  const session = await requireServerSession();
  const params = await searchParams;

  if (params.definition) {
    const gate = await settingsSession("Metaobject definition");
    if (gate.denied) return gate.denied;
  }
  const [defsRes, entriesRes, timeZone] = await Promise.all([
    engineOrgFetch<{ definitions: MetaobjectDefinitionView[] }>(session, "/metaobject-definitions"),
    engineOrgFetch<{ metaobjects: MetaobjectEntryView[] }>(session, "/metaobjects"),
    getShopTimezone(session),
  ]);

  const definitions = defsRes.ok ? defsRes.data.definitions : [];
  const entries = entriesRes.ok ? entriesRes.data.metaobjects : [];
  const loadError = !defsRes.ok ? defsRes.error : !entriesRes.ok ? entriesRes.error : null;

  if (!defsRes.ok || !entriesRes.ok) {
    return (
      <Page title="Content" hideTabs
        primary={<Link href="/content/metaobjects/new" className={BUTTON_PRIMARY}>Add entry</Link>}
        secondary={[<Link key="defs" href="/content/metaobjects?definition=new" className={BUTTON_SECONDARY}>Add definition</Link>]}>
        <form method="get" className="py-24">
          {Object.entries(params).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
          <EmptyState className="[&_p]:text-sm!" icon={<TriangleAlert aria-hidden />} title="Content reference could not load"
            description="Try opening the entry again.">
            <button type="submit" className={BUTTON_PRIMARY}>Try again</button>
            <p role="alert" className="text-sm text-muted">{loadError}</p>
          </EmptyState>
        </form>
      </Page>
    );
  }

  const editing = definitions.find(definition => definition.id === params.definition);
  if (params.definition && params.definition !== "new" && !editing) notFound();
  return (
    <Page
      title="Content types"
      primary={
        definitions.length > 0 ? (
          <Link href={`/content/metaobjects/new${params.type ? `?type=${encodeURIComponent(params.type)}` : ""}`} className={BUTTON_PRIMARY}>
            Add entry
          </Link>
        ) : (
          <Link href="/content/metaobjects?definition=new" className={BUTTON_PRIMARY}>
            Add definition
          </Link>
        )
      }
      secondary={definitions.length ? [
        <Link key="defs" href="/content/metaobjects?definition=new" className={BUTTON_SECONDARY}>
          Add definition
        </Link>,
      ] : []}
    >
      <MetaobjectsDashboard
        definitions={definitions}
        entries={entries}
        timeZone={timeZone}
        initialView={params.view === "definitions" ? "definitions" : "all"}
        initialType={params.type ?? "all"}
        initialStatus={params.status ?? "all"}
        initialQuery={params.q ?? ""}
      />
      {params.definition && <MetaobjectDefinitionForm key={params.definition} back="/content/metaobjects" {...(editing ? { initial: editing } : {})} />}
    </Page>
  );
}
