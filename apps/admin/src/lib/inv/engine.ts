// Server-side engine access for the INV screens. Unlike lib/engine.ts it hands back the engine's JSON body untouched, so a refusal keeps its
// `userErrors` and a 202 keeps its approval fields. Never import this from a client component: it holds the staff key.
import { engineOrgRequest } from "../engine.ts";
import type { SessionData } from "../session.ts";

export type InvResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; body: Record<string, unknown> | null };

export async function invFetch<T>(
  session: SessionData,
  path: string,
  init: { method?: string; body?: unknown; idempotencyKey?: string } = {},
): Promise<InvResult<T>> {
  let res: Response;
  try {
    res = await engineOrgRequest(session, path, init);
  } catch {
    return { ok: false, status: 503, body: { error: "The store engine is unreachable." } };
  }
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) return { ok: false, status: res.status, body: json };
  return { ok: true, status: res.status, data: json as T };
}
