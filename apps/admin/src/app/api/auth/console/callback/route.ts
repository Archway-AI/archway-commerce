import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { consoleLoginSettings, loginHeaders, transactionCookie } from "../../../../../lib/console-login.ts";
import { commerceRole, verifyConsoleAccessToken } from "../../../../../lib/console-oidc.ts";
import { engineBaseUrl } from "../../../../../lib/engine.ts";
import { consoleKeySource } from "../../../../../lib/principal.ts";
import { sealSession, sessionCookieOptions, unsealConsoleTransaction, type Principal } from "../../../../../lib/session.ts";

function reply(status: number, body: string | null, headers: Record<string, string> = {}) {
  const response = new NextResponse(body, { status, headers: { ...loginHeaders, ...headers } });
  response.cookies.set({ ...transactionCookie, value: "", maxAge: 0 });
  return response;
}

function formEncode(value: string): string {
  return new URLSearchParams({ v: value }).toString().slice(2);
}

export async function GET(request: NextRequest) {
  if (process.env.CONSOLE_OIDC_ENABLED !== "true") return new NextResponse(null, { status: 404, headers: loginHeaders });
  const tx = unsealConsoleTransaction(request.cookies.get(transactionCookie.name)?.value);
  const params = request.nextUrl.searchParams;
  const state = Buffer.from(params.get("state") ?? "");
  const code = params.get("code");
  if (!tx || state.length !== Buffer.byteLength(tx.state) || !timingSafeEqual(state, Buffer.from(tx.state)) ||
      params.getAll("state").length !== 1 || !code || params.getAll("code").length !== 1 || params.has("error")) {
    return reply(400, "This sign-in is invalid or expired. Start again.");
  }

  try {
    const login = consoleLoginSettings();
    if (!login) return reply(503, "Console sign-in is unavailable.");
    const { config, clientId, clientSecret, redirectUri } = login;
    const basic = Buffer.from(formEncode(clientId) + ":" + formEncode(clientSecret)).toString("base64");
    const tokenResponse = await fetch(`${config.issuer}/api/auth/oauth2/token`, {
      method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Basic ${basic}`, accept: "application/json" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: tx.verifier, redirect_uri: redirectUri }),
    });
    if (!tokenResponse.ok) return reply(tokenResponse.status >= 500 ? 503 : 401, "Console did not complete sign-in.");
    const { access_token: token } = await tokenResponse.json() as { access_token?: unknown };
    if (typeof token !== "string") return reply(401, "Console returned no access token.");
    const verified = await verifyConsoleAccessToken(token, config, consoleKeySource(config.jwksUrl));
    if (!verified.ok) {
      if (verified.reason === "store_required") {
        const stores = `${config.issuer}/stores?app=commerce-admin`.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
        return reply(403, `<p>Choose a store to continue. <a href="${stores}">Select a store in Console</a></p>`, { "content-type": "text/html; charset=utf-8" });
      }
      return reply(verified.status, verified.error);
    }
    if (verified.expiresAt * 1000 <= Date.now()) return reply(401, "Console sign-in expired.");

    const exchange = await fetch(`${engineBaseUrl()}/admin/v1/session/console-exchange`, {
      method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    });
    if (exchange.status !== 200) return reply([401, 403, 429].includes(exchange.status) ? exchange.status : 503, "Could not open this store.");
    const { key, keyExpiresAt, principal } = await exchange.json() as { key: string; keyExpiresAt: string; principal: Principal };
    const now = Date.now();
    const exp = Math.min(Date.parse(keyExpiresAt), verified.expiresAt * 1000, now + 3_600_000);
    const expectedRole = commerceRole(verified.identity);
    if (typeof key !== "string" || !key || !Number.isFinite(exp) || exp <= now ||
        !(typeof principal?.id === "string" && principal.id.length > 0 && typeof principal?.orgId === "string" && principal.orgId.length > 0) ||
        principal.kind !== "person" || principal.role !== expectedRole) {
      return reply(503, "Could not confirm the store session.");
    }
    const value = sealSession({ key, principal: { ...principal, via: "console" } }, now, undefined, exp);
    const response = reply(303, null, { location: tx.returnTo });
    response.cookies.set({ ...sessionCookieOptions(Math.floor((exp - now) / 1000)), value });
    return response;
  } catch {
    return reply(503, "Console sign-in is unavailable.");
  }
}
