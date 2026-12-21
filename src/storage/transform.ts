// Image transform port: Shopify's Image.url(transform: ImageTransformInput) as pure URL builders. No network, no state.
// Adapters: none, Cloudflare image transformations (/cdn-cgi/image), Cloudinary URL transforms, imgproxy (signed URLs).
// Shopify's contract is best effort: an option a backend cannot honour is dropped, never an error.
// Two opt-in delivery options (`ImageDeliveryOptions`) sit on top, off by default so a URL never changes unless a deployment asks:
// auto-format (the CDN picks AVIF/WebP from the browser's Accept header when no content type is asked) and width-bucket snapping.
import { createHmac } from "node:crypto";

export type CropRegion = "CENTER" | "TOP" | "BOTTOM" | "LEFT" | "RIGHT";
export type ImageContentType = "JPG" | "PNG" | "WEBP";
/** Shopify's ImageTransformInput with `scale` applied: output pixels. `crop` is set only when both sides are. */
export type ImageResize = { width?: number; height?: number; crop?: CropRegion; format?: ImageContentType };
export type ImageTransformPort = { readonly kind: "none" | "cloudflare" | "cloudinary" | "imgproxy"; url(source: string, resize: ImageResize): string };
export class ImageTransformError extends Error {}
/**
 * Delivery options shared by the adapters. `autoFormat`: with no `preferredContentType`, let the CDN negotiate the format
 * (Cloudflare `format=auto`, Cloudinary `f_auto,q_auto`; imgproxy URLs stay extensionless and negotiate either way).
 * `snapWidths`: round a requested width up to the next bucket so fewer distinct URLs reach the CDN cache.
 */
export type ImageDeliveryOptions = { autoFormat?: boolean; snapWidths?: readonly number[] };

const MIN_SIDE = 1;
const MAX_SIDE = 5760;
const MIN_SCALE = 1;
const MAX_SCALE = 3;
/** Canonical width buckets for `snapWidths`, the common responsive breakpoints. */
export const CANONICAL_WIDTHS: readonly number[] = Object.freeze([160, 320, 480, 640, 800, 1024, 1280, 1600, 1920, 2400]);
const CROP_REGIONS: readonly string[] = ["CENTER", "TOP", "BOTTOM", "LEFT", "RIGHT"] satisfies CropRegion[];
const CONTENT_TYPES: readonly string[] = ["JPG", "PNG", "WEBP"] satisfies ImageContentType[];

// Per-backend vocabulary. A missing entry means the backend cannot do it, so the option is left out of the URL.
const CLOUDFLARE_GRAVITY: Record<CropRegion, string | undefined> = { CENTER: undefined, TOP: "top", BOTTOM: "bottom", LEFT: "left", RIGHT: "right" };
const CLOUDFLARE_FORMAT: Record<ImageContentType, string | undefined> = { JPG: "jpeg", PNG: undefined, WEBP: "webp" };
const CLOUDINARY_GRAVITY: Record<CropRegion, string> = { CENTER: "g_center", TOP: "g_north", BOTTOM: "g_south", LEFT: "g_west", RIGHT: "g_east" };
const CLOUDINARY_FORMAT: Record<ImageContentType, string> = { JPG: "f_jpg", PNG: "f_png", WEBP: "f_webp" };
const IMGPROXY_GRAVITY: Record<CropRegion, string> = { CENTER: "ce", TOP: "no", BOTTOM: "so", LEFT: "we", RIGHT: "ea" };
const IMGPROXY_EXTENSION: Record<ImageContentType, string> = { JPG: "jpg", PNG: "png", WEBP: "webp" };

function boundedInt(name: string, value: number | null | undefined, min: number, max: number): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (!Number.isInteger(value) || value < min || value > max) throw new ImageTransformError(`${name} must be an integer between ${min} and ${max}`);
  return value;
}

/** null when nothing is asked; throws ImageTransformError for maxWidth/maxHeight outside 1..5760 or scale outside 1..3. */
export function parseImageTransform(
  input: { maxWidth?: number | null; maxHeight?: number | null; crop?: string | null; scale?: number | null; preferredContentType?: string | null } | null | undefined,
): ImageResize | null {
  if (!input) return null;
  const maxWidth = boundedInt("maxWidth", input.maxWidth, MIN_SIDE, MAX_SIDE);
  const maxHeight = boundedInt("maxHeight", input.maxHeight, MIN_SIDE, MAX_SIDE);
  const scale = boundedInt("scale", input.scale, MIN_SCALE, MAX_SCALE) ?? 1;
  const resize: ImageResize = {};
  if (maxWidth !== undefined) resize.width = maxWidth * scale;
  if (maxHeight !== undefined) resize.height = maxHeight * scale;
  if (resize.width !== undefined && resize.height !== undefined && input.crop && CROP_REGIONS.includes(input.crop)) resize.crop = input.crop as CropRegion;
  if (input.preferredContentType && CONTENT_TYPES.includes(input.preferredContentType)) resize.format = input.preferredContentType as ImageContentType;
  return resize.width === undefined && resize.height === undefined && resize.format === undefined ? null : resize;
}

/** Applies the port, returning the source untouched when resize is null. */
export function transformedUrl(port: ImageTransformPort, source: string, resize: ImageResize | null): string {
  return resize ? port.url(source, resize) : source;
}

/**
 * The smallest bucket at or above `width`; above every bucket, `width` itself. Never below the request: a bucket past 5760 snaps to
 * 5760 at most, and a width already past 5760 (maxWidth times scale) is left as asked.
 */
export function snapWidth(width: number, buckets: readonly number[] = CANONICAL_WIDTHS): number {
  let best: number | undefined;
  for (const bucket of buckets) if (Number.isInteger(bucket) && bucket >= width && (best === undefined || bucket < best)) best = bucket;
  return best === undefined ? width : Math.max(width, Math.min(best, MAX_SIDE));
}

/** Applies `snapWidths` to a resize. With both sides the height grows by the same factor, so a crop keeps its aspect ratio. */
export function snapResize(resize: ImageResize, buckets: readonly number[] | undefined): ImageResize {
  if (!buckets?.length || resize.width === undefined) return resize;
  const width = snapWidth(resize.width, buckets);
  if (width === resize.width) return resize;
  const snapped: ImageResize = { ...resize, width };
  if (resize.height !== undefined) snapped.height = Math.max(resize.height, Math.min(MAX_SIDE, Math.round((resize.height * width) / resize.width)));
  return snapped;
}

function isNoop(resize: ImageResize): boolean {
  return resize.width === undefined && resize.height === undefined && resize.format === undefined;
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

export function noTransform(): ImageTransformPort {
  return { kind: "none", url: (source) => source };
}

export function cloudflareTransform(opts: { zoneUrl: string } & ImageDeliveryOptions): ImageTransformPort {
  const zone = parseUrl(opts.zoneUrl);
  if (!zone || (zone.protocol !== "https:" && zone.protocol !== "http:")) throw new ImageTransformError("zoneUrl must be an http(s) URL");
  const base = opts.zoneUrl.replace(/\/+$/, "");
  return {
    kind: "cloudflare",
    url(source, asked) {
      const resize = snapResize(asked, opts.snapWidths);
      const cropping = resize.crop !== undefined;
      const format = resize.format ? CLOUDFLARE_FORMAT[resize.format] : undefined;
      const options: string[] = [];
      if (resize.width !== undefined) options.push(`width=${resize.width}`);
      if (resize.height !== undefined) options.push(`height=${resize.height}`);
      if (resize.width !== undefined || resize.height !== undefined) options.push(cropping ? "fit=cover" : "fit=scale-down");
      const gravity = resize.crop ? CLOUDFLARE_GRAVITY[resize.crop] : undefined;
      if (gravity) options.push(`gravity=${gravity}`);
      if (format) options.push(`format=${format}`);
      // Only when no content type was asked: an asked PNG, which Cloudflare cannot output, keeps the source format as before.
      else if (opts.autoFormat && !resize.format && options.length > 0) options.push("format=auto");
      if (options.length === 0) return source;
      // A path on the zone's own origin stays a path; anything else rides along as an absolute URL.
      let target: string;
      if (source.startsWith("/") && !source.startsWith("//")) target = source.slice(1);
      else {
        const parsed = parseUrl(source);
        if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) return source;
        target = parsed.origin === zone.origin ? `${parsed.pathname}${parsed.search}`.slice(1) : source;
      }
      return `${base}/cdn-cgi/image/${options.join(",")}/${target}`;
    },
  };
}

// Cloudinary transformation parameter keys, used to tell existing components (`f_auto,q_auto`) from a folder in the public id.
const CLOUDINARY_COMPONENT_PART = /^(?:\$[a-z]\w*|(?:a|ac|af|ar|b|bo|br|c|co|d|dl|dn|dpr|du|e|eo|f|fl|fn|fps|g|h|if|ki|l|o|p|pg|q|r|so|sp|t|u|vc|w|x|y|z))_/;
const CLOUDINARY_VERSION = /^v\d+$/;

export function cloudinaryTransform(opts: { cloudName: string } & ImageDeliveryOptions): ImageTransformPort {
  if (!opts.cloudName) throw new ImageTransformError("cloudName is required");
  const host = "https://res.cloudinary.com";
  const uploadPrefix = `/${encodeURIComponent(opts.cloudName)}/image/upload/`;
  const fetchPrefix = `${host}/${encodeURIComponent(opts.cloudName)}/image/fetch/`;
  return {
    kind: "cloudinary",
    url(source, asked) {
      if (isNoop(asked)) return source;
      const resize = snapResize(asked, opts.snapWidths);
      const auto = opts.autoFormat && !resize.format;
      const parts: string[] = [];
      if (resize.width !== undefined || resize.height !== undefined) parts.push(resize.crop ? "c_fill" : "c_limit");
      if (resize.format) parts.push(CLOUDINARY_FORMAT[resize.format]);
      else if (auto) parts.push("f_auto");
      if (resize.crop) parts.push(CLOUDINARY_GRAVITY[resize.crop]);
      if (resize.height !== undefined) parts.push(`h_${resize.height}`);
      if (auto) parts.push("q_auto");
      if (resize.width !== undefined) parts.push(`w_${resize.width}`);
      const component = parts.join(",");

      const parsed = parseUrl(source);
      if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) return source;
      if (parsed.origin === host && parsed.pathname.startsWith(uploadPrefix)) {
        const segments = parsed.pathname.slice(uploadPrefix.length).split("/");
        const version = segments.findIndex((segment) => CLOUDINARY_VERSION.test(segment));
        let existing = version;
        if (version < 0) {
          // No version: leading segments that look like transformations, never the last one (the public id).
          existing = 0;
          while (existing < segments.length - 1 && segments[existing]!.split(",").every((part) => CLOUDINARY_COMPONENT_PART.test(part))) existing++;
        }
        segments.splice(existing, 0, component);
        return `${host}${uploadPrefix}${segments.join("/")}${parsed.search}`;
      }
      return `${fetchPrefix}${component}/${encodeURIComponent(source)}`;
    },
  };
}

function hexBytes(name: string, value: string): Buffer {
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(value)) throw new ImageTransformError(`${name} must be a hex string`);
  return Buffer.from(value, "hex");
}

/** imgproxy URL signature: base64url (no padding) of HMAC-SHA256(key, salt + path), key and salt hex-encoded, path with its leading slash. */
export function signImgproxyPath(key: string, salt: string, path: string): string {
  return createHmac("sha256", hexBytes("key", key)).update(hexBytes("salt", salt)).update(path).digest("base64url");
}

/**
 * imgproxy negotiates the format itself: with IMGPROXY_AUTO_AVIF / IMGPROXY_AUTO_WEBP it answers AVIF or WebP
 * to a browser that accepts them, for any URL without an extension. So `autoFormat` changes nothing here: with no content type asked
 * the URL has no extension, and an asked one is kept.
 */
export function imgproxyTransform(opts: { baseUrl: string; key?: string; salt?: string } & ImageDeliveryOptions): ImageTransformPort {
  const base = opts.baseUrl.replace(/\/+$/, "");
  if (!parseUrl(base)) throw new ImageTransformError("baseUrl must be an absolute URL");
  const { key, salt } = opts;
  if (Boolean(key) !== Boolean(salt)) throw new ImageTransformError("imgproxy needs both key and salt, or neither");
  if (key && salt) {
    // Fail at construction, not on the first image.
    hexBytes("key", key);
    hexBytes("salt", salt);
  }
  return {
    kind: "imgproxy",
    url(source, asked) {
      if (isNoop(asked)) return source;
      const resize = snapResize(asked, opts.snapWidths);
      if (!/^[a-z][a-z0-9+.-]*:/i.test(source)) return source;
      const size = `${resize.width ?? 0}:${resize.height ?? 0}`;
      const options = resize.crop ? `rs:fill:${size}:0/g:${IMGPROXY_GRAVITY[resize.crop]}` : `rs:fit:${size}:0`;
      const extension = resize.format ? `.${IMGPROXY_EXTENSION[resize.format]}` : "";
      const path = `/${options}/${Buffer.from(source).toString("base64url")}${extension}`;
      return `${base}/${key && salt ? signImgproxyPath(key, salt, path) : "insecure"}${path}`;
    },
  };
}
