import { readServiceConnections } from "../../../../lib/service-connections.ts";
import { loadBulkOperations } from "../bulk-operations/load.ts";
import type { SalesChannel } from "../../../../lib/channels.ts";
import { serviceStatus } from "../../../../lib/service-status.ts";
import { notFound } from "next/navigation";
import { plainError } from "../../../../lib/apps.ts";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { AppResponse, AppsListResponse, AppView, ScopesResponse, ScopeView } from "../../../../lib/engine-types.ts";
import type { SessionData } from "../../../../lib/session.ts";

export type Loaded = { apps: AppView[]; scopes: ScopeView[]; error: string | null };

/** The apps and the scopes list, read together. A failed read comes back as a plain sentence, not as a thrown error. */
export async function loadApps(session: SessionData): Promise<Loaded> {
  const [appsRes, scopesRes] = await Promise.all([
    engineOrgFetch<AppsListResponse>(session, "/apps"),
    engineOrgFetch<ScopesResponse>(session, "/scopes"),
  ]);
  if (!appsRes.ok) return { apps: [], scopes: [], error: plainError(appsRes.status, appsRes.error) };
  return { apps: appsRes.data.apps, scopes: scopesRes.ok ? scopesRes.data.scopes : [], error: null };
}

export async function loadApp(session: SessionData, urlId: string): Promise<{ app: AppView; scopes: ScopeView[] }> {
  if (!/^\d{1,18}$/.test(urlId)) notFound();
  const [appRes, scopesRes] = await Promise.all([
    engineOrgFetch<AppResponse>(session, `/apps/${urlId}`),
    engineOrgFetch<ScopesResponse>(session, "/scopes"),
  ]);
  if (!appRes.ok) {
    if (appRes.status === 404) notFound();
    throw new Error(plainError(appRes.status, appRes.error));
  }
  return { app: appRes.data.app, scopes: scopesRes.ok ? scopesRes.data.scopes : [] };
}

export async function loadServices(session: SessionData) {
  const [connections, channels, bulk] = await Promise.all([
    readServiceConnections(session),
    engineOrgFetch<{ channels: SalesChannel[] }>(session, "/channels"),
    loadBulkOperations(session),
  ]);
  return serviceStatus({
    ...connections,
    channels: channels.ok ? channels.data.channels : undefined,
    runs: bulk.error ? undefined : bulk.operations,
  });
}
