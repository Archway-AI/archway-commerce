import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { NextResponse } from "next/server";
import { cache } from "react";
import { consoleLoginSettings } from "./console-login.ts";
import { authenticateConsoleRequest, consoleOidcSettings, jwksKeySource, type ConsoleIdentity, type KeySource } from "./console-oidc.ts";
import { sessionState } from "./engine.ts";
import { SESSION_COOKIE_NAME, unsealSession, type Principal, type SessionData } from "./session.ts";

/** The engine could not say whether this session was signed out, so it is not trusted for this request. */
export class SessionCheckUnavailable extends Error {
  constructor() {
    super("Could not confirm that this Admin session is still signed in: the commerce engine did not answer. Try again in a moment.");
    this.name = "SessionCheckUnavailable";
  }
}

/**
 * Single seam for obtaining the signed-in principal.
 * In standalone mode this reads the encrypted HttpOnly session cookie.
 * In Base mode later, the cockpit host supplies the signed-in principal here.
 */
export async function getPrincipal(): Promise<Principal | null> {
  const session = await getServerSession();
  return session?.principal ?? null;
}

/**
 * Server-only: reads and validates the encrypted session cookie without hitting the engine.
 * Only safe when the caller will immediately forward the session to the engine (which enforces revocation on every request).
 */
export const getLocalSession = cache(async (): Promise<SessionData | null> => {
  const store = await cookies();
  return unsealSession(store.get(SESSION_COOKIE_NAME)?.value);
});

/**
 * Server-only: reads both principal metadata and the staff key for engine API calls. Never pass `key` to client components.
 * A cookie is only a session while the engine has no record of its sign-out: null once it was signed out, and SessionCheckUnavailable when the
 * engine cannot be asked. Checked once per render.
 */
export const getServerSession = cache(async (): Promise<SessionData | null> => {
  const session = await getLocalSession();
  if (!session) return null;
  const { state, timezone } = await sessionState(session);
  if (state === "unknown") throw new SessionCheckUnavailable();
  if (state !== "live") return null;
  return timezone ? { ...session, principal: { ...session.principal, timezone } } : session;
});

/** Server-only guard for authenticated admin pages; auto-starts Console OIDC when enabled, else redirects to /sign-in. */
export async function requireServerSession(): Promise<SessionData> {
  let session: SessionData | null;
  try {
    session = await getServerSession();
  } catch (error) {
    if (error instanceof SessionCheckUnavailable) redirect("/sign-in?session=unconfirmed");
    throw error;
  }
  if (!session) {
    let consoleLogin: ReturnType<typeof consoleLoginSettings> = null;
    try {
      consoleLogin = consoleLoginSettings();
    } catch {
      // Misconfigured Console OIDC falls back to the standalone sign-in screen.
    }
    redirect(consoleLogin ? "/api/auth/console/start" : "/sign-in");
  }
  return session;
}

/**
 * For route handlers: the session, or the answer to send instead (401 when signed out, 503 when the session cannot be checked).
 * Pass `{ verifyUpstream: true }` when the handler immediately forwards the request to the engine (which validates key + revocation itself),
 * avoiding a duplicate GET /session round-trip on every proxy call.
 */
export async function routeSession(
  signedOutMessage = "Not signed in.",
  opts?: { verifyUpstream?: boolean },
): Promise<SessionData | NextResponse> {
  if (opts?.verifyUpstream) {
    return (await getLocalSession()) ?? NextResponse.json({ error: signedOutMessage }, { status: 401 });
  }
  try {
    return (await getServerSession()) ?? NextResponse.json({ error: signedOutMessage }, { status: 401 });
  } catch (error) {
    if (error instanceof SessionCheckUnavailable) return NextResponse.json({ error: error.message }, { status: 503 });
    throw error;
  }
}

let consoleKeys: { url: string; source: KeySource } | null = null;

export function consoleKeySource(url: string): KeySource {
  if (consoleKeys?.url !== url) consoleKeys = { url, source: jwksKeySource(url) };
  return consoleKeys.source;
}

/**
 * Console Phase 3 OIDC (dark launch). Returns null while CONSOLE_OIDC_ENABLED is not exactly "true", and the caller keeps its cookie session as
 * before. When enabled, the request's Console bearer token alone decides: the verified identity bound to one store, or the 401, 403 or 503 to send.
 * It never falls back to the cookie session, a default store, or org_id / store_id hints in the query string or headers.
 * Direct bearer routes require an explicit CONSOLE_OIDC_STORE_BINDINGS_JSON allowlist and answer 503 without one. Only browser sign-in leaves the
 * store binding to the engine's console-exchange.
 */
export async function consoleRoutePrincipal(req: Request, env: NodeJS.ProcessEnv = process.env, keys?: KeySource): Promise<ConsoleIdentity | NextResponse | null> {
  const settings = consoleOidcSettings(env);
  if (!settings.enabled) return null;
  const { config } = settings;
  if (config.bindings === null) {
    return NextResponse.json({ error: "Direct Console bearer authentication requires CONSOLE_OIDC_STORE_BINDINGS_JSON." }, { status: 503 });
  }
  const result = await authenticateConsoleRequest(req, config, keys ?? consoleKeySource(config.jwksUrl));
  if (result.ok) return result.identity;
  return NextResponse.json({ error: result.error }, {
    status: result.status,
    ...(result.status === 401 ? { headers: { "www-authenticate": 'Bearer error="invalid_token"' } } : {}),
  });
}
