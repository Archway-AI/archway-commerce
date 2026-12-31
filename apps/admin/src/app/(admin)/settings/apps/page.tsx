import type { Metadata } from "next";
import Link from "next/link";
import { SettingsFrame } from "../../../../components/settings-screen.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { EmptyState } from "../../../../components/ui.tsx";
import { appHref, appState, formatAppSourceBadge, formatOwnedResources, formatRelativeDate } from "../../../../lib/apps.ts";
import type { AppView } from "../../../../lib/engine-types.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { AppsNoticeBanner, AppsNoticeProvider } from "./apps-notice.tsx";
import { AppsTable, type AppTableRow } from "./apps-table.tsx";
import { AppsViewTabs, parseView, ReadOnlyNotice, type AppsView } from "./apps-header.tsx";
import { loadApps } from "./load.ts";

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

export default async function AppsPage({ searchParams }: { searchParams?: Promise<{ view?: string }> } = {}) {
  const session = await requireServerSession();
  if (session.principal.role === "agent") {
    return (
      <SettingsFrame title="Apps">
        <div role="alert" className="banner banner-warn">Agent credentials cannot view apps. Sign in with an owner or staff key.</div>
      </SettingsFrame>
    );
  }
  const owner = session.principal.role === "owner";
  const view = parseView((await searchParams)?.view);
  const { apps, scopes, error } = await loadApps(session);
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
    accessChanged: appState(app, scopes) === "access_changed",
    canUninstall: owner && Boolean(app.installation),
  }));

  return (
    <SettingsFrame
      title="Apps"
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {owner && (
            <Link href="/settings/apps/install" data-archway-action="app.install_github" className={BUTTON_PRIMARY}>
              Install from GitHub
            </Link>
          )}
          <Link href="/settings/apps/functions" data-archway-action="app.functions" className={BUTTON_SECONDARY}>
            Functions
          </Link>
          <Link href="/settings/apps/develop" data-archway-action="app.develop" className={BUTTON_SECONDARY}>
            Develop apps
          </Link>
        </div>
      }
    >
      <AppsNoticeProvider key={view}>
        {!owner && <ReadOnlyNotice what="the apps in this store" />}
        {error && <div role="alert" className="banner banner-err">{error}</div>}
        <AppsNoticeBanner />
        {!error && apps.length === 0 ? (
          <EmptyState
            title={EMPTY_VIEW.all.title}
            description={EMPTY_VIEW.all.description}
            action={
              <div className="flex flex-wrap items-center justify-center gap-2">
                {owner && <Link href="/settings/apps/install" className={BUTTON_PRIMARY}>Install from GitHub</Link>}
                <Link href="/settings/apps/functions" className={BUTTON_SECONDARY}>Functions</Link>
                <Link href="/settings/apps/develop" className={BUTTON_SECONDARY}>Develop apps</Link>
              </div>
            }
          />
        ) : !error && (
          <section aria-label="Apps" className="overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface">
            <AppsViewTabs active={view} />
            {rows.length === 0 ? (
              <div className="px-4 py-10 text-center">
                <p className="text-sm font-semibold text-fg">{EMPTY_VIEW[view].title}</p>
                <p className="mt-1 text-xs text-muted">{EMPTY_VIEW[view].description}</p>
              </div>
            ) : (
              <AppsTable rows={rows} />
            )}
          </section>
        )}
      </AppsNoticeProvider>
    </SettingsFrame>
  );
}
