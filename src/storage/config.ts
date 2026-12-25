// The one place that decides a shop's media storage and image transform. A shop's own media settings win; a shop that has not chosen
// (media.storage or media.transform unset) gets the deployment's default from the environment, which is how a one-shop install is set up.
// A choice with missing credentials, or local disk on a deployed engine, gives a storage that refuses uploads with a 503 that says why.
// ARCHWAY_MEDIA_ORIGINS (comma-separated `https://host`) names the origins that serve the files, for a page that may load images from nowhere else (the printable packing slip).
import { WriteError } from "../admin/input.ts";
import { checkMediaStorage } from "../ops/deployment.ts";
import type { ShopSettings } from "../shop/settings.ts";
import { cloudinaryStorage } from "./cloudinary.ts";
import { localDiskStorage } from "./local.ts";
import { parseOrigins } from "./port.ts";
import type { MediaStoragePort } from "./port.ts";
import { s3Storage } from "./s3.ts";
import { CANONICAL_WIDTHS, cloudflareTransform, cloudinaryTransform, imgproxyTransform, noTransform } from "./transform.ts";
import type { ImageDeliveryOptions, ImageTransformPort } from "./transform.ts";
import { vercelBlobStorage } from "./vercel-blob.ts";

export type MediaSettings = ShopSettings["media"];

/** The deployment's default, read from the environment. */
export function deploymentMediaSettings(env: NodeJS.ProcessEnv): MediaSettings {
  return {
    storage: env.ARCHWAY_MEDIA_STORAGE, blobToken: env.BLOB_READ_WRITE_TOKEN,
    s3Endpoint: env.ARCHWAY_MEDIA_S3_ENDPOINT, s3Region: env.ARCHWAY_MEDIA_S3_REGION, s3Bucket: env.ARCHWAY_MEDIA_S3_BUCKET,
    s3ForcePathStyle: env.ARCHWAY_MEDIA_S3_FORCE_PATH_STYLE, s3PublicUrl: env.ARCHWAY_MEDIA_S3_PUBLIC_URL,
    s3AccessKeyId: env.ARCHWAY_MEDIA_S3_ACCESS_KEY_ID, s3SecretAccessKey: env.ARCHWAY_MEDIA_S3_SECRET_ACCESS_KEY,
    cloudinaryCloudName: env.ARCHWAY_MEDIA_CLOUDINARY_CLOUD_NAME, cloudinaryApiKey: env.ARCHWAY_MEDIA_CLOUDINARY_API_KEY,
    cloudinaryApiSecret: env.ARCHWAY_MEDIA_CLOUDINARY_API_SECRET, cloudinaryFolder: env.ARCHWAY_MEDIA_CLOUDINARY_FOLDER,
    transform: env.ARCHWAY_IMAGE_TRANSFORM, cloudflareZoneUrl: env.ARCHWAY_IMAGE_CLOUDFLARE_ZONE_URL,
    imgproxyUrl: env.ARCHWAY_IMGPROXY_URL, imgproxyKey: env.ARCHWAY_IMGPROXY_KEY, imgproxySalt: env.ARCHWAY_IMGPROXY_SALT,
  };
}

type Built<T> = { port: T } | { missing: string[] };

function need<K extends keyof MediaSettings>(m: MediaSettings, ...fields: K[]): { values: Record<K, string> } | { missing: string[] } {
  const missing = fields.filter((f) => !m[f]?.trim()).map((f) => "media." + f);
  if (missing.length) return { missing };
  return { values: Object.fromEntries(fields.map((f) => [f, m[f]!.trim()])) as Record<K, string> };
}

const ON = /^(?:1|true|yes|on)$/i;

const STORAGES: Record<MediaStoragePort["kind"] & string, ((m: MediaSettings, env: NodeJS.ProcessEnv, fromShop: boolean) => Built<MediaStoragePort>) | undefined> = {
  local: (_m, env) => ({ port: localDiskStorage({ dir: env.ARCHWAY_MEDIA_DIR?.trim() || ".data/media" }) }),
  vercel_blob: (m) => {
    const got = need(m, "blobToken");
    return "missing" in got ? got : { port: vercelBlobStorage({ token: got.values.blobToken }) };
  },
  s3: (m, env, fromShop) => {
    const got = need(m, "s3Region", "s3Bucket", "s3AccessKeyId", "s3SecretAccessKey");
    if ("missing" in got) return got;
    const { s3Region: region, s3Bucket: bucket, s3AccessKeyId: accessKeyId, s3SecretAccessKey: secretAccessKey } = got.values;
    return { port: s3Storage({
      region, bucket, accessKeyId, secretAccessKey, endpoint: m.s3Endpoint?.trim() || undefined,
      privateBucket: fromShop ? undefined : env.ARCHWAY_MEDIA_S3_PRIVATE_BUCKET?.trim() || undefined,
      forcePathStyle: ON.test(m.s3ForcePathStyle?.trim() ?? ""), publicBaseUrl: m.s3PublicUrl?.trim() || undefined,
      proxyPublicReads: !fromShop && ON.test(env.ARCHWAY_MEDIA_S3_PROXY?.trim() ?? ""),
      allowPrivateEndpoint: !fromShop,
    }) };
  },
  cloudinary: (m) => {
    const got = need(m, "cloudinaryCloudName", "cloudinaryApiKey", "cloudinaryApiSecret");
    if ("missing" in got) return got;
    return { port: cloudinaryStorage({
      cloudName: got.values.cloudinaryCloudName, apiKey: got.values.cloudinaryApiKey, apiSecret: got.values.cloudinaryApiSecret,
      folder: m.cloudinaryFolder?.trim() || undefined,
    }) };
  },
  memory: undefined,
};

/** Keeps `read` (already stored files still serve) and refuses every upload with 503 and the reason. */
function refusingUploads(port: MediaStoragePort | undefined, reason: string): MediaStoragePort {
  return {
    kind: port?.kind ?? "local",
    read: port?.read?.bind(port),
    async put() {
      throw new WriteError(503, reason);
    },
  };
}

/** The settings to name when a choice cannot be built from its values. */
const SETTINGS_OF = {
  local: "media.storage",
  vercel_blob: "media.blobToken",
  s3: "media.s3Region, media.s3Bucket and media.s3Endpoint",
  cloudinary: "media.cloudinaryCloudName, media.cloudinaryApiKey and media.cloudinaryFolder",
} as const;

/** A shop's media storage: its own choice, else the deployment's, with the origins the deployment names for its media files added to the ones the adapter serves from. */
export function mediaStorageFor(shop: MediaSettings, env: NodeJS.ProcessEnv): MediaStoragePort {
  const adapter = storageOf(shop, env);
  const origins = [...new Set([...(adapter.origins ?? []), ...parseOrigins(env.ARCHWAY_MEDIA_ORIGINS)])];
  return origins.length === (adapter.origins ?? []).length ? adapter : { ...adapter, origins };
}

/** The origins a page may load the shop's own images from, besides this server's `/media/` paths. */
export const mediaOriginsOf = (storage: MediaStoragePort): readonly string[] => storage.origins ?? [];

/** The resolved storage kind and why uploads would fail, or null when uploads can run. Matches `mediaStorageFor` without throwing or logging. */
export function mediaStorageStatus(shop: MediaSettings, env: NodeJS.ProcessEnv): { kind: string; problem: string | null } {
  const { kind, problem } = resolveMediaStorage(shop, env, { log: false });
  return { kind, problem };
}

function storageOf(shop: MediaSettings, env: NodeJS.ProcessEnv): MediaStoragePort {
  return resolveMediaStorage(shop, env, { log: true }).port;
}

function resolveMediaStorage(shop: MediaSettings, env: NodeJS.ProcessEnv, opts: { log: boolean }): { kind: string; port: MediaStoragePort; problem: string | null } {
  // This runs while a shop's routes are built, so it must never throw: a value that threw here would take down every admin route of the shop,
  // including the PATCH that fixes it. Every read of a setting is inside the guard (a value that is not text throws at `.trim()`). Any failure becomes a
  // storage that refuses uploads and names the settings to check, never the value.
  let kind = "local";
  try {
    const fromShop = Boolean(shop.storage?.trim());
    const m = fromShop ? shop : deploymentMediaSettings(env);
    kind = m.storage?.trim() || (m.blobToken?.trim() ? "vercel_blob" : "local");
    const build = Object.hasOwn(STORAGES, kind) ? STORAGES[kind as keyof typeof STORAGES] : undefined;
    if (!build) {
      const problem = `Media storage "${kind}" is not one of local, vercel_blob, s3, cloudinary. Fix media.storage (docs/media.md).`;
      return { kind, port: refusingUploads(undefined, problem), problem };
    }
    const built = build(m, env, fromShop);
    if ("missing" in built) {
      const problem = `Media storage ${kind} is chosen but ${built.missing.join(", ")} ${built.missing.length > 1 ? "are" : "is"} not set (docs/media.md).`;
      return { kind, port: refusingUploads(undefined, problem), problem };
    }
    const problem = checkMediaStorage(env, built.port.kind, opts);
    return problem ? { kind, port: refusingUploads(built.port, problem), problem } : { kind, port: built.port, problem: null };
  } catch {
    const problem = `Media storage ${kind} is chosen but its settings cannot be used. Check ${SETTINGS_OF[kind as keyof typeof SETTINGS_OF] ?? "media.storage"} (docs/media.md).`;
    return { kind, port: refusingUploads(undefined, problem), problem };
  }
}

const TRANSFORMS: Record<ImageTransformPort["kind"], (m: MediaSettings, d: ImageDeliveryOptions) => ImageTransformPort | undefined> = {
  none: () => noTransform(),
  cloudflare: (m, d) => (m.cloudflareZoneUrl?.trim() ? cloudflareTransform({ zoneUrl: m.cloudflareZoneUrl.trim(), ...d }) : undefined),
  cloudinary: (m, d) => (m.cloudinaryCloudName?.trim() ? cloudinaryTransform({ cloudName: m.cloudinaryCloudName.trim(), ...d }) : undefined),
  imgproxy: (m, d) => (m.imgproxyUrl?.trim()
    ? imgproxyTransform({ baseUrl: m.imgproxyUrl.trim(), key: m.imgproxyKey?.trim() || undefined, salt: m.imgproxySalt?.trim() || undefined, ...d })
    : undefined),
};

/**
 * The deployment's delivery options, off unless set. ARCHWAY_IMAGE_AUTO_FORMAT=1 lets the CDN pick AVIF/WebP when no content type is
 * asked. ARCHWAY_IMAGE_SNAP_WIDTHS=1 snaps widths up to CANONICAL_WIDTHS; a comma list of widths (`320,640,1280`) names its own buckets.
 * A value that is neither leaves the option off, since an exact width is never wrong.
 */
export function imageDeliveryFor(env: NodeJS.ProcessEnv): ImageDeliveryOptions {
  const options: ImageDeliveryOptions = {};
  if (ON.test(env.ARCHWAY_IMAGE_AUTO_FORMAT?.trim() ?? "")) options.autoFormat = true;
  const snap = env.ARCHWAY_IMAGE_SNAP_WIDTHS?.trim() ?? "";
  if (ON.test(snap)) options.snapWidths = CANONICAL_WIDTHS;
  else if (/^\d+(?:\s*,\s*\d+)*$/.test(snap)) {
    const widths = snap.split(",").map(Number).filter((w) => w >= 1 && w <= 5760);
    if (widths.length) options.snapWidths = [...new Set(widths)].sort((a, b) => a - b);
  }
  return options;
}

/**
 * A shop's image transform: its own choice, else the deployment's. Shopify treats every transform as best effort, so a choice that
 * cannot build URLs (unknown, its URL unset, or an imgproxy key without its salt) answers the original image, as `none` does.
 */
export function imageTransformFor(shop: MediaSettings, env: NodeJS.ProcessEnv): ImageTransformPort {
  // Like the storage, this runs while a shop's routes are built and must never throw: every read of a setting is inside the guard, and any failure
  // (a value that is not text included) answers the original image, as `none` does.
  try {
    const m = shop.transform?.trim() ? shop : deploymentMediaSettings(env);
    const kind = m.transform?.trim() || "none";
    const build = Object.hasOwn(TRANSFORMS, kind) ? TRANSFORMS[kind as ImageTransformPort["kind"]] : undefined;
    return build?.(m, imageDeliveryFor(env)) ?? noTransform();
  } catch {
    return noTransform();
  }
}
