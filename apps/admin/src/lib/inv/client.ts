// The browser's write helper for the INV screens (call it from client components only). One call per governed write; the result says what to show:
//   ok       the change happened;
//   pending  the engine wants an owner to approve it first (HTTP 202), so nothing has changed yet;
//   conflict someone else changed the same thing since the page loaded (HTTP 409 on the version);
//   error    anything else, with the engine's own plain-language message and its field errors.
import type { UserError } from "./types.ts";

export type InvWriteResult<T> =
  | { kind: "ok"; data: T }
  | { kind: "pending"; requestId: string; reason: string }
  | { kind: "conflict"; message: string }
  | { kind: "error"; message: string; userErrors: UserError[] };

type Body = Record<string, unknown> | null;

export function interpretResponse<T>(status: number, body: Body): InvWriteResult<T> {
  if (status === 202 && body && body.status === "pending_approval") {
    return { kind: "pending", requestId: String(body.requestId ?? ""), reason: typeof body.reason === "string" ? body.reason : "" };
  }
  const userErrors = Array.isArray(body?.userErrors) ? (body.userErrors as UserError[]) : [];
  if (status >= 200 && status < 300) {
    if (userErrors.length > 0) return { kind: "error", message: userErrors[0]?.message ?? "That change was not saved.", userErrors };
    return { kind: "ok", data: body as T };
  }
  const message = userErrors[0]?.message ?? (typeof body?.error === "string" ? body.error : `That change was not saved (${status}).`);
  if (status === 409 && /version|changed since|stale/i.test(message)) {
    return { kind: "conflict", message: "This item changed since you opened it." };
  }
  return { kind: "error", message, userErrors };
}

export async function invWrite<T = Record<string, unknown>>(
  path: string,
  options: { method?: string; body?: unknown } = {},
): Promise<InvWriteResult<T>> {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  let res: Response;
  try {
    res = await fetch(`/api/inv${normalized}`, {
      method: options.method ?? "POST",
      headers: options.body !== undefined ? { "content-type": "application/json" } : {},
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
  } catch {
    return { kind: "error", message: "The store could not be reached. Check your connection and try again.", userErrors: [] };
  }
  const body = (await res.json().catch(() => null)) as Body;
  return interpretResponse<T>(res.status, body);
}

/** Reads through the same door (for pickers that search as you type). Returns null when the read fails. */
export async function invRead<T>(path: string): Promise<T | null> {
  try {
    const res = await fetch(`/api/inv${path.startsWith("/") ? path : `/${path}`}`, { cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}
