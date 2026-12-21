import { NextResponse, type NextRequest } from "next/server";
import { endSession } from "../../../../lib/engine.ts";
import { isSameOriginRequest } from "../../../../lib/same-origin.ts";
import { SESSION_COOKIE_NAME, sessionCookieOptions, unsealSession } from "../../../../lib/session.ts";

/** Ends the session on the engine, so every copy of the cookie is refused, then clears the cookie here. When the engine cannot record it, says so. */
export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "Cross-site sign-out refused." }, { status: 403 });
  }
  const session = unsealSession(request.cookies.get(SESSION_COOKIE_NAME)?.value);
  const recorded = session ? await endSession(session) : true;
  const response = new NextResponse(null, { status: 303, headers: { location: recorded ? "/sign-in" : "/sign-in?signout=incomplete" } });
  response.cookies.set({ ...sessionCookieOptions(0), value: "" });
  return response;
}
