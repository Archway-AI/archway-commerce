// In-memory stub adapter for MediaStoragePort (unit and integration tests).
import { isPrivateKey, isSafeStoredPath, newPrivateKey, prepareMediaUpload } from "./port.ts";
import type { MediaStoragePort, PutMediaInput, PutPrivateInput, ReadMediaResult, StoredMedia } from "./port.ts";

export function memoryStorage(opts: { publicBaseUrl?: string } = {}): MediaStoragePort {
  const store = new Map<string, ReadMediaResult>();
  const privateStore = new Map<string, Uint8Array>();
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
    async putPrivate(input: PutPrivateInput) {
      const key = newPrivateKey(input.orgId, input.namespace);
      privateStore.set(key, new Uint8Array(input.bytes));
      return { key };
    },
    async readPrivate(key: string): Promise<Uint8Array | null> {
      return isPrivateKey(key) ? privateStore.get(key) ?? null : null;
    },
    async deletePrivate(key: string): Promise<void> {
      privateStore.delete(key);
    },
    async delete(key: string): Promise<void> {
      store.delete(key);
    },
  };
}
