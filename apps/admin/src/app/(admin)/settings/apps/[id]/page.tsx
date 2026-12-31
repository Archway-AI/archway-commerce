import type { Metadata } from "next";
import Link from "next/link";
import { LoadError } from "../../../../../components/settings-gate.tsx";
import { Card, StatusBadge } from "../../../../../components/ui.tsx";
import type { BadgeTone } from "../../../../../components/ui.tsx";
import {
  accessChange,
  appHref,
  appState,
  describeScope,
  developerOf,
  formatRelativeDate,
  kindLabel,
  parseTab,
} from "../../../../../lib/apps.ts";
import type { AppState, AppTab } from "../../../../../lib/apps.ts";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import type { AppView, ScopeView } from "../../../../../lib/engine-types.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { ClientSecretControls, InstallControls, UninstallButton, UpdateAccessButton } from "../app-actions.tsx";
import { AppForm } from "../app-form.tsx";
import { AppFunctionSettings } from "../app-function-settings.tsx";
import { AppSourcePanel } from "../app-source-panel.tsx";
import { CopyButton } from "../apps-ui.tsx";
import { SettingsFrame } from "../../../../../components/settings-screen.tsx";
import { ReadOnlyNotice } from "../apps-header.tsx";
import type { FunctionsListResponse, ShopFunctionView } from "../functions/functions-model.ts";
import { loadApp } from "../load.ts";
import { AppFunctionsPanel } from "./app-functions-panel.tsx";

export const metadata: Metadata = { title: "App" };
export const dynamic = "force-dynamic";

const BACK = { href: "/settings/apps", label: "Apps" };

const STATE_BADGE: Record<AppState, { label: string; tone: BadgeTone }> = {
  installed: { label: "Installed", tone: "success" },
  access_changed: { label: "Access changed", tone: "warning" },
  not_installed: { label: "Not installed", tone: "neutral" },
};

const TABS: readonly { id: AppTab; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "configuration", label: "Configuration" },
  { id: "credentials", label: "API credentials" },
];

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="mt-0.5 break-words text-sm text-fg">{children}</dd>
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

function Overview({
  app,
  scopes,
  owner,
  canManageFunctions,
  appFunctions,
  timeZone,
}: {
  app: AppView;
  scopes: ScopeView[];
  owner: boolean;
  canManageFunctions: boolean;
  appFunctions: ShopFunctionView[];
  timeZone?: string | undefined;
}) {
  const state = appState(app, scopes);
  const change = accessChange(app, scopes);
  const installation = app.installation;
  return (
    <div className="space-y-4">
      {state === "access_changed" && (
        <div role="status" className="banner banner-warn space-y-2">
          <p className="font-medium text-fg">This app asks for different access than it has.</p>
          {change.added.length > 0 && <p className="text-xs text-muted">New access: {change.added.map(describeScope).join(", ").toLowerCase()}.</p>}
          {change.removed.length > 0 && <p className="text-xs text-muted">No longer asked for: {change.removed.map(describeScope).join(", ").toLowerCase()}.</p>}
          {app.kind === "custom" ? (
            owner ? (
              <UpdateAccessButton appId={app.id} scopes={app.requestedScopes} />
            ) : (
              <p className="text-xs text-muted">An owner applies this by updating the app&apos;s access.</p>
            )
          ) : (
            <p className="text-xs text-muted">The app has to ask an owner to approve the new access. The owner sees it on the app&apos;s install screen, and the app keeps its current access until then.</p>
          )}
        </div>
      )}

      <Card title={installation ? "Installed" : "Install"}>
        <div className="space-y-4">
          {installation ? (
            <dl className="grid gap-3 sm:grid-cols-3">
              <Field label="Installed">{formatRelativeDate(installation.installedAt)}</Field>
              <Field label="Installed by">{installation.installedBy ?? "—"}</Field>
              <Field label="Access">
                {installation.grantedScopes.length} {installation.grantedScopes.length === 1 ? "permission" : "permissions"}
              </Field>
            </dl>
          ) : app.kind === "custom" ? (
            <p className="text-sm text-muted">
              This app is not installed. Installing it gives it the access you chose and makes its Admin API access token.
              {!owner && " An owner can install it."}
            </p>
          ) : (
            <p className="text-sm text-muted">
              This app is not installed. A developer&apos;s app is installed when the app sends an owner of this store to its install screen and the owner approves the access it asks for.
            </p>
          )}
          {/* One InstallControls for both states, so the token it shows after installing is not lost when the page reads again. */}
          {owner && app.kind === "custom" && <InstallControls appId={app.id} installed={Boolean(installation)} mode="overview" />}
          {owner && installation && <UninstallButton appId={app.id} title={app.title} />}
        </div>
      </Card>

      <AppFunctionsPanel
        functions={appFunctions}
        canWrite={canManageFunctions}
        showWhenEmpty={Boolean(app.source) || (app.ownedResources?.functions ?? 0) > 0}
        timeZone={timeZone}
      />
      <AppFunctionSettings app={app} owner={owner} />
      <AppSourcePanel app={app} owner={owner} />

      <Card title="Access granted" description={installation ? "What the app may do in this store today." : "What the app will be granted when it is installed."}>
        <ScopeList handles={installation ? installation.grantedScopes : app.requestedScopes} />
      </Card>

      <Card title="Details">
        <dl className="grid gap-3 sm:grid-cols-2">
          <Field label="Developer">{developerOf(app)}</Field>
          <Field label="Type">{kindLabel(app.kind)}</Field>
          <Field label="Created">{formatRelativeDate(app.createdAt)}</Field>
          <Field label="App URL">{app.appUrl ?? "—"}</Field>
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
            <InstallControls appId={app.id} installed={Boolean(app.installation)} mode="token" />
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

  const [result, functionsRes] = await Promise.all([
    loadApp(session, id),
    engineOrgFetch<FunctionsListResponse>(session, "/functions"),
  ]);
  if ("error" in result) {
    return <SettingsFrame title="App" back={BACK}><LoadError what="App details" /></SettingsFrame>;
  }
  const { app, scopes } = result;
  const appFunctions =
    functionsRes.ok && Array.isArray(functionsRes.data?.functions)
      ? functionsRes.data.functions.filter((fn) => fn.appId === app.id)
      : [];
  const canManageFunctions = session.principal.role === "owner" || session.principal.role === "staff";
  const badge = STATE_BADGE[appState(app, scopes)];

  return (
    <SettingsFrame
      title={app.title}
      back={BACK}
      context={
        <span className="ml-2 flex flex-wrap items-center gap-1.5">
          <StatusBadge label={badge.label} tone={badge.tone} />
          <StatusBadge label={kindLabel(app.kind)} tone="neutral" />
        </span>
      }
    >
      {!owner && <ReadOnlyNotice what="this app" />}

      <nav aria-label="App sections" className="flex gap-1 overflow-x-auto border-b border-line">
        {TABS.map((item) => (
          <Link
            key={item.id}
            href={appHref(app, item.id)}
            aria-current={tab === item.id ? "page" : undefined}
            className={`-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium ${tab === item.id ? "border-primary text-fg" : "border-transparent text-muted hover:text-fg"}`}
          >
            {item.label}
          </Link>
        ))}
      </nav>

      {tab === "overview" && (
        <Overview
          app={app}
          scopes={scopes}
          owner={owner}
          canManageFunctions={canManageFunctions}
          appFunctions={appFunctions}
          timeZone={session.principal.timezone}
        />
      )}
      {tab === "credentials" && <Credentials app={app} owner={owner} />}
      {tab === "configuration" &&
        (owner ? (
          <AppForm mode="edit" app={app} scopes={scopes} defaultDeveloper="" />
        ) : (
          <div className="space-y-4">
            <Card title="Access the app asks for">
              <ScopeList handles={app.requestedScopes} />
            </Card>
          </div>
        ))}
    </SettingsFrame>
  );
}
