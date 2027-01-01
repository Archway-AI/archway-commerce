import { privateRoute } from "../../../../lib/private-route.ts";
import { readBoundedBody, SIGN_IN_LIMIT } from "../../../../lib/request-body.ts";
import { NextResponse } from "next/server";
import { consoleTokenCookie } from "../../../../lib/console-login.ts";
import { verifyStaffKey } from "../../../../lib/engine.ts";
import { isSameOriginRequest } from "../../../../lib/same-origin.ts";
import { sealSession, sessionCookieOptions, sessionEnd } from "../../../../lib/session.ts";
import { signInClient, signInFailures } from "../../../../lib/sign-in-limit.ts";

export const POST = privateRoute(async (request: Request) => {
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "Cross-site sign-in refused." }, { status: 403 });
  }
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return NextResponse.json({ error: "Request body must use application/json." }, { status: 415 });
  }

  let body: { key?: unknown; orgId?: unknown } | null = null;
  try {
    const bytes = await readBoundedBody(request, SIGN_IN_LIMIT);
    if (bytes instanceof Response) return bytes;
    body = JSON.parse(new TextDecoder().decode(bytes)) as { key?: unknown; orgId?: unknown };
  } catch {
    return NextResponse.json({ error: "Request body must be JSON." }, { status: 400 });
  }

  const key = typeof body?.key === "string" ? body.key.trim() : "";
  const orgId = typeof body?.orgId === "string" ? body.orgId.trim() : undefined;

  const client = signInClient(request);
  const wait = signInFailures.retryAfterSeconds(client);
  if (wait) {
    return NextResponse.json({ error: "Too many sign-in attempts failed. Wait a few minutes and try again." }, { status: 429, headers: { "Retry-After": String(wait) } });
  }

  const verified = await verifyStaffKey(key, orgId);
  if (!verified.ok) {
    // A key the engine refused counts; an engine that is down or a missing key does not.
    if (verified.status === 401 || verified.status === 403) signInFailures.fail(client);
    const error =
      verified.status === 429 && (!verified.error || verified.error === "too_many_requests")
        ? "Too many sign-in attempts. Wait a moment and try again."
        : verified.error;
    return NextResponse.json(
      { error },
      { status: verified.status, ...(verified.retryAfter ? { headers: { "Retry-After": verified.retryAfter } } : {}) },
    );
  }
  if (client) signInFailures.clear(client);

  // The session ends when the key does, if that is before the usual 12 hours.
  const now = Date.now();
  const exp = sessionEnd(now, verified.keyExpiresAt);
  const sealed = sealSession({ key, principal: verified.principal }, now, undefined, exp);
  const response = NextResponse.json({ principal: verified.principal }, { status: 200 });
  response.cookies.set({ ...sessionCookieOptions(Math.max(0, Math.floor((exp - now) / 1000))), value: sealed });
  response.cookies.set({ ...consoleTokenCookie, value: "", maxAge: 0 });
  return response;
});
