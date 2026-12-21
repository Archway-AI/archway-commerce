import { NextResponse, type NextRequest } from "next/server";
import { buildEnforcedCsp } from "./lib/csp.ts";
import { unknownSettingsSection } from "./lib/settings-sections.ts";

export function proxy(request: NextRequest) {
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
