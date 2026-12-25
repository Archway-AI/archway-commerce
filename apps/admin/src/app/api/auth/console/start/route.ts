import { createHash, randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { consoleLoginSettings, loginHeaders, namedStore, returnPath, transactionCookie } from "../../../../../lib/console-login.ts";
import { sealConsoleTransaction } from "../../../../../lib/session.ts";

export async function GET(request: Request) {
  if (process.env.CONSOLE_OIDC_ENABLED !== "true") return new NextResponse(null, { status: 404, headers: loginHeaders });
  try {
    const login = consoleLoginSettings();
    if (!login) return new NextResponse("Console sign-in is unavailable.", { status: 503, headers: loginHeaders });
    const { config, clientId, redirectUri } = login;
    const asked = new URL(request.url).searchParams;
    const returnTo = returnPath(asked.get("returnTo") ?? "/", redirectUri);
    if (!returnTo) return new NextResponse("Invalid return path.", { status: 400, headers: loginHeaders });

    const storeId = namedStore(asked) ?? undefined;
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const authorize = new URL("/api/auth/oauth2/authorize", config.issuer);
    authorize.search = new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: redirectUri, scope: "profile",
      resource: config.audience, code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256", state, ...(storeId ? { store_id: storeId } : {}),
    }).toString();

    const response = NextResponse.redirect(authorize, { status: 302, headers: loginHeaders });
    const exp = Date.now() + transactionCookie.maxAge * 1000;
    response.cookies.set({ ...transactionCookie, value: sealConsoleTransaction({ state, verifier, returnTo, exp, storeId }) });
    return response;
  } catch {
    return new NextResponse("Console sign-in is unavailable.", { status: 503, headers: loginHeaders });
  }
}
