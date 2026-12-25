import { NextResponse } from "next/server";

const PROXY_LIMIT = 14 * 1024 * 1024;
/** An upload: the engine's largest file (a 25 MiB video, src/storage/port.ts) with room for the multipart fields. next.config.ts lets as much through the proxy. */
export const UPLOAD_LIMIT = 26 * 1024 * 1024;
/** A digital download file: the engine's 50 MiB cap (src/storage/port.ts MAX_DIGITAL_BYTES) with room for the multipart fields. */
export const DIGITAL_UPLOAD_LIMIT = 51 * 1024 * 1024;
export const SIGN_IN_LIMIT = 16 * 1024;

// Count bytes as they arrive, including requests without a Content-Length.
export async function readBoundedBody(request: Request, limit = PROXY_LIMIT) {
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, total);
      total += value.byteLength;
      if (total > limit) {
        void reader.cancel().catch(() => {});
        return NextResponse.json({ error: "Request body too large." }, { status: 413 });
      }
      if (value.byteLength) chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export async function readProxyJson(request: Request): Promise<{ body: unknown } | Response> {
  if (request.method === "GET" || request.method === "HEAD") return { body: undefined };
  const bytes = await readBoundedBody(request);
  if (bytes instanceof Response) return bytes;
  const text = new TextDecoder().decode(bytes);
  try {
    return { body: text.trim() ? JSON.parse(text) : undefined };
  } catch {
    return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
}
