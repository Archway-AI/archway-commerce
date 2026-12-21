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
  return { session } as const;
}

export async function POST(request: Request) {
  const g = await guard(request);
  if ("error" in g) return g.error;
  const body = (await request.json().catch(() => null)) as { resource?: string; name?: string; query?: string } | null;
  if (!body?.resource || !RESOURCE.test(body.resource)) return NextResponse.json({ error: "Unknown list." }, { status: 400 });
  const { resource, name, query } = body;
  const done = await changeViews(g.session, resource, (existing) => addView(existing, name ?? "", query ?? "", crypto.randomUUID()));
  return done.ok ? NextResponse.json({ views: done.views }) : NextResponse.json({ error: done.error }, { status: done.status });
}

export async function DELETE(request: Request) {
  const g = await guard(request);
  if ("error" in g) return g.error;
  const body = (await request.json().catch(() => null)) as { resource?: string; id?: string } | null;
  if (!body?.resource || !RESOURCE.test(body.resource) || !body.id) return NextResponse.json({ error: "Unknown view." }, { status: 400 });
  const { resource, id } = body;
  const done = await changeViews(g.session, resource, (existing) => ({ ok: true, views: existing.filter((v) => v.id !== id) }));
  return done.ok ? NextResponse.json({ views: done.views }) : NextResponse.json({ error: done.error }, { status: done.status });
}
