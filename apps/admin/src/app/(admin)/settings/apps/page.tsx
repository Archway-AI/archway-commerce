import type { Metadata } from "next";
import Link from "next/link";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { SectionCard, SettingsFrame } from "../../../../components/settings-screen.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { EmptyState, StatusBadge, type BadgeTone } from "../../../../components/ui.tsx";
import { appHref, appState, formatAppSourceBadge, formatOwnedResources, formatRelativeDate } from "../../../../lib/apps.ts";
import type { AppView } from "../../../../lib/engine-types.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { Disclosure } from "@archwayai/ui/ui";
import { AppsTable, type AppTableRow } from "./apps-table.tsx";
import { parseView, ReadOnlyNotice, type AppsView } from "./apps-header.tsx";
import { DevelopPanel } from "./develop/develop-panel.tsx";
import { loadApps, loadServices } from "./load.ts";

export const metadata: Metadata = { title: "Apps" };
export const dynamic = "force-dynamic";

/** "Custom app by Acme". An app from another developer has no "custom" in its name. */
function byline(app: AppView): string {
  const developer = app.developerName?.trim() || (app.kind === "custom" ? "this store" : "an unknown developer");
  return `${app.kind === "custom" ? "Custom app" : "App"} by ${developer}`;
}

const EMPTY_VIEW: Record<AppsView, { title: string; description: string }> = {
  all: { title: "No apps yet", description: "Apps add features to your store, such as stock syncing or reports. Develop an app for this store to get started." },
  installed: { title: "No installed apps", description: "Apps that are installed in this store show here." },
  uninstalled: { title: "No uninstalled apps", description: "Apps made for this store that are not installed show here." },
};

function status({ label, tone }: { label: string; tone?: BadgeTone }) {
  if (tone === "danger") return (
    <span className="inline-flex max-w-40 items-center justify-end gap-1.5 text-danger sm:max-w-xs">
      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-current" />{label}
    </span>
  );
  return tone ? <StatusBadge label={label} tone={tone} capitalize={false} /> : label;
}

export default async function AppsPage({ searchParams }: { searchParams?: Promise<{ view?: string; develop?: string }> } = {}) {
  const session = await requireServerSession();
  if (session.principal.role === "agent") {
    return (
      <SettingsFrame title="Apps and services">
        <div role="alert" className="banner banner-warn">Agent credentials cannot view apps. Sign in with an owner or staff key.</div>
      </SettingsFrame>
    );
  }
  const owner = session.principal.role === "owner";
  const params = await searchParams;
  const view = parseView(params?.view);
  const [{ apps, scopes, error }, services] = await Promise.all([loadApps(session), loadServices(session)]);
  const shown = apps.filter((app) => (view === "all" ? true : view === "installed" ? app.installation : !app.installation));
  const rows: AppTableRow[] = shown.map((app) => ({
    id: app.id,
    title: app.title,
    href: appHref(app),
    byline: byline(app),
    sourceLabel: formatAppSourceBadge(app.source),
    versionLabel: app.source?.version ? `v${app.source.version}` : null,
    ownedSummary: formatOwnedResources(app.ownedResources),
    detail: app.installation ? `Installed ${formatRelativeDate(app.installation.installedAt, new Date(), session.principal.timezone)}` : `Not installed. Added ${formatRelativeDate(app.createdAt, new Date(), session.principal.timezone)}`,
    installed: Boolean(app.installation),
    accessChanged: appState(app, scopes) === "access_changed",
    typeLabel: app.kind === "custom" ? "Custom app" : "App with an install screen",
  }));

  return (
    <SettingsFrame
      title="Apps and services" wide
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <Link href="/settings/apps/develop" className={BUTTON_SECONDARY}>
            Develop apps
          </Link>
          {owner && (
            <Link href="/settings/apps/install" data-archway-action="cm.app.install_source" className={BUTTON_PRIMARY}>
              Install from GitHub
            </Link>
          )}
        </div>
      }
    >

        {!owner && <ReadOnlyNotice what="the apps in this store" />}
        {error && <div role="alert" className="banner banner-err">{error}</div>}
        {!error && apps.length === 0 ? (
          <EmptyState
            title={EMPTY_VIEW.all.title}
            description={EMPTY_VIEW.all.description}
          />
        ) : !error && (
          <AppsTable key={view} rows={rows} active={view} empty={
            <div className="px-4 py-10 text-center">
              <p className="text-sm font-semibold">{EMPTY_VIEW[view].title}</p>
              <p className="mt-1 text-xs text-muted">{EMPTY_VIEW[view].description}</p>
            </div>
          } />
        )}
      <SectionCard title="Services" className="[&>div:last-child]:p-0 [&_li]:px-4">
        <SummaryList>
          <SummaryRow label="Email delivery" value="Sends your store emails" aside={status(services.email)} href="/settings/archway/email?connection=1" />
          <SummaryRow label="Media" value="Stores product photos and files" aside={status(services.media)} href="/settings/archway/media?connection=1" />
          <SummaryRow label="Search and discovery" value="Synonyms and pinned products"
            aside={<Link href="/settings/search" className={BUTTON_SECONDARY}>Manage</Link>} />
          <SummaryRow label="Server-side events" value="Sends purchases to ad platforms" aside={status(services.events)} href="/settings/archway/server-events?connection=1" />
          <SummaryRow label="Outside tools" value="Lets agents and tools reach the store" href="/settings/archway/api-access?connection=1" />
        </SummaryList>
        <Disclosure summary="More" className="px-4 pb-3">
          <SummaryList>
            <SummaryRow label="Shipping providers" href="/settings/archway/shipping-providers" />
            <SummaryRow label="Payment provider credentials" href="/settings/archway/payment-provider" />
            <SummaryRow label="Hosting and URLs" href="/settings/archway/hosting?connection=1" />
            <SummaryRow label="Agentic commerce" href="/settings/archway/agentic?connection=1" />
            <SummaryRow label="Data and imports" href="/settings/archway/data" />
          </SummaryList>
        </Disclosure>
      </SectionCard>
      <SectionCard>
        <SummaryList>
          <SummaryRow label="Sales channels" value="Where your products are sold, and how links look when shared" aside={status(services.channels)} href="/settings/sales-channels" />
          <SummaryRow label="Bulk runs" value="Large changes that run in the background" aside={status(services.runs)} href="/settings/bulk-operations" />
        </SummaryList>
      </SectionCard>
      {params?.develop === "1" && <DevelopPanel owner={owner} error={error} rows={rows.filter((_, index) => shown[index]?.kind === "custom")} />}
    </SettingsFrame>
  );
}
