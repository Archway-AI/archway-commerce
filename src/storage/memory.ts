// In-memory stub adapter for MediaStoragePort (unit and integration tests).
import { isSafeStoredPath, prepareMediaUpload } from "./port.ts";
import type { MediaStoragePort, PutMediaInput, ReadMediaResult, StoredMedia } from "./port.ts";

export function memoryStorage(opts: { publicBaseUrl?: string } = {}): MediaStoragePort {
  const store = new Map<string, ReadMediaResult>();
  const base = opts.publicBaseUrl?.replace(/\/+$/, "") ?? "";

  return {
    kind: "memory",
    ...(base ? { origins: [new URL(base).origin] } : {}),
    async put(input: PutMediaInput): Promise<StoredMedia> {
      const { orgId, storedName, key, contentType } = prepareMediaUpload(input);
      store.set(key, { bytes: new Uint8Array(input.bytes), contentType });
      return {
        key,
        url: `${base}/media/${orgId}/${storedName}`,
        sizeBytes: input.bytes.byteLength,
        contentType,
      };
    },
    async read(orgId: string, filename: string): Promise<ReadMediaResult | null> {
      if (!isSafeStoredPath(orgId, filename)) return null;
      return store.get(`${orgId.toLowerCase()}/${filename}`) ?? null;
    },
    async delete(key: string): Promise<void> {
      store.delete(key);
    },
  };
}
