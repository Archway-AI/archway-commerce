// Local-disk adapter for dev and local E2E runs: stores files under `<dir>/<orgId>/<uuid>.<ext>` and serves them via `/media/:orgId/:filename`.
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { isPrivateKey, isSafeStoredPath, mimeForExtension, newPrivateKey, prepareMediaUpload } from "./port.ts";
import type { MediaStoragePort, PutMediaInput, PutPrivateInput, ReadMediaResult, StoredMedia } from "./port.ts";

export type LocalDiskStorageOptions = {
  dir: string;
  /** Optional public origin (e.g. http://127.0.0.1:4755). When omitted, URLs start with /media/. */
  publicBaseUrl?: string;
};

export function localDiskStorage(opts: LocalDiskStorageOptions): MediaStoragePort {
  const root = path.resolve(opts.dir);
  const base = opts.publicBaseUrl?.replace(/\/+$/, "") ?? "";

  return {
    kind: "local",
    ...(base ? { origins: [new URL(base).origin] } : {}),
    async put(input: PutMediaInput): Promise<StoredMedia> {
      const { orgId, storedName, key, contentType } = prepareMediaUpload(input);
      const dir = path.join(root, orgId);
      await mkdir(dir, { recursive: true });
      const target = path.join(dir, storedName);
      await writeFile(target, input.bytes);
      return {
        key,
        url: `${base}/media/${orgId}/${storedName}`,
        sizeBytes: input.bytes.byteLength,
        contentType,
      };
    },
    async read(orgId: string, filename: string): Promise<ReadMediaResult | null> {
      if (!isSafeStoredPath(orgId, filename)) return null;
      const mime = mimeForExtension(filename);
      if (!mime) return null;
      const target = path.join(root, orgId.toLowerCase(), filename);
      try {
        const bytes = await readFile(target);
        return { bytes: new Uint8Array(bytes), contentType: mime };
      } catch {
        return null;
      }
    },
    async putPrivate(input: PutPrivateInput) {
      const key = newPrivateKey(input.orgId, input.namespace);
      const target = path.join(root, ...key.split("/"));
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, input.bytes);
      return { key };
    },
    async readPrivate(key: string): Promise<Uint8Array | null> {
      if (!isPrivateKey(key)) return null;
      try { return new Uint8Array(await readFile(path.join(root, ...key.split("/")))); } catch { return null; }
    },
    async deletePrivate(key: string): Promise<void> {
      if (!isPrivateKey(key)) return;
      await unlink(path.join(root, ...key.split("/"))).catch(() => {});
    },
    async delete(key: string): Promise<void> {
      const parts = key.split("/");
      if (parts.length !== 2 || !isSafeStoredPath(parts[0], parts[1])) return;
      const target = path.join(root, parts[0].toLowerCase(), parts[1]);
      await unlink(target).catch(() => {});
    },
  };
}
