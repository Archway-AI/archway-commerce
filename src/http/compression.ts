// Response compression (br/gzip) and ETag conditional helpers for HTTP routes.
import { promisify } from "node:util";
import { brotliCompress as brotliCompressCb, constants as zlibConstants, gzip as gzipCb } from "node:zlib";
import type { MiddlewareHandler } from "hono";
import { negotiateEncoding } from "./content-negotiation.ts";

const brotliCompressAsync = promisify(brotliCompressCb);
const gzipAsync = promisify(gzipCb);

export const MIN_COMPRESS_BYTES = 1024;
const MAX_COMPRESS_BYTES = 16 * 1024 * 1024;

export const COMPRESSIBLE_CONTENT_TYPES: ReadonlySet<string> = new Set([
  "application/json",
  "application/graphql-response+json",
  "text/csv",
  "application/x-ndjson",
  "image/svg+xml",
  "text/xml",
  "application/xml",
]);

/** True when the media type (ignoring parameters such as charset) is in the compressible allowlist. */
export function isCompressibleContentType(contentType: string | null | undefined): boolean {
  if (!contentType) return false;
  const mediaType = contentType.split(";", 1)[0]!.trim().toLowerCase();
  return COMPRESSIBLE_CONTENT_TYPES.has(mediaType);
}

/** Async brotli (quality 4) or gzip (level 6) compression for response payloads. */
export async function compressBuffer(input: Uint8Array, encoding: "br" | "gzip"): Promise<Buffer> {
  if (encoding === "br") {
    return brotliCompressAsync(input, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
    });
  }
  return gzipAsync(input, { level: 6 });
}

/** Appends a header token to Vary without duplicating existing tokens (case-insensitive). */
export function appendVary(headers: Headers, token: string): void {
  const existing = headers.get("vary");
  if (!existing) {
    headers.set("Vary", token);
    return;
  }
  const needle = token.toLowerCase();
  const parts = existing.split(",").map((part) => part.trim()).filter(Boolean);
  if (parts.some((part) => part === "*" || part.toLowerCase() === needle)) return;
  parts.push(token);
  headers.set("Vary", parts.join(", "));
}

function stripWeak(tag: string): string {
  return tag.startsWith("W/") || tag.startsWith("w/") ? tag.slice(2) : tag;
}

/** RFC 9110 §13.1.2 weak comparison for If-None-Match against a response ETag. */
export function matchesIfNoneMatch(ifNoneMatch: string | null | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const target = stripWeak(etag.trim());
  for (const raw of ifNoneMatch.split(",")) {
    const candidate = raw.trim();
    if (!candidate) continue;
    if (candidate === "*") return true;
    if (stripWeak(candidate) === target) return true;
  }
  return false;
}

/**
 * Hono middleware that negotiates br/gzip compression for buffered compressible responses >= 1024 bytes.
 * Skips HEAD/OPTIONS, 204/304/<200, already-encoded, Cache-Control: no-transform, and streaming responses.
 */
export function httpCompression(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const res = c.res;
    if (!res) return;
    if (c.req.method === "HEAD" || c.req.method === "OPTIONS") return;
    if (res.status < 200 || res.status === 204 || res.status === 304) return;
    if (res.headers.has("content-encoding")) return;
    if (/\bno-transform\b/i.test(res.headers.get("cache-control") ?? "")) return;
    if (/\bchunked\b/i.test(res.headers.get("transfer-encoding") ?? "")) return;
    if (/\battachment\b/i.test(res.headers.get("content-disposition") ?? "")) return;
    if (!isCompressibleContentType(res.headers.get("content-type"))) return;
    if (!res.body || res.body.locked) return;

    const declaredLength = res.headers.get("content-length");
    if (declaredLength !== null) {
      const n = Number(declaredLength);
      if (Number.isFinite(n) && (n < MIN_COMPRESS_BYTES || n > MAX_COMPRESS_BYTES)) return;
    }

    const encoding = negotiateEncoding(c.req.header("accept-encoding"));
    if (!encoding) {
      appendVary(res.headers, "Accept-Encoding");
      return;
    }

    const raw = Buffer.from(await res.arrayBuffer());
    const headers = new Headers(res.headers);
    if (raw.byteLength < MIN_COMPRESS_BYTES || raw.byteLength > MAX_COMPRESS_BYTES) {
      c.res = new Response(new Uint8Array(raw), { status: res.status, statusText: res.statusText, headers });
      return;
    }

    const compressed = await compressBuffer(raw, encoding);
    if (compressed.byteLength >= raw.byteLength) {
      c.res = new Response(new Uint8Array(raw), { status: res.status, statusText: res.statusText, headers });
      appendVary(c.res.headers, "Accept-Encoding");
      return;
    }

    const etag = headers.get("etag");
    c.res = new Response(new Uint8Array(compressed), { status: res.status, statusText: res.statusText, headers });
    // Hono's c.res setter copies prior response headers back onto the replacement Response, so apply header mutations after assignment.
    c.res.headers.delete("content-length");
    c.res.headers.set("Content-Encoding", encoding);
    appendVary(c.res.headers, "Accept-Encoding");
    if (etag && etag.startsWith('"')) {
      c.res.headers.set("ETag", `W/${etag}`);
    }
  };
}
