// What Settings > Archway Commerce > Shipping providers reads, on the server. A failed read is a plain result, never a thrown error.
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import type { SessionData } from "../../../../../lib/session.ts";
import { providersViewFrom, publicOrigin, type ProvidersPageResponse, type ProvidersView } from "./providers-model.ts";

export type Loaded<T> = { ok: true; data: T } | { ok: false; status: number };

type ApiAccessStatus = { status: { endpoints?: { adminApi?: string | null } } | null };

/**
 * The engine's public origin, for the inbound webhook addresses: GET /settings-pages/api-access reports its Admin API address built from the shop's
 * urls.publicUrl (Hosting and URLs). Null when that is not set: the page then shows the path and says where to set it.
 */
async function engineOrigin(session: SessionData): Promise<string | null> {
  const page = await engineOrgFetch<ApiAccessStatus>(session, "/settings-pages/api-access");
  const admin = page.ok ? page.data?.status?.endpoints?.adminApi : null;
  return admin ? publicOrigin(admin.replace(/\/admin\/v1\/?$/, "")) : null;
}

export async function loadProviders(session: SessionData): Promise<Loaded<ProvidersView>> {
  const [res, origin] = await Promise.all([engineOrgFetch<ProvidersPageResponse>(session, "/settings-pages/shipping-providers"), engineOrigin(session)]);
  if (!res.ok || !res.data?.settings || !res.data.secrets) return { ok: false, status: res.ok ? 502 : res.status };
  // Without an org id there is no webhook address to show (it would end in a bare "/"), so the card leaves it out.
  return { ok: true, data: providersViewFrom(res.data, session.principal.orgId?.trim() || null, origin) };
}
