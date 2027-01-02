import { privateRoute } from "../private-route.ts";
// The browser's way to the engine for the catalog parts of the INV screens (a collection's rules, membership and order; a product's duplicate, variants
// and metafields). It has the same rules as the proxy in app/api/inv/[...path]: the session cookie holds the staff key, a write must be same-origin, and
// the engine's body goes through untouched so `userErrors` and a 202 approval body reach the screen. Each route file under app/api/inv/<area>/ passes
// its own area name here, so only that area is reachable through it.
import { readProxyJson } from "../request-body.ts";
import { NextResponse } from "next/server";
import { routeSession } from "../principal.ts";
import { isSameOriginRequest } from "../same-origin.ts";
import { invFetch } from "./engine.ts";

// A route with no dynamic segment (app/api/inv/metafields/route.ts) gets no params at all.
type Context = { params?: Promise<{ path?: string[] }> };

export function catalogProxy(area: string) {
  async function proxy(request: Request, context: Context) {
    const session = await routeSession();
    if (session instanceof Response) return session;
    if (request.method !== "GET" && request.method !== "HEAD" && !isSameOriginRequest(request)) {
      return NextResponse.json({ error: "Cross-site write refused." }, { status: 403 });
    }
    const { path = [] } = (await context.params) ?? {};
    if (path.some((seg) => !seg || seg === "." || seg === ".." || seg.includes("/"))) {
      return NextResponse.json({ error: "Invalid engine path." }, { status: 400 });
    }
    const parsed = await readProxyJson(request);
    if (parsed instanceof Response) return parsed;
    const { body } = parsed;
    const enginePath = `/${[area, ...path].map(encodeURIComponent).join("/")}${new URL(request.url).search}`;
    const idempotencyKey = request.headers.get("idempotency-key") ?? undefined;
    const result = await invFetch<unknown>(session, enginePath, {
      method: request.method,
      ...(body !== undefined ? { body } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
    if (!result.ok) return NextResponse.json(result.body ?? { error: `Request failed (${result.status})` }, { status: result.status });
    return NextResponse.json(result.data, { status: result.status });
  }
  const handle = privateRoute(proxy);
  return { GET: handle, POST: handle, PATCH: handle, PUT: handle, DELETE: handle };
}
