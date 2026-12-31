import { NextResponse } from "next/server";
import { engineBaseUrl } from "../../../../../../lib/engine.ts";

const FOLDER_RE = /^[a-z0-9_-]{1,80}$/;
const SLUG_RE = /^[a-z0-9_-]+\.(?:svg|jpg|png|webp)$/;

/** Proxies built-in deterministic demo placeholder SVGs under same-origin `/api/media/demo/...` so strict CSP `'self'` sources stay intact on local HTTP quickstarts. */
export async function GET(
  _request: Request,
  context: { params: Promise<{ folder: string; slug: string }> },
) {
  const { folder, slug } = await context.params;
  if (!FOLDER_RE.test(folder) || slug.length > 80 || !SLUG_RE.test(slug)) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const upstream = await fetch(`${engineBaseUrl()}/media/demo/${encodeURIComponent(folder)}/${encodeURIComponent(slug)}`, {
    cache: "no-store",
  });
  if (!upstream.ok) {
    return NextResponse.json({ error: "Not found" }, { status: upstream.status });
  }
  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      "content-type": upstream.headers.get("content-type") ?? "image/svg+xml; charset=utf-8",
      "cache-control": "public, max-age=86400, immutable",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    },
  });
}
