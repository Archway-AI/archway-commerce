import { NextResponse } from "next/server";
import { engineBaseUrl } from "../../../../../lib/engine.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_FILE_RE = /^[0-9a-f-]{36}\.(png|jpg|webp|gif|avif)$/;

/** Proxies locally-stored media bytes from the engine under same-origin `/api/media/...` so strict CSP `img-src 'self'` stays intact. */
export async function GET(
  _request: Request,
  context: { params: Promise<{ orgId: string; filename: string }> },
) {
  const { orgId, filename } = await context.params;
  if (!UUID_RE.test(orgId) || !SAFE_FILE_RE.test(filename)) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const upstream = await fetch(`${engineBaseUrl()}/media/${encodeURIComponent(orgId)}/${encodeURIComponent(filename)}`, {
    cache: "no-store",
  });
  if (!upstream.ok) {
    return NextResponse.json({ error: "Not found" }, { status: upstream.status });
  }
  const bytes = await upstream.arrayBuffer();
  return new Response(bytes, {
    status: 200,
    headers: {
      "content-type": upstream.headers.get("content-type") ?? "application/octet-stream",
      "cache-control": "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
    },
  });
}
