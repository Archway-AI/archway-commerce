// Media storage port: outside blob stores sit behind this interface. Adapters: local disk (dev), Vercel Blob, any S3-compatible store
// (AWS S3, Cloudflare R2, SeaweedFS, Garage, Backblaze B2), Cloudinary, and in-memory (tests). src/storage/config.ts picks one per shop.
import { randomUUIDv7 } from "node:crypto";
import { WriteError } from "../admin/input.ts";

export type PutMediaInput = {
  orgId: string;
  filename: string;
  contentType: string;
  bytes: Uint8Array;
};

export type StoredMedia = {
  key: string;
  url: string;
  sizeBytes: number;
  contentType: string;
};

export type ReadMediaResult = {
  bytes: Uint8Array;
  contentType: string;
};

export type MediaStoragePort = {
  readonly kind: "local" | "vercel_blob" | "s3" | "cloudinary" | "memory";
  /** Origins (`https://host`) this storage serves its files from, other than this server's own `/media/` path. Where a page that must not load from anywhere else may still load a shop's image from. */
  readonly origins?: readonly string[];
  put(input: PutMediaInput): Promise<StoredMedia>;
  read?(orgId: string, filename: string): Promise<ReadMediaResult | null>;
  delete?(key: string): Promise<void>;
};

/** The origins in a comma-separated list: `https://host[:port]` (or http for a local server), nothing else; anything with a path, a login or another scheme is left out. */
export function parseOrigins(list: string | undefined): string[] {
  const out: string[] = [];
  for (const part of (list ?? "").split(",")) {
    const raw = part.trim();
    if (!raw) continue;
    try {
      const url = new URL(raw);
      if ((url.protocol === "https:" || url.protocol === "http:") && url.origin === raw.replace(/\/+$/, "") && !url.username && !url.password) out.push(url.origin);
    } catch { /* not an address */ }
  }
  return [...new Set(out)];
}

export const MAX_MEDIA_BYTES = 5 * 1024 * 1024;

export const ALLOWED_MEDIA_TYPES: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
};

const EXT_TO_MIME: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
};

export function mimeForExtension(filename: string): string | null {
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  return EXT_TO_MIME[ext] ?? null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_STORED_NAME_RE = /^[0-9a-f-]{36}\.(png|jpg|webp|gif|avif)$/;

export function isSafeStoredPath(orgId: string, filename: string): boolean {
  return UUID_RE.test(orgId) && SAFE_STORED_NAME_RE.test(filename);
}

/** Validates content type, byte length, and generates a safe storage key `<orgId>/<uuidv7>.<ext>`. */
export function prepareMediaUpload(input: PutMediaInput): { orgId: string; storedName: string; key: string; contentType: string } {
  const orgId = input.orgId.toLowerCase();
  if (!UUID_RE.test(orgId)) {
    throw new WriteError(400, "orgId must be a UUID");
  }
  const contentType = input.contentType.split(";")[0].trim().toLowerCase();
  const ext = ALLOWED_MEDIA_TYPES[contentType];
  if (!ext) {
    throw new WriteError(400, `Unsupported media type "${contentType}". Allowed: ${Object.keys(ALLOWED_MEDIA_TYPES).join(", ")}`, [
      { field: ["contentType"], message: `Unsupported media type "${contentType}"`, code: "INVALID" },
    ]);
  }
  if (input.bytes.byteLength === 0) {
    throw new WriteError(400, "File must not be empty", [{ field: ["file"], message: "File must not be empty", code: "INVALID" }]);
  }
  if (input.bytes.byteLength > MAX_MEDIA_BYTES) {
    throw new WriteError(400, `File exceeds maximum size of ${MAX_MEDIA_BYTES} bytes`, [
      { field: ["file"], message: `File exceeds maximum size of ${MAX_MEDIA_BYTES} bytes`, code: "TOO_BIG" },
    ]);
  }
  const storedName = `${randomUUIDv7()}.${ext}`;
  return { orgId, storedName, key: `${orgId}/${storedName}`, contentType };
}
