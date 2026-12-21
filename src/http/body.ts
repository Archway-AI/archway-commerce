/** The raw request bytes, or null when it is over the cap. The cap is enforced while reading, so an oversized body is never held whole. */
export async function readBoundedBytes(req: Request, maxBytes: number): Promise<Buffer | null> {
  if (Number(req.headers.get("content-length") ?? 0) > maxBytes) return null;
  if (!req.body) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

export async function readBoundedText(req: Request, maxBytes: number): Promise<string | null> {
  return (await readBoundedBytes(req, maxBytes))?.toString("utf8") ?? null;
}
