// The browser's write helper for the SET2 screens (call it from client components only). One call per governed write; the result says what to show:
//   ok       the change happened;
//   pending  the engine wants an owner to approve it first (HTTP 202), so nothing has changed yet;
//   conflict someone else changed the same thing since the page loaded (HTTP 409 on the version);
//   error    anything else, with the engine's own plain-language message and its field errors.
export type UserError = { field: (string | number)[] | null; message: string; code: string };

export type SettingsWriteResult<T> =
  | { kind: "ok"; data: T }
  | { kind: "pending"; reason: string }
  | { kind: "conflict"; message: string }
  | { kind: "error"; message: string; userErrors: UserError[] };

type Body = Record<string, unknown> | null;
export type SettingsRetry = { current: { request: string; key: string } | null };

/** The engine may have run the write when its answer is lost, late, broken or "still running", so the message never says the change failed. */
export const unknownOutcomeMessage = (retryable: boolean): string => retryable
  ? "The store did not confirm the change, and it may have been saved. Retry the same change: it will not be applied twice."
  : "The store did not confirm the change, and it may have been saved. Reload the page to check before you try again.";

const unknownOutcome = (retryable: boolean): SettingsWriteResult<never> => ({ kind: "error", message: unknownOutcomeMessage(retryable), userErrors: [] });

/** An answer that does not say whether the engine applied the write. The retry key must survive it (lesson 37). */
const isUnknownOutcome = (status: number, body: Body) =>
  !body || status >= 500 || status === 408 || (status === 409 && body.error === "in_progress") || (status === 202 && body.status !== "pending_approval");

/** Turns what the engine answered into one of the four results. Pure, so a test can feed it the engine's real bodies. */
export function interpretResponse<T>(status: number, body: Body): SettingsWriteResult<T> {
  if (status === 202 && body && body.status === "pending_approval") {
    return { kind: "pending", reason: typeof body.reason === "string" ? body.reason : "" };
  }
  const userErrors = Array.isArray(body?.userErrors) ? (body.userErrors as UserError[]) : [];
  if (status >= 200 && status < 300) return { kind: "ok", data: body as T };
  const message = userErrors[0]?.message ?? (typeof body?.error === "string" ? body.error : `That change was not saved (${status}).`);
  if (status === 409 && /version|changed since|stale/i.test(message)) return { kind: "conflict", message: "This item changed since you opened it." };
  return { kind: "error", message, userErrors };
}

export async function settingsWrite<T = Record<string, unknown>>(
  path: string,
  options: { method?: string; body?: unknown } = {},
  retry?: SettingsRetry,
): Promise<SettingsWriteResult<T>> {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  const method = options.method ?? "POST";
  const payload = JSON.stringify(options.body);
  const headers: Record<string, string> = payload === undefined ? {} : { "content-type": "application/json" };
  if (retry) {
    const request = JSON.stringify([method, normalized, payload]);
    if (retry.current?.request !== request) retry.current = { request, key: crypto.randomUUID() };
    headers["idempotency-key"] = retry.current.key;
  }
  let res: Response;
  try {
    res = await fetch(`/api/admin${normalized}`, {
      method, headers, ...(payload !== undefined ? { body: payload } : {}),
    });
  } catch {
    return unknownOutcome(Boolean(retry));
  }
  const body = (await res.json().catch(() => null)) as Body;
  if (retry) {
    if (isUnknownOutcome(res.status, body)) return unknownOutcome(true);
    if (retry.current?.key === headers["idempotency-key"]) retry.current = null;
  } else if (res.status === 409 && body?.error === "in_progress") {
    return unknownOutcome(false);
  }
  return interpretResponse<T>(res.status, body);
}

/**
 * The message under one field of a form: the first userError whose path (Shopify's `field`) holds `field`. A validation error has a path such as
 * definition, validations, 0, name, which must not land under a "name" box, so a path through validations only matches the field "validations".
 */
export function fieldError(errors: readonly UserError[], field: string): string | null {
  const hit = errors.find((e) => {
    const path = (e.field ?? []).map(String);
    if (["validations", "constraints", "constraintsUpdates"].some((group) => path.includes(group) && field !== group)) return false;
    return path.includes(field);
  });
  return hit?.message ?? null;
}
