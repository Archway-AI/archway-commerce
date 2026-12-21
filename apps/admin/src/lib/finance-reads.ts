import { engineOrgFetch } from "./engine.ts";
import type { SessionData } from "./session.ts";

/**
 * One finance read, told apart the ways a page must treat differently: a 403 is the "you don't have permission" state (docs/finance.md,
 * Access), a 404 is a missing record, anything else is the engine failing.
 */
export type FinanceRead<T> = { kind: "ok"; data: T } | { kind: "forbidden" } | { kind: "notfound" } | { kind: "error"; message: string };

/** GET /finance/<path>, with the query's empty values dropped. */
export async function financeRead<T>(session: SessionData, path: string, query: Record<string, string | undefined> = {}): Promise<FinanceRead<T>> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== "") qs.set(k, v);
  const res = await engineOrgFetch<T>(session, `/finance/${path}${qs.size > 0 ? `?${qs.toString()}` : ""}`);
  if (res.ok) return { kind: "ok", data: res.data };
  if (res.status === 403) return { kind: "forbidden" };
  if (res.status === 404) return { kind: "notfound" };
  return { kind: "error", message: res.error };
}
