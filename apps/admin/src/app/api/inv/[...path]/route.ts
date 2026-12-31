import { privateRoute } from "../../../../lib/private-route.ts";
// The browser's way to the engine for the INV screens (inventory, transfers, purchase orders, locations). Same rules as /api/admin: the session
// cookie holds the staff key, writes must be same-origin, and only the listed prefixes pass. Unlike /api/admin it passes the engine's body through,
// so `userErrors` and a 202 approval body reach the screen.
import { readProxyJson } from "../../../../lib/request-body.ts";
import { NextResponse } from "next/server";
import { invFetch } from "../../../../lib/inv/engine.ts";
import { routeSession } from "../../../../lib/principal.ts";
import { isSameOriginRequest } from "../../../../lib/same-origin.ts";

const ALLOWED_PREFIXES = new Set(["inventory", "variants", "locations", "purchase-orders", "catalog"]);

async function proxy(request: Request, context: { params: Promise<{ path: string[] }> }) {
  const session = await routeSession();
  if (session instanceof Response) return session;
  if (request.method !== "GET" && request.method !== "HEAD" && !isSameOriginRequest(request)) {
    return NextResponse.json({ error: "Cross-site write refused." }, { status: 403 });
  }
  const { path } = await context.params;
  if (!path || path.length === 0 || path.some((seg) => !seg || seg === "." || seg === ".." || seg.includes("/"))) {
    return NextResponse.json({ error: "Invalid engine path." }, { status: 400 });
  }
  const first = path[0];
  if (!first || !ALLOWED_PREFIXES.has(first)) {
    return NextResponse.json({ error: "That area is not available here." }, { status: 403 });
  }
  const parsed = await readProxyJson(request);
  if (parsed instanceof Response) return parsed;
  const { body } = parsed;
  const enginePath = `/${path.map(encodeURIComponent).join("/")}${new URL(request.url).search}`;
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
export const GET = handle;
export const POST = handle;
export const PATCH = handle;
export const PUT = handle;
export const DELETE = handle;
