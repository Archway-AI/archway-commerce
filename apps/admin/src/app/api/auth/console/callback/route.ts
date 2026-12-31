import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import {
  consoleLoginSettings,
  consoleSignInErrorPath,
  consoleTokenCookie,
  loginHeaders,
  transactionCookie,
  type ConsoleSignInError,
} from "../../../../../lib/console-login.ts";
import { commerceRole, verifyConsoleAccessToken, type ConsoleAuthResult } from "../../../../../lib/console-oidc.ts";
import { engineBaseUrl } from "../../../../../lib/engine.ts";
import { consoleKeySource } from "../../../../../lib/principal.ts";
import { sealConsoleToken, sealSession, sessionCookieOptions, unsealConsoleTransaction, unsealSession, type Principal } from "../../../../../lib/session.ts";

function reply(status: number, body: string | null, headers: Record<string, string> = {}) {
  const response = new NextResponse(body, { status, headers: { ...loginHeaders, ...headers } });
  response.cookies.set({ ...transactionCookie, value: "", maxAge: 0 });
  return response;
}

function redirectError(code: ConsoleSignInError) {
  return reply(303, null, { location: consoleSignInErrorPath(code) });
}

function classifyVerificationFailure(result: Extract<ConsoleAuthResult, { ok: false }>): ConsoleSignInError {
  if (result.reason === "store_required") return "store_required";
  if (result.status === 503) return "unavailable";
  if (result.status === 403) {
    if (result.error.includes("not bound")) return "store_unbound";
    if (result.error.includes("owner or admin") || result.error.includes("Only a person")) return "role_required";
  }
  return "failed";
}

/** These say nothing about the person or the store, so the session they have stays. */
const KEEPS_SESSION = new Set<ConsoleSignInError>(["expired", "unavailable", "rate_limited"]);

/** Browsers drop a cookie over 4 KB, name and attributes included. */
const MAX_TOKEN_COOKIE = 3_800;

function formEncode(value: string): string {
  return new URLSearchParams({ v: value }).toString().slice(2);
}

export async function GET(request: NextRequest) {
  if (process.env.CONSOLE_OIDC_ENABLED !== "true") return new NextResponse(null, { status: 404, headers: loginHeaders });
  const tx = unsealConsoleTransaction(request.cookies.get(transactionCookie.name)?.value);
  const params = request.nextUrl.searchParams;
  const state = Buffer.from(params.get("state") ?? "");
  const stateValid = Boolean(
    tx &&
    params.getAll("state").length === 1 &&
    state.length === Buffer.byteLength(tx.state) &&
    timingSafeEqual(state, Buffer.from(tx.state)),
  );
  if (!tx || !stateValid) {
    return redirectError("expired");
  }
  const refuse = (code: ConsoleSignInError) => {
    const response = redirectError(code);
    // The person asked for another store, so nothing may lead back to the one they came from.
    if (tx.storeId && !KEEPS_SESSION.has(code)) {
      response.cookies.set({ ...sessionCookieOptions(0), value: "" });
      response.cookies.set({ ...consoleTokenCookie, value: "", maxAge: 0 });
    }
    return response;
  };
  if (params.has("error")) {
    const error = params.get("error") ?? "";
    if (error === "server_error" || error === "temporarily_unavailable") return refuse("unavailable");
    return refuse(error === "access_denied" ? "cancelled" : "failed");
  }
  const code = params.get("code");
  if (!code || params.getAll("code").length !== 1) {
    return refuse("expired");
  }

  try {
    const login = consoleLoginSettings();
    if (!login) return refuse("unavailable");
    const { config, clientId, clientSecret, redirectUri } = login;
    const tokenResponse = await fetch(`${config.issuer}/api/auth/oauth2/token`, {
      method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: {
        accept: "application/json",
        ...(clientSecret ? { authorization: `Basic ${Buffer.from(formEncode(clientId) + ":" + formEncode(clientSecret)).toString("base64")}` } : {}),
      },
      body: new URLSearchParams({
        grant_type: "authorization_code", code, code_verifier: tx.verifier, redirect_uri: redirectUri, ...(clientSecret ? {} : { client_id: clientId }),
      }),
    });
    if (tokenResponse.status === 429) return refuse("rate_limited");
    if (!tokenResponse.ok) return refuse(tokenResponse.status >= 500 ? "unavailable" : "failed");
    const { access_token: token } = await tokenResponse.json() as { access_token?: unknown };
    if (typeof token !== "string") return refuse("failed");
    const verified = await verifyConsoleAccessToken(token, config, consoleKeySource(config.jwksUrl));
    if (!verified.ok) {
      const failure = classifyVerificationFailure(verified);
      return refuse(failure === "store_required" && tx.storeId ? "store_refused" : failure);
    }
    if (tx.storeId && verified.identity.storeId.toLowerCase() !== tx.storeId) return refuse("store_refused");
    if (verified.expiresAt * 1000 <= Date.now()) return refuse("failed");

    const exchange = await fetch(`${engineBaseUrl()}/admin/v1/session/console-exchange`, {
      method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    });
    if (exchange.status !== 200) {
      if (exchange.status === 429) return refuse("rate_limited");
      if (exchange.status === 403) return refuse("store_unbound");
      if (exchange.status === 401) return refuse("failed");
      return refuse("unavailable");
    }
    const { key, keyExpiresAt, principal } = await exchange.json() as { key: string; keyExpiresAt: string; principal: Principal };
    const now = Date.now();
    const exp = Math.min(Date.parse(keyExpiresAt), verified.expiresAt * 1000, now + 3_600_000);
    const expectedRole = commerceRole(verified.identity);
    if (typeof key !== "string" || !key || !Number.isFinite(exp) || exp <= now ||
        !(typeof principal?.id === "string" && principal.id.length > 0 && typeof principal?.orgId === "string" && principal.orgId.length > 0) ||
        principal.kind !== "person" || principal.role !== expectedRole) {
      return refuse("unavailable");
    }
    const rawPrincipalName = typeof principal.name === "string" ? principal.name.trim() : "";
    const resolvedName =
      rawPrincipalName && rawPrincipalName !== verified.identity.subject
        ? rawPrincipalName
        : (verified.identity.name?.trim() || verified.identity.email?.trim() || rawPrincipalName || "Console user");
    const email = verified.identity.email?.trim();
    const value = sealSession({
      key,
      principal: { ...principal, name: resolvedName, ...(email ? { email } : {}), via: "console", consoleStoreId: verified.identity.storeId },
    }, now, undefined, exp);
    const response = reply(303, null, { location: tx.returnTo });
    const maxAge = Math.floor((exp - now) / 1000);
    response.cookies.set({ ...sessionCookieOptions(maxAge), value });
    // The sign-in works without this one. Only the shared menu then has no answer from Console.
    const session = unsealSession(value, now);
    const kept = session ? sealConsoleToken(token, session) : "";
    if (kept && kept.length <= MAX_TOKEN_COOKIE) response.cookies.set({ ...consoleTokenCookie, value: kept, maxAge });
    else response.cookies.set({ ...consoleTokenCookie, value: "", maxAge: 0 });
    return response;
  } catch {
    return refuse("unavailable");
  }
}
