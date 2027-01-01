import type { Principal, Role, SessionData } from "./session.ts";

/** Every call with a session sends its id here; the engine refuses a signed-out one (the engine's src/governance/auth.ts). */
const ADMIN_SESSION_HEADER = "x-archway-admin-session";

export function engineBaseUrl(): string {
  return (process.env.COMMERCE_ENGINE_URL ?? "http://127.0.0.1:4318").replace(/\/+$/, "");
}

export type MeResponse = {
  id: string;
  name: string;
  kind: "person" | "agent";
  role: Role;
  onBehalfOf?: string;
  orgId: string;
  /** `name` is the organization's name; `shopName` is the store's (an engine from before SNAV2 sends only `name`, the store's). */
  org: { id: string; name: string; shopName?: string; currency: string | null; timezone?: string | null } | null;
  sharedToken?: boolean;
  scopes?: string[];
  /** When the key stops working (ISO 8601), null when never; absent from an engine that does not report it. */
  expiresAt?: string | null;
};

export type VerifyKeyResult =
  | { ok: true; principal: Principal; keyExpiresAt: string | null }
  | { ok: false; status: number; error: string; retryAfter?: string };

/** Verifies a staff/owner/agent key against GET /admin/v1/me on the engine. Never logs the key. */
export async function verifyStaffKey(key: string, orgId?: string, sid?: string): Promise<VerifyKeyResult> {
  const trimmed = key.trim();
  if (!trimmed) {
    return { ok: false, status: 400, error: "Staff key is required." };
  }
  const url = new URL(`${engineBaseUrl()}/admin/v1/me`);
  if (orgId && orgId.trim()) url.searchParams.set("orgId", orgId.trim());

  let res: Response;
  try {
    res = await fetch(url, {
      method: "GET",
      headers: { authorization: `Bearer ${trimmed}`, accept: "application/json", ...(sid ? { [ADMIN_SESSION_HEADER]: sid } : {}) },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      cache: "no-store",
    });
  } catch {
    return { ok: false, status: 503, error: "Commerce engine is unreachable. Check that the engine server is running." };
  }

  const body = (await res.json().catch(() => null)) as (MeResponse & { error?: string }) | null;
  if (!res.ok) {
    const retryAfter = res.status === 429 ? res.headers.get("retry-after")?.trim() || undefined : undefined;
    const error =
      res.status === 401
        ? "Invalid, expired, or revoked staff key."
        : res.status === 429
          ? "Too many sign-in attempts. Wait a moment and try again."
          : (body?.error ?? `Engine returned ${res.status}`);
    return {
      ok: false,
      status: res.status,
      error,
      ...(retryAfter ? { retryAfter } : {}),
    };
  }
  if (!body || !body.id || !body.orgId) {
    return {
      ok: false,
      status: 400,
      error: "This credential is not scoped to a shop org. Provide an org-scoped staff key (cmk_...) or specify an Org ID.",
    };
  }

  return {
    ok: true,
    principal: {
      id: body.id,
      name: body.name,
      kind: body.kind,
      role: body.role,
      orgId: body.orgId,
      // orgName is the store's name (the sidebar, Home and the app developer default read it); organizationName is the organization's.
      orgName: body.org?.shopName ?? body.org?.name ?? body.orgId,
      ...(body.org?.shopName !== undefined ? { organizationName: body.org.name } : {}),
      currency: body.org?.currency ?? "USD",
      timezone: body.org?.timezone ?? "UTC",
      ...(body.onBehalfOf ? { onBehalfOf: body.onBehalfOf } : {}),
      ...(body.sharedToken !== undefined ? { sharedToken: body.sharedToken } : {}),
      ...(Array.isArray(body.scopes) ? { scopes: body.scopes.filter((x): x is string => typeof x === "string") } : {}),
    },
    keyExpiresAt: typeof body.expiresAt === "string" ? body.expiresAt : null,
  };
}

export type PendingApprovalInfo = {
  status: "pending_approval";
  requestId: string;
  level: number;
  reason: string;
  approvals: string;
};

export type EngineResult<T> =
  | {
      ok: true;
      status: number;
      data: T;
      pendingApproval: PendingApprovalInfo | null;
      governanceRequestId: string | null;
    }
  | {
      ok: false;
      status: number;
      error: string;
      retryAfter?: string;
      code?: string | undefined;
      /** Field errors identify which input the engine rejected and why. */
      userErrors?: { field: string[] | null; message: string; code?: string }[] | undefined;
      /** One-time replacement gift card code returned on a partial-refund refusal (409 when Stripe rejects its leg). */
      giftCardCode?: string | undefined;
      governanceRequestId: string | null;
    };

/** `approval`: the approval a person gave for this request, sent as x-archway-approval. */
type EngineRequest = { method?: string; body?: unknown; idempotencyKey?: string; accept?: string; signal?: AbortSignal; approval?: string };

/** Performs an authenticated server-side request against /admin/v1/orgs/:orgId{path}. */
export function engineOrgRequest(session: SessionData, path: string, init: EngineRequest = {}): Promise<Response> {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  const url = `${engineBaseUrl()}/admin/v1/orgs/${encodeURIComponent(session.principal.orgId)}${normalized}`;
  const headers: Record<string, string> = {
    authorization: `Bearer ${session.key}`,
    [ADMIN_SESSION_HEADER]: session.sid,
    accept: init.accept ?? "application/json",
  };
  const body = init.body instanceof FormData ? init.body : JSON.stringify(init.body);
  if (typeof body === "string") headers["content-type"] = "application/json";
  if (init.idempotencyKey) headers["idempotency-key"] = init.idempotencyKey;
  if (init.approval !== undefined) headers["x-archway-approval"] = init.approval;
  // CSV bodies stream to the browser and can outlive the engine's response deadline.
  const headersOnly = init.accept === "text/csv" ? new AbortController() : undefined;
  const timer = headersOnly && setTimeout(() => headersOnly.abort(), 30_000);
  const timeout = headersOnly?.signal ?? AbortSignal.timeout(30_000);
  return fetch(url, {
    method: init.method ?? "GET",
    headers,
    ...(body !== undefined ? { body } : {}),
    redirect: "error",
    signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    cache: "no-store",
  }).finally(() => clearTimeout(timer));
}

/** Whether the engine still accepts this session: `ended` after its sign-out, `unknown` when the engine did not answer as expected. */
export async function sessionState(session: SessionData): Promise<{ state: "live" | "ended" | "unknown"; timezone?: string }> {
  try {
    const res = await engineOrgRequest(session, "/session");
    if (res.status !== 204) return { state: res.status === 401 ? "ended" : "unknown" };
    const timezone = res.headers.get("X-Archway-Shop-Timezone")?.trim();
    return timezone ? { state: "live", timezone } : { state: "live" };
  } catch {
    return { state: "unknown" };
  }
}

/** Records the sign-out on the engine, so every copy of the cookie is refused. True when the session is ended there (it may have been already). */
export async function endSession(session: SessionData): Promise<boolean> {
  try {
    const res = await engineOrgRequest(session, "/session/sign-out", { method: "POST", body: { expiresAt: session.exp } });
    return res.status === 204 || res.status === 401;
  } catch {
    return false;
  }
}

export async function engineOrgFetch<T>(session: SessionData, path: string, init: EngineRequest = {}): Promise<EngineResult<T>> {
  let res: Response;
  try {
    res = await engineOrgRequest(session, path, init);
  } catch {
    return { ok: false, status: 503, error: "Commerce engine is unreachable.", governanceRequestId: null };
  }

  const governanceRequestId = res.headers.get("x-governance-request");
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;

  if (res.status === 202 && json && json.status === "pending_approval") {
    return {
      ok: true,
      status: 202,
      data: json as T,
      pendingApproval: json as unknown as PendingApprovalInfo,
      governanceRequestId,
    };
  }

  if (!res.ok) {
    const message =
      (typeof json?.error === "string" ? json.error : null) ??
      (typeof json?.message === "string" ? json.message : null) ??
      `Engine returned HTTP ${res.status}`;
    const code = typeof json?.code === "string" ? json.code : undefined;
    const userErrors = Array.isArray(json?.userErrors)
      ? (json.userErrors as { field?: unknown; message?: unknown; code?: unknown }[])
          .filter((u) => typeof u?.message === "string")
          .map((u) => ({
            field: Array.isArray(u.field) ? u.field.filter((f): f is string => typeof f === "string") : null,
            message: u.message as string,
            ...(typeof u.code === "string" ? { code: u.code } : {}),
          }))
      : undefined;
    const retryAfter = res.status === 429 && res.headers.get("retry-after");
    const giftCardCode = typeof json?.giftCardCode === "string" && json.giftCardCode ? json.giftCardCode : undefined;
    return { ok: false, status: res.status, error: message, code, ...(retryAfter ? { retryAfter } : {}), ...(userErrors ? { userErrors } : {}), ...(giftCardCode ? { giftCardCode } : {}), governanceRequestId };
  }

  return {
    ok: true,
    status: res.status,
    data: json as T,
    pendingApproval: null,
    governanceRequestId,
  };
}
