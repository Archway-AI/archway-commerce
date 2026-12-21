// Vercel Blob adapter behind MediaStoragePort. Uses Vercel Blob's HTTP PUT/delete contract via injectable fetch so contract tests run offline.
import { WriteError } from "../admin/input.ts";
import { prepareMediaUpload } from "./port.ts";
import type { MediaStoragePort, PutMediaInput, StoredMedia } from "./port.ts";

export type VercelBlobStorageOptions = {
  token: string;
  baseUrl?: string;
  /** The origin the stored files are served from. Default: the one a read-write token names (`vercel_blob_rw_<store>_...` is served from `https://<store>.public.blob.vercel-storage.com`). */
  publicOrigin?: string;
  fetchImpl?: typeof fetch;
};

const DEFAULT_BLOB_API = "https://blob.vercel-storage.com";

export function vercelBlobStorage(opts: VercelBlobStorageOptions): MediaStoragePort {
  const token = opts.token.trim();
  if (!token) throw new Error("Vercel Blob adapter requires a non-empty token");
  const baseUrl = (opts.baseUrl ?? DEFAULT_BLOB_API).replace(/\/+$/, "");
  const doFetch = opts.fetchImpl ?? fetch;

  const store = /^vercel_blob_rw_([A-Za-z0-9]+)_/.exec(token)?.[1];
  const origin = opts.publicOrigin ?? (store ? `https://${store.toLowerCase()}.public.blob.vercel-storage.com` : null);
  return {
    kind: "vercel_blob",
    ...(origin ? { origins: [origin] } : {}),
    async put(input: PutMediaInput): Promise<StoredMedia> {
      const { key, contentType } = prepareMediaUpload(input);
      const endpoint = `${baseUrl}/${key}`;
      const res = await doFetch(endpoint, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${token}`,
          "x-api-version": "7",
          "x-content-type": contentType,
          "x-add-random-suffix": "0",
          "content-type": contentType,
        },
        body: Buffer.from(input.bytes),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new WriteError(502, `Blob storage upload failed (${res.status})${detail ? `: ${detail.slice(0, 160)}` : ""}`);
      }
      const data = (await res.json()) as { url?: unknown };
      if (typeof data?.url !== "string" || !/^https?:\/\//.test(data.url)) {
        throw new WriteError(502, "Blob storage returned an invalid URL");
      }
      return {
        key,
        url: data.url,
        sizeBytes: input.bytes.byteLength,
        contentType,
      };
    },
    async delete(key: string): Promise<void> {
      const url = /^https?:\/\//.test(key) ? key : `${baseUrl}/${key}`;
      await doFetch(`${baseUrl}/delete`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "x-api-version": "7",
          "content-type": "application/json",
        },
        body: JSON.stringify({ urls: [url] }),
      });
    },
  };
}
