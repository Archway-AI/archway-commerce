import { engineOrgFetch } from "./engine.ts";
import type { SavedView } from "./index-query.ts";
import type { SessionData } from "./session.ts";

type Stored = { key: string; value: unknown; version: number };

/** The engine key one list's views are stored under (cm.staff_preference.set), per staff principal. */
export const viewKey = (resource: string) => `views.${resource}`;

/** Keeps only well-formed views: what the engine stores is JSON the admin owns, but a hand-edited value must not break a list. */
export function parseViews(value: unknown): SavedView[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (v): v is SavedView => typeof v === "object" && v !== null && typeof (v as SavedView).id === "string" && typeof (v as SavedView).name === "string" && typeof (v as SavedView).query === "string",
  );
}

/** Saved views follow the staff member, not the browser: they are the engine's preference `views.<resource>` for the key's person. */
export async function readViews(session: SessionData, resource: string): Promise<{ views: SavedView[]; version: number }> {
  const res = await engineOrgFetch<Stored>(session, `/preferences/${viewKey(resource)}`);
  return res.ok ? { views: parseViews(res.data.value), version: res.data.version } : { views: [], version: 0 };
}

export async function savedViewsFor(session: SessionData, resource: string): Promise<SavedView[]> {
  return (await readViews(session, resource)).views;
}

/** Writes the list back at the version that was read, so two tabs do not overwrite each other: a stale version is re-read once and the change is applied again. */
export async function changeViews(
  session: SessionData,
  resource: string,
  change: (existing: SavedView[]) => { ok: true; views: SavedView[] } | { ok: false; error: string },
): Promise<{ ok: true; views: SavedView[] } | { ok: false; status: number; error: string }> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { views, version } = await readViews(session, resource);
    const next = change(views);
    if (!next.ok) return { ok: false, status: 400, error: next.error };
    const res = await engineOrgFetch<Stored>(session, `/preferences/${viewKey(resource)}`, { method: "PUT", body: { value: next.views, expectedVersion: version } });
    if (res.ok) return { ok: true, views: next.views };
    if (res.status !== 409) return { ok: false, status: res.status, error: res.error };
  }
  return { ok: false, status: 409, error: "The views changed in another tab. Try again." };
}
