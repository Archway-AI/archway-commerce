import { NextResponse, type NextRequest } from "next/server";
import { loginHeaders, namedStoreRedirect } from "./lib/console-login.ts";
import { buildEnforcedCsp } from "./lib/csp.ts";
import { SESSION_COOKIE_NAME, unsealSession } from "./lib/session.ts";
import { unknownSettingsSection } from "./lib/settings-sections.ts";

export function proxy(request: NextRequest) {
  if (request.method === "GET" && !request.nextUrl.pathname.startsWith("/api/") && request.nextUrl.searchParams.has("store_id")) {
    const target = namedStoreRedirect(new URL(request.url), unsealSession(request.cookies.get(SESSION_COOKIE_NAME)?.value));
    if (target) return NextResponse.redirect(target, { status: 303, headers: loginHeaders });
  }

  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
  const policy = buildEnforcedCsp({ nonce, dev: process.env.NODE_ENV === "development" });
  const headers = new Headers(request.headers);
  // The layout reads x-nonce. Next extracts the nonce for its own scripts from the request CSP.
  headers.set("x-nonce", nonce);
  headers.set("Content-Security-Policy", policy);

  // Rewrite before streaming starts so an unknown settings section returns a real 404.
  const { pathname, searchParams } = request.nextUrl;
  const response = pathname === "/settings" && unknownSettingsSection(searchParams)
    ? NextResponse.rewrite(new URL("/_not-found", request.url), { request: { headers } })
    : NextResponse.next({ request: { headers } });
  response.headers.set("Content-Security-Policy", policy);
  return response;
}

export const config = {
  matcher: "/((?!_next/static/|_next/image(?:/|$)|api/packing-slips(?:/|$)|favicon\\.ico$|icon\\.svg$).*)",
};
