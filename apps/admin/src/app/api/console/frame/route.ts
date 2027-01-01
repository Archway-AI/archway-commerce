import { fetchConsoleFrame } from "@archwayai/console-kit/frame-client";
import { NextResponse, type NextRequest } from "next/server";
import { consoleLoginSettings } from "../../../../lib/console-login.ts";
import { routeSession } from "../../../../lib/principal.ts";
import { privateRoute } from "../../../../lib/private-route.ts";
import { CONSOLE_TOKEN_COOKIE, unsealConsoleToken } from "../../../../lib/session.ts";

/**
 * What Console knows for the shared menu, asked as the signed-in person. The token goes only to the configured issuer. `frame` is null without
 * Console, for a person who came in with a staff key, and when Console gives no usable answer. Nothing here decides what a person may do.
 */
export const GET = privateRoute(async (request: NextRequest) => {
  const session = await routeSession();
  if (session instanceof Response) return session;
  const token = session.principal.via === "console" ? unsealConsoleToken(request.cookies.get(CONSOLE_TOKEN_COOKIE)?.value, session) : null;
  let consoleUrl: string | null = null;
  try {
    consoleUrl = consoleLoginSettings()?.config.issuer ?? null;
  } catch {
    // Settings that are not usable are reported where a person signs in.
  }
  const frame = token && consoleUrl
    ? await fetchConsoleFrame({ consoleUrl, accessToken: token, allowLoopbackHttp: process.env.NODE_ENV !== "production" })
    : null;
  return NextResponse.json({ frame, consoleUrl: frame ? consoleUrl : null }, { headers: { vary: "cookie" } });
});
