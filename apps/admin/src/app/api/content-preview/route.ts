import { readProxyJson } from "../../../lib/request-body.ts";
import { privateRoute } from "../../../lib/private-route.ts";
import { NextResponse } from "next/server";
import { engineBaseUrl, engineOrgFetch } from "../../../lib/engine.ts";
import { routeSession } from "../../../lib/principal.ts";
import { isSameOriginRequest } from "../../../lib/same-origin.ts";

export const POST = privateRoute(async (request: Request) => {
  const session = await routeSession("Sign in to preview content.");
  if (session instanceof Response) return session;
  if (!isSameOriginRequest(request)) return NextResponse.json({ error: "Cross-site request refused." }, { status: 403 });
  const parsed = await readProxyJson(request);
  if (parsed instanceof Response) return parsed;
  const input = parsed.body as { kind?: unknown; id?: unknown } | null;
  if (typeof input?.kind !== "string" || !["article", "page", "blog"].includes(input.kind) || typeof input.id !== "string") {
    return NextResponse.json({ error: "Choose a page, blog, or blog post." }, { status: 400 });
  }
  const result = await engineOrgFetch<{ token: string }>(session, "/content/preview", {
    method: "POST", body: { kind: input.kind, id: input.id },
  });
  if (!result.ok || result.pendingApproval) {
    return NextResponse.json({ error: result.ok ? "Needs approval from an owner." : "Could not open preview." }, { status: result.ok ? 403 : result.status });
  }
  const url = new URL(`${engineBaseUrl()}/content/preview/${encodeURIComponent(session.principal.orgId)}`);
  url.searchParams.set("token", result.data.token);
  let response: Response;
  try {
    response = await fetch(url, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15_000) });
  } catch {
    return NextResponse.json({ error: "Commerce engine is unreachable." }, { status: 503 });
  }
  return NextResponse.json(response.ok ? await response.json() : { error: "Preview expired. Try again." }, {
    status: response.status,
  });
});
