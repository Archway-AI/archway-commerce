import { readProxyJson } from "../../../lib/request-body.ts";
import { privateRoute } from "../../../lib/private-route.ts";
import { NextResponse } from "next/server";
import { addView } from "../../../lib/index-query.ts";
import { routeSession } from "../../../lib/principal.ts";
import { isSameOriginRequest } from "../../../lib/same-origin.ts";
import { changeViews } from "../../../lib/views.ts";

const RESOURCE = /^[a-z][a-z0-9-]{0,31}$/;

async function guard(request: Request) {
  const session = await routeSession();
  if (session instanceof Response) return { error: session } as const;
  if (!isSameOriginRequest(request)) {
    return { error: NextResponse.json({ error: "Cross-site write refused." }, { status: 403 }) } as const;
  }
  const parsed = await readProxyJson(request);
  if (parsed instanceof Response) return { error: parsed } as const;
  const body = parsed.body as { resource?: unknown; name?: unknown; query?: unknown; id?: unknown } | null;
  if (typeof body?.resource !== "string" || !RESOURCE.test(body.resource)) {
    return { error: NextResponse.json({ error: "Unknown list." }, { status: 400 }) } as const;
  }
  return { session, resource: body.resource, body } as const;
}

export const POST = privateRoute(async (request: Request) => {
  const g = await guard(request);
  if ("error" in g) return g.error;
  const { name, query } = g.body;
  if (typeof name !== "string" || typeof query !== "string") {
    return NextResponse.json({ error: "Provide a view name and query." }, { status: 400 });
  }
  const done = await changeViews(g.session, g.resource, (existing) => addView(existing, name, query, crypto.randomUUID()));
  return done.ok ? NextResponse.json({ views: done.views }) : NextResponse.json({ error: done.error }, { status: done.status });
});

export const DELETE = privateRoute(async (request: Request) => {
  const g = await guard(request);
  if ("error" in g) return g.error;
  const { id } = g.body;
  if (typeof id !== "string" || !id) return NextResponse.json({ error: "Unknown view." }, { status: 400 });
  const done = await changeViews(g.session, g.resource, (existing) => ({ ok: true, views: existing.filter((v) => v.id !== id) }));
  return done.ok ? NextResponse.json({ views: done.views }) : NextResponse.json({ error: done.error }, { status: done.status });
});
