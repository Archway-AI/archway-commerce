// Media storage port: outside blob stores sit behind this interface. Adapters: local disk (dev), Vercel Blob, any S3-compatible store
// (AWS S3, Cloudflare R2, SeaweedFS, Garage, Backblaze B2), Cloudinary, and in-memory (tests). src/storage/config.ts picks one per shop.
import { randomUUID, randomUUIDv7 } from "node:crypto";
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
  /**
   * Private objects: a file kept under `<orgId>/<namespace>/<uuid>` that no public URL names and `/media` never serves. `digital` holds digital downloads,
   * `bulk` bulk operation results and staged uploads. Only a signed route reads one back. An adapter that cannot keep a file private leaves these out.
   */
  putPrivate?(input: PutPrivateInput): Promise<{ key: string }>;
  readPrivate?(key: string): Promise<Uint8Array | null>;
  deletePrivate?(key: string): Promise<void>;
};

/** What a private object is for: a digital download file, bulk operation result/upload (db/0894), or a store backup archive (db/0897). */
export type PrivateNamespace = "digital" | "bulk" | "backup";
export type PutPrivateInput = { orgId: string; bytes: Uint8Array; contentType: string; namespace?: PrivateNamespace };

const PRIVATE_KEY_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(?:digital|bulk|backup)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** A private object key `<orgId>/(digital|bulk|backup)/<uuid>`: the only shape a private file is stored or read under. */
export const isPrivateKey = (key: string): boolean => PRIVATE_KEY_RE.test(key);
export const privateKeyOrg = (key: string): string | null => PRIVATE_KEY_RE.exec(key)?.[1] ?? null;

/** A new private key for an org: an unguessable random UUID, so a bucket that serves its prefix publicly still names nothing. */
export function newPrivateKey(orgId: string, namespace: PrivateNamespace = "digital"): string {
  const org = orgId.toLowerCase();
  if (!UUID_RE.test(org)) throw new WriteError(400, "orgId must be a UUID");
  return `${org}/${namespace}/${randomUUID()}`;
}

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

const MIB = 1024 * 1024;
export const MAX_IMAGE_BYTES = 5 * MIB;
export const MAX_VIDEO_BYTES = 25 * MIB;
export const MAX_MODEL_BYTES = 20 * MIB;
/** The image cap, under the name it had before video and 3D models had their own. */
export const MAX_MEDIA_BYTES = MAX_IMAGE_BYTES;
/** The largest file of any kind. */
export const MAX_UPLOAD_BYTES = MAX_VIDEO_BYTES;
/** The largest digital download file. */
export const MAX_DIGITAL_BYTES = 50 * MIB;

/** What a stored file is on a product (`cm__media.kind`). */
export type StoredMediaKind = "image" | "video" | "model_3d";
type MediaType = { ext: string; aliases?: readonly string[]; kind: StoredMediaKind; matches: (b: Uint8Array) => boolean };

const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
const startsWith = (b: Uint8Array, ...signature: number[]) => signature.every((byte, i) => b[i] === byte);
const u32 = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(at, true);
const u16 = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint16(at, true);
const isAvifBrand = (brand: string) => brand === "avif" || brand === "avis";
/** The major brand of an ISO base media file (MP4, AVIF, HEIC), or null for any other file. */
const isoBrand = (b: Uint8Array) => (b.byteLength >= 12 && ascii(b, 4, 8) === "ftyp" ? ascii(b, 8, 12) : null);

function isAvif(b: Uint8Array): boolean {
  const brand = isoBrand(b);
  if (brand === null) return false;
  if (isAvifBrand(brand)) return true;
  const end = Math.min(b.byteLength, new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(0), 256);
  for (let at = 16; at + 4 <= end; at += 4) if (isAvifBrand(ascii(b, at, at + 4))) return true;
  return false;
}

/** USDZ is an uncompressed zip whose first entry is a USD layer. Any other zip is refused. */
function isUsdz(b: Uint8Array): boolean {
  if (b.byteLength < 30 || !startsWith(b, 0x50, 0x4b, 0x03, 0x04) || u16(b, 8) !== 0) return false;
  return /\.usd[ac]?$/i.test(ascii(b, 30, 30 + Math.min(u16(b, 26), 1024)));
}

const MEDIA_TYPES: Readonly<Record<string, MediaType>> = {
  "image/png": { ext: "png", kind: "image", matches: (b) => startsWith(b, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) },
  "image/jpeg": { ext: "jpg", aliases: ["jpeg"], kind: "image", matches: (b) => startsWith(b, 0xff, 0xd8, 0xff) },
  "image/webp": { ext: "webp", kind: "image", matches: (b) => ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP" },
  "image/gif": { ext: "gif", kind: "image", matches: (b) => /^GIF8[79]a$/.test(ascii(b, 0, 6)) },
  "image/avif": { ext: "avif", kind: "image", matches: isAvif },
  "video/mp4": { ext: "mp4", aliases: ["m4v"], kind: "video", matches: (b) => { const brand = isoBrand(b); return brand !== null && !/^(?:avi[fs]|hei[cfsx]|hev[cx]|mi[fs]1|msf1|qt  )$/.test(brand); } },
  "video/webm": { ext: "webm", kind: "video", matches: (b) => startsWith(b, 0x1a, 0x45, 0xdf, 0xa3) && ascii(b, 0, 128).includes("webm") },
  "model/gltf-binary": { ext: "glb", kind: "model_3d", matches: (b) => b.byteLength >= 12 && ascii(b, 0, 4) === "glTF" && u32(b, 4) === 2 && u32(b, 8) === b.byteLength },
  "model/vnd.usdz+zip": { ext: "usdz", kind: "model_3d", matches: isUsdz },
};

export const ALLOWED_MEDIA_TYPES: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(MEDIA_TYPES).map(([mime, t]) => [mime, t.ext]));
const EXT_TO_MIME = new Map(Object.entries(MEDIA_TYPES).flatMap(([mime, t]) => [t.ext, ...(t.aliases ?? [])].map((ext) => [ext, mime] as const)));

const LIMITS: Readonly<Record<StoredMediaKind, { bytes: number; label: string }>> = {
  image: { bytes: MAX_IMAGE_BYTES, label: "Image" },
  video: { bytes: MAX_VIDEO_BYTES, label: "Video" },
  model_3d: { bytes: MAX_MODEL_BYTES, label: "3D model" },
};

export function mimeForExtension(filename: string): string | null {
  return EXT_TO_MIME.get(filename.split(".").pop()?.toLowerCase() ?? "") ?? null;
}

/** The kind of media a stored type is, or null for a type this storage does not take. */
export const mediaKindOf = (mime: string | null | undefined): StoredMediaKind | null =>
  (mime && Object.hasOwn(MEDIA_TYPES, mime) ? MEDIA_TYPES[mime].kind : null);

/** `cm__files.kind` for a type: a 3D model is a generic file there. Null for a type this storage does not take. */
export function fileKindOf(mime: string | null | undefined): "image" | "video" | "generic_file" | null {
  const kind = mediaKindOf(mime);
  return kind === "model_3d" ? "generic_file" : kind;
}

const invalid = (field: string, message: string, code = "INVALID") => new WriteError(400, message, [{ field: [field], message, code }]);

/** The type of an upload. Browsers know no type for .glb and .usdz files, so a file sent without one is named by its extension. */
export function uploadContentType(filename: string, declared: string): string {
  const type = declared.split(";")[0].trim().toLowerCase();
  const contentType = type === "" || type === "application/octet-stream" ? mimeForExtension(filename) ?? type : type;
  if (!mediaKindOf(contentType)) throw invalid("contentType", `Unsupported media type "${contentType}". Allowed: ${Object.keys(MEDIA_TYPES).join(", ")}`);
  return contentType;
}

/** Refuses a file over the cap of its kind. */
export function checkMediaSize(contentType: string, size: number): void {
  const limit = LIMITS[mediaKindOf(contentType) ?? "image"];
  if (size > limit.bytes) throw invalid("file", `${limit.label} exceeds maximum size of ${limit.bytes / MIB} MiB (${limit.bytes} bytes)`, "TOO_BIG");
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_STORED_NAME_RE = /^[0-9a-f-]{36}\.(png|jpg|webp|gif|avif|mp4|webm|glb|usdz)$/;

export function isSafeStoredPath(orgId: string, filename: string): boolean {
  return UUID_RE.test(orgId) && SAFE_STORED_NAME_RE.test(filename);
}

/** Validates content type, extension, byte length and leading bytes, and generates a safe storage key `<orgId>/<uuidv7>.<ext>`. */
export function prepareMediaUpload(input: PutMediaInput): { orgId: string; storedName: string; key: string; contentType: string } {
  const orgId = input.orgId.toLowerCase();
  if (!UUID_RE.test(orgId)) {
    throw new WriteError(400, "orgId must be a UUID");
  }
  const contentType = uploadContentType(input.filename, input.contentType);
  const type = MEDIA_TYPES[contentType];
  if (type.kind !== "image" && mimeForExtension(input.filename) !== contentType) {
    throw invalid("filename", `A ${contentType} file must be named .${[type.ext, ...(type.aliases ?? [])].join(" or .")}`);
  }
  if (input.bytes.byteLength === 0) throw invalid("file", "File must not be empty");
  checkMediaSize(contentType, input.bytes.byteLength);
  if (!type.matches(input.bytes)) throw invalid("file", `The file's contents are not ${contentType}`);
  const storedName = `${randomUUIDv7()}.${type.ext}`;
  return { orgId, storedName, key: `${orgId}/${storedName}`, contentType };
}
