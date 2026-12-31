import { DIGITAL_UPLOAD_LIMIT, readBoundedBody, readProxyJson, UPLOAD_LIMIT } from "../../../../lib/request-body.ts";
import { NextResponse } from "next/server";
import { engineOrgFetch, engineOrgRequest } from "../../../../lib/engine.ts";
import { routeSession } from "../../../../lib/principal.ts";
import { proxyPathProblem } from "../../../../lib/proxy-prefixes.ts";
import { isSameOriginRequest } from "../../../../lib/same-origin.ts";

async function handle(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
) {
  const session = await routeSession("Not signed in.", { verifyUpstream: true });
  if (session instanceof Response) return session;

  if (request.method !== "GET" && request.method !== "HEAD" && !isSameOriginRequest(request)) {
    return NextResponse.json({ error: "Cross-site write refused." }, { status: 403 });
  }

  const { path } = await context.params;
  const problem = proxyPathProblem(path, request.method, session.principal.role);
  if (problem) {
    return NextResponse.json({ error: problem.error }, { status: problem.status });
  }
  const reqUrl = new URL(request.url);
  const spreadsheet = request.method === "GET" && path.length === 2 && path[0] === "orders" &&
    path[1] === "export.csv" && reqUrl.searchParams.get("adminEncoding") === "utf8-bom";
  if (spreadsheet) reqUrl.searchParams.delete("adminEncoding");
  const enginePath = `/${path.map(encodeURIComponent).join("/")}${reqUrl.search}`;

  // Pass multipart uploads straight through to the engine (used by POST /media/upload).
  const contentType = request.headers.get("content-type") ?? "";
  if (request.method === "POST" && contentType.toLowerCase().includes("multipart/form-data")) {
    const bytes = await readBoundedBody(request, path.join("/") === "media/upload" ? UPLOAD_LIMIT : path[0] === "variants" && path[2] === "digital-assets" ? DIGITAL_UPLOAD_LIMIT : undefined);
    if (bytes instanceof Response) return bytes;
    const form = await new Response(bytes, { headers: { "content-type": contentType } }).formData().catch(() => null);
    if (!form) return NextResponse.json({ error: "Invalid multipart body." }, { status: 400 });
    const idempotencyKey = request.headers.get("idempotency-key");
    let upstream: Response;
    try {
      upstream = await engineOrgRequest(session, enginePath, {
        method: "POST", body: form, signal: request.signal, ...(idempotencyKey ? { idempotencyKey } : {}),
      });
    } catch {
      return NextResponse.json({ error: "Commerce engine is unreachable." }, { status: 503 });
    }
    const json = (await upstream.json().catch(() => null)) as Record<string, unknown> | null;
    const headers: Record<string, string> = {};
    const reqId = upstream.headers.get("x-governance-request");
    if (reqId) headers["x-governance-request"] = reqId;
    if (upstream.status === 204) return new NextResponse(null, { status: 204, headers });
    return NextResponse.json(json ?? { error: `Engine returned HTTP ${upstream.status}` }, { status: upstream.status, headers });
  }

  if (request.method === "GET" && (path.at(-1)?.endsWith(".csv") || reqUrl.searchParams.get("format") === "csv")) {
    try {
      const upstream = await engineOrgRequest(session, enginePath, { accept: "text/csv", signal: request.signal });
      if (!upstream.ok) {
        void upstream.body?.cancel().catch(() => {});
        return NextResponse.json({ error: `Engine returned HTTP ${upstream.status}` }, { status: upstream.status });
      }
      // Spreadsheet readers use a UTF-8 signature to detect the encoding. Keep every escaped cell intact.
      const stream = spreadsheet && upstream.body
        ? upstream.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
            start(controller) { controller.enqueue(Uint8Array.of(0xef, 0xbb, 0xbf)); },
          }))
        : upstream.body;
      return new Response(stream, {
        status: upstream.status,
        headers: {
          "cache-control": "private, no-store",
          "content-type": upstream.headers.get("content-type") ?? "text/csv; charset=utf-8",
          "content-disposition": upstream.headers.get("content-disposition") ?? "attachment",
        },
      });
    } catch {
      return NextResponse.json({ error: "Commerce engine is unreachable." }, { status: 503 });
    }
  }

  const parsed = await readProxyJson(request);
  if (parsed instanceof Response) return parsed;
  const { body } = parsed;
  const idempotencyKey = request.headers.get("idempotency-key") ?? undefined;
  const approval = request.method === "GET" || request.method === "HEAD" ? undefined : request.headers.get("x-archway-approval") ?? undefined;
  const result = await engineOrgFetch<unknown>(session, enginePath, {
    method: request.method,
    ...(approval !== undefined ? { approval } : {}),
    ...(body !== undefined ? { body } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {}),
  });

  const headers: Record<string, string> = {};
  if (result.governanceRequestId) {
    headers["x-governance-request"] = result.governanceRequestId;
  }

  if (!result.ok) {
    if (result.retryAfter) headers["retry-after"] = result.retryAfter;
    return NextResponse.json(
      {
        error: result.error,
        ...(result.code ? { code: result.code } : {}),
        ...(result.userErrors ? { userErrors: result.userErrors } : {}),
        ...(result.giftCardCode ? { giftCardCode: result.giftCardCode } : {}),
      },
      { status: result.status, headers },
    );
  }

  if (result.status === 204) return new NextResponse(null, { status: 204, headers });
  return NextResponse.json(result.data, { status: result.status, headers });
}

export const GET = handle;
export const POST = handle;
export const PATCH = handle;
export const PUT = handle;
export const DELETE = handle;
