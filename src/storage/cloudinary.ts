// Cloudinary adapter behind MediaStoragePort. Signed upload/destroy over Cloudinary's HTTP API (SHA-1 parameter signature) with an
// injectable fetch, so contract tests run offline against a fake.
import { createHash } from "node:crypto";
import { WriteError } from "../admin/input.ts";
import { isSafeStoredPath, mediaKindOf, mimeForExtension, prepareMediaUpload } from "./port.ts";
import type { MediaStoragePort, PutMediaInput, StoredMedia } from "./port.ts";

export type CloudinaryStorageOptions = {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
  folder?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
};

const API_BASE = "https://api.cloudinary.com/v1_1";
const UNSIGNED_PARAMS = new Set(["file", "cloud_name", "resource_type", "api_key", "signature"]);

export function signCloudinaryParams(params: Record<string, string | number | undefined>, apiSecret: string): string {
  const toSign = Object.entries(params)
    .filter(([name, value]) => !UNSIGNED_PARAMS.has(name) && value !== undefined && value !== "")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
  return createHash("sha1").update(toSign + apiSecret).digest("hex");
}

export function cloudinaryStorage(opts: CloudinaryStorageOptions): MediaStoragePort {
  const cloudName = opts.cloudName.trim();
  const apiKey = opts.apiKey.trim();
  const apiSecret = opts.apiSecret.trim();
  if (!cloudName || !apiKey || !apiSecret) throw new Error("Cloudinary adapter requires cloudName, apiKey and apiSecret");
  const folder = opts.folder?.trim().replace(/^\/+|\/+$/g, "");
  const doFetch = opts.fetchImpl ?? fetch;
  const now = opts.now ?? (() => new Date());
  // A model is stored as a raw file: its bytes stay as uploaded, and a raw asset's public id keeps the extension.
  const resourceType = (key: string) => ({ image: "image", video: "video", model_3d: "raw" } as const)[mediaKindOf(mimeForExtension(key)) ?? "image"];
  const publicIdFor = (key: string) => `${folder ? `${folder}/` : ""}${resourceType(key) === "raw" ? key : key.replace(/\.[^./]+$/, "")}`;

  async function call(action: "upload" | "destroy", key: string, file?: Blob): Promise<Response> {
    const signed = { public_id: publicIdFor(key), api_key: apiKey, timestamp: String(Math.floor(now().getTime() / 1000)) };
    const form = new FormData();
    if (file) form.append("file", file);
    for (const [name, value] of Object.entries({ ...signed, signature: signCloudinaryParams(signed, apiSecret) })) form.append(name, value);
    try {
      return await doFetch(`${API_BASE}/${encodeURIComponent(cloudName)}/${resourceType(key)}/${action}`, { method: "POST", body: form });
    } catch {
      throw new WriteError(502, `Cloudinary ${action} request failed`);
    }
  }

  /** The status only: the provider's reply can carry account details, and the error reaches the merchant's screen. */
  function failure(action: string, res: Response): WriteError {
    return new WriteError(502, `Cloudinary ${action} failed (${res.status})`);
  }

  return {
    kind: "cloudinary",
    async put(input: PutMediaInput): Promise<StoredMedia> {
      const { key, contentType } = prepareMediaUpload(input);
      const res = await call("upload", key, new Blob([Buffer.from(input.bytes)], { type: contentType }));
      if (!res.ok) throw failure("upload", res);
      const data = (await res.json().catch(() => null)) as { secure_url?: unknown } | null;
      if (typeof data?.secure_url !== "string" || !data.secure_url.startsWith("https://")) {
        throw new WriteError(502, "Cloudinary returned an invalid secure_url");
      }
      return { key, url: data.secure_url, sizeBytes: input.bytes.byteLength, contentType };
    },
    async delete(key: string): Promise<void> {
      const [orgId, filename, ...rest] = key.split("/");
      if (rest.length > 0 || !isSafeStoredPath(orgId, filename ?? "")) throw new WriteError(400, "Invalid media key");
      const res = await call("destroy", key);
      if (!res.ok) throw failure("delete", res);
    },
  };
}
