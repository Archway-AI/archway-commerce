import type { Metadata } from "next";
import Link from "next/link";
import { SettingsFrame } from "../../../../../components/settings-screen.tsx";
import { BUTTON_PRIMARY } from "../../../../../components/page.tsx";
import { EmptyState, StatusBadge } from "../../../../../components/ui.tsx";
import type { BadgeTone } from "../../../../../components/ui.tsx";
import { appHref, appState, formatRelativeDate } from "../../../../../lib/apps.ts";
import type { AppState } from "../../../../../lib/apps.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { ReadOnlyNotice } from "../apps-header.tsx";
import { loadApps } from "../load.ts";

export const metadata: Metadata = { title: "Develop apps" };
export const dynamic = "force-dynamic";

const STATE_BADGE: Record<AppState, { label: string; tone: BadgeTone }> = {
  installed: { label: "Installed", tone: "success" },
  access_changed: { label: "Access changed", tone: "warning" },
  not_installed: { label: "Not installed", tone: "neutral" },
};

const BACK = { href: "/settings/apps", label: "Apps" };

export default async function DevelopAppsPage() {
  const session = await requireServerSession();
  const owner = session.principal.role === "owner";

  if (session.principal.role === "agent") {
    return (
      <SettingsFrame title="Develop apps" back={BACK}>
        <div role="alert" className="banner banner-warn">Agent credentials cannot view apps. Sign in with an owner or staff key.</div>
      </SettingsFrame>
    );
  }

  const { apps, scopes, error } = await loadApps(session);
  const create = (
    <Link href="/settings/apps/develop/new" data-archway-action="cm.app.create" className={BUTTON_PRIMARY}>Create an app</Link>
  );

  return (
    <SettingsFrame title="Develop apps" back={BACK} actions={owner ? create : undefined}>
      {!owner && <ReadOnlyNotice what="the apps made for this store" />}
      {error && <div role="alert" className="banner banner-err">{error}</div>}
      {!error && apps.length === 0 ? (
        <EmptyState
          title="Build an app for your store"
          description="A custom app gives your own tools, or a developer you hire, controlled access to your store's data through the Admin API."
          action={owner ? <Link href="/settings/apps/develop/new" className={BUTTON_PRIMARY}>Create an app</Link> : undefined}
        />
      ) : !error && (
        <section aria-label="Apps made for this store" className="overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface">
          <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-line text-xs text-muted">
                  <th scope="col" className="px-4 py-2 font-medium">App</th>
                  <th scope="col" className="px-4 py-2 text-right font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {apps.map((app) => {
                  const badge = STATE_BADGE[appState(app, scopes)];
                  return (
                    <tr key={app.id}>
                      <td className="min-w-0 px-4 py-3">
                        <Link href={appHref(app)} className="break-words font-medium text-fg hover:underline">{app.title}</Link>
                        <p className="break-words text-xs text-muted">{app.kind === "custom" ? "Custom app" : "App"} by {app.developerName?.trim() || (app.kind === "custom" ? "this store" : "an unknown developer")}</p>
                        <p className="text-xs text-muted">Created {formatRelativeDate(app.createdAt, new Date(), session.principal.timezone)}</p>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-right align-top"><StatusBadge label={badge.label} tone={badge.tone} /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </SettingsFrame>
  );
}
