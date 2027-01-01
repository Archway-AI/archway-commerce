import { NextResponse } from "next/server";
import { engineBaseUrl } from "../../../../../lib/engine.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_FILE_RE = /^[0-9a-f-]{36}\.(png|jpg|webp|gif|avif|mp4|webm|glb|usdz)$/;

/** Proxies locally-stored media bytes from the engine under same-origin `/api/media/...` so strict CSP `'self'` sources stay intact. A video player asks for byte ranges. */
export async function GET(
  request: Request,
  context: { params: Promise<{ orgId: string; filename: string }> },
) {
  const { orgId, filename } = await context.params;
  if (!UUID_RE.test(orgId) || !SAFE_FILE_RE.test(filename)) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const range = request.headers.get("range");
  let upstream: Response;
  try {
    upstream = await fetch(`${engineBaseUrl()}/media/${encodeURIComponent(orgId)}/${encodeURIComponent(filename)}`, {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: range ? { range } : {},
    });
  } catch {
    return NextResponse.json({ error: "Commerce engine is unreachable." }, { status: 503 });
  }
  if (upstream.status === 416) {
    return new Response(null, { status: 416, headers: { "content-range": upstream.headers.get("content-range") ?? "bytes */*" } });
  }
  if (!upstream.ok) {
    return NextResponse.json({ error: "Not found" }, { status: upstream.status });
  }
  const contentRange = upstream.headers.get("content-range");
  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      "content-type": upstream.headers.get("content-type") ?? "application/octet-stream",
      "cache-control": "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "accept-ranges": "bytes",
      ...(contentRange ? { "content-range": contentRange } : {}),
    },
  });
}
