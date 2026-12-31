import type { Metadata } from "next";
import Link from "next/link";
import { Disclosure } from "@archwayai/ui/ui";
import { TriangleAlert } from "lucide-react";
import { Card } from "../../../../../components/ui.tsx";
import {
  accessChange,
  appHref,
  appState,
  describeScope,
  developerOf,
  parseTab,
} from "../../../../../lib/apps.ts";
import type { AppTab } from "../../../../../lib/apps.ts";
import type { AppView } from "../../../../../lib/engine-types.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { resourceLabel, splitHandle } from "../../../../../lib/apps.ts";
import { ClientSecretControls, InstallControls, UninstallButton, UpdateAccessButton } from "../app-actions.tsx";
import { AppForm } from "../app-form.tsx";
import { AppFunctionSettings } from "../app-function-settings.tsx";
import { AppSourcePanel } from "../app-source-panel.tsx";
import { CopyButton } from "../apps-ui.tsx";
import { SettingsFrame } from "../../../../../components/settings-screen.tsx";
import { ReadOnlyNotice } from "../apps-header.tsx";
import { loadApp } from "../load.ts";

export const metadata: Metadata = { title: "App" };
export const dynamic = "force-dynamic";

const BACK = { href: "/settings/apps", label: "Apps and services" };

const TABS: readonly { id: AppTab; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "configuration", label: "Configuration" },
  { id: "credentials", label: "API credentials" },
];

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)] gap-3 text-[13px]">
      <dt className="text-muted">{label}</dt>
      <dd className="text-right text-fg [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

function ScopeList({ handles }: { handles: string[] }) {
  if (handles.length === 0) return <p className="text-sm text-muted">No access.</p>;
  return (
    <ul className="divide-y divide-line rounded-[var(--radius-md)] border border-line">
      {handles.map((handle) => (
        <li key={handle} className="flex flex-wrap items-center justify-between gap-x-3 px-3 py-1.5 text-sm">
          <span className="text-fg">{describeScope(handle)}</span>
          <code className="font-mono text-xs text-muted">{handle}</code>
        </li>
      ))}
    </ul>
  );
}

function appDate(value: string, timeZone = "UTC") {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "Not known";
  const year = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric" });
  return date.toLocaleDateString("en-GB", { timeZone, day: "numeric", month: "short",
    ...(year.format(date) === year.format(new Date()) ? {} : { year: "numeric" }) }).replace("Sept", "Sep");
}

function Overview({ app, owner, timeZone }: { app: AppView; owner: boolean; timeZone: string | undefined }) {
  const installation = app.installation;
  const areas = new Set([...(installation?.grantedScopes ?? []), ...app.requestedScopes].map(handle => splitHandle(handle).resource));
  function access(handles: string[], area: string) {
    const matches = handles.map(splitHandle).filter(scope => scope.resource === area);
    if (matches.some(scope => scope.access === "write")) return "View and edit";
    if (matches.some(scope => scope.access === "read")) return "View";
    return matches.length ? "Granted" : "No access";
  }
  return (
    <div className="space-y-4">
      <Card title="Access the app asks for" className="[&>div:last-child]:p-0">
        {!installation && <p className="px-4 pt-3 text-sm text-muted">No access granted yet.</p>}
        <div className="min-w-0 max-w-full overflow-x-auto"><table className="w-full text-left text-sm [&_td]:px-4 [&_th]:px-4">
          <thead className="border-b border-line text-xs text-dim [&_th]:py-2.5 [&_th]:font-normal"><tr><th>Area</th><th>Now</th><th>Asks for</th></tr></thead>
          <tbody className="divide-y divide-line">
            {[...areas].map(area => (
              <tr key={area}><td className="py-3">{resourceLabel(area)}</td>
                <td>{access(installation?.grantedScopes ?? [], area)}</td>
                <td>{access(app.requestedScopes, area)}</td></tr>
            ))}
          </tbody>
        </table></div>
        <Disclosure summary="For developers" className="border-t border-line px-4 py-3 text-xs [overflow-wrap:anywhere]">
          <p>Granted · {installation?.grantedScopes.join(", ") || "None"}</p>
          <p>Requested · {app.requestedScopes.join(", ") || "None"}</p>
        </Disclosure>
      </Card>
      {!installation && <Card title="Install">
          {app.kind === "custom" ? (
            <p className="text-sm text-muted">
              This app is not installed. Installing it gives it the access you chose and makes its Admin API access token.
              {!owner && " An owner can install it."}
            </p>
          ) : (
            <p className="text-sm text-muted">
              This app is not installed. A developer&apos;s app is installed when the app sends an owner of this store to its install screen and the owner approves the access it asks for.
            </p>
          )}
      </Card>}
      {/* Keep the control mounted when installation refreshes so its one-time result survives. */}
      {owner && app.kind === "custom" && <InstallControls app={app} installed={Boolean(installation)} mode="overview" />}

      <AppFunctionSettings app={app} owner={owner} />
      <AppSourcePanel app={app} owner={owner} />

      <Card title="Details">
        <dl className="space-y-3">
          <Field label="Developer">{developerOf(app)}</Field>
          <Field label="Type">{app.kind === "custom" ? "Custom app" : "App with an install screen"}</Field>
          {installation && <Field label="Installed by">{installation.installedBy ?? "Not known"}</Field>}
          {installation && <Field label="Access">{installation.grantedScopes.length} {installation.grantedScopes.length === 1 ? "permission" : "permissions"}</Field>}
          <Field label="Created">{appDate(app.createdAt, timeZone)}</Field>
          <Field label="App URL">{app.appUrl ? <code>{app.appUrl}</code> : "Not known"}</Field>
          <Field label="Admin API access token">Made when the owner installs</Field>
          {installation && <>
            <Field label="Installed">{appDate(installation.installedAt, timeZone)}</Field>
          </>}
        </dl>
      </Card>
    </div>
  );
}

function Credentials({ app, owner }: { app: AppView; owner: boolean }) {
  return (
    <div className="space-y-4">
      {app.kind === "custom" ? (
        <Card title="Admin API access token" description="The app sends this token with each request to the Admin API.">
          {owner ? (
            <InstallControls app={app} installed={Boolean(app.installation)} mode="token" />
          ) : (
            <p className="text-sm text-muted">Only an owner can install this app and see its access token when it is made.</p>
          )}
        </Card>
      ) : (
        <Card title="Access token">
          <p className="text-sm text-muted">This app gets its access token from the install screen, when an owner approves it. It is not shown here.</p>
        </Card>
      )}

      <Card title="Client credentials" description="The client ID names the app. The client secret proves it is the app, and signs its webhook deliveries.">
        <div className="space-y-4">
          <div>
            <p className="mb-1 text-xs font-medium text-fg">Client ID</p>
            <div className="flex flex-wrap items-center gap-2">
              <code className="min-w-0 flex-1 break-all rounded-[var(--radius-md)] border border-line-strong bg-bg px-3 py-2 font-mono text-xs text-fg">{app.clientId}</code>
              <CopyButton value={app.clientId} />
            </div>
          </div>
          <div>
            <p className="mb-1 text-xs font-medium text-fg">Client secret</p>
            {owner ? (
              <ClientSecretControls appId={app.id} version={app.version} />
            ) : (
              <p className="text-sm text-muted">Only an owner can see or change the client secret.</p>
            )}
          </div>
        </div>
      </Card>

      {app.kind === "oauth" && (
        <Card title="Allowed redirection URLs">
          {app.redirectUrls.length === 0 ? (
            <p className="text-sm text-muted">No addresses yet. Add them on the Configuration tab.</p>
          ) : (
            <ul className="space-y-1 font-mono text-xs text-fg">
              {app.redirectUrls.map((url) => (
                <li key={url} className="break-all">
                  {url}
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}
    </div>
  );
}

export default async function AppDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const session = await requireServerSession();
  const { id } = await params;
  const tab = parseTab((await searchParams).tab);
  const owner = session.principal.role === "owner";

  if (session.principal.role === "agent") {
    return (
      <SettingsFrame title="App" back={BACK}>
        <div role="alert" className="banner banner-warn">
          Agent credentials cannot view apps. Sign in with an owner or staff key.
        </div>
      </SettingsFrame>
    );
  }

  const { app, scopes } = await loadApp(session, id);
  const changed = appState(app, scopes) === "access_changed";
  const change = accessChange(app, scopes);

  return (
    <SettingsFrame
      title={app.title}
      actions={owner && tab === "overview" && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <UninstallButton appId={app.id} title={app.title} installed={!!app.installation} />
          {app.kind === "custom" && changed && <UpdateAccessButton app={app} />}
        </div>
      )}
      back={BACK}
    >
      {!owner && <ReadOnlyNotice what="this app" />}
      {changed && (
        <div role="status" className="flex items-start gap-3 rounded-lg border border-line bg-surface-subtle p-3 text-sm">
          <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
          <div>
            <span className="font-medium">{change.added.length ? "This app asks for more access" : "This app asks for less access"}</span>{" "}
            <span className="text-[13px] text-muted">{app.kind === "oauth"
              ? "It keeps its old access until an owner approves on the app’s install screen."
              : owner ? "It keeps its old access until you approve." : "It keeps its old access until an owner approves."}</span>
            {change.removed.length > 0 && <p className="text-xs text-muted">No longer requested · {change.removed.map(describeScope).join(", ")}.</p>}
          </div>
        </div>
      )}

      <nav aria-label="App sections" className="flex gap-1 overflow-x-auto border-b border-line">
        {TABS.map((item) => (
          <Link
            key={item.id}
            href={appHref(app, item.id)}
            aria-current={tab === item.id ? "page" : undefined}
            className={`-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm ${tab === item.id ? "font-medium border-primary text-fg" : "border-transparent text-muted hover:text-fg"}`}
          >
            {item.label}
          </Link>
        ))}
      </nav>

      {tab === "overview" && <Overview app={app} owner={owner} timeZone={session.principal.timezone ?? undefined} />}
      {tab === "credentials" && <Credentials app={app} owner={owner} />}
      {tab === "configuration" &&
        (owner ? (
          <AppForm mode="edit" app={app} scopes={scopes} defaultDeveloper="" />
        ) : (
          <div className="space-y-4">
            <Card title="Access the app asks for" className="[&>div:last-child]:p-0">
              <ScopeList handles={app.requestedScopes} />
            </Card>
          </div>
        ))}
    </SettingsFrame>
  );
}
