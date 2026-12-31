// The URL the database stores for each demo catalogue image. An optional mapping file, kept outside this repository and named by
// CLOUDINARY_MAP_PATH, gives the hosted asset of a source image. Without a mapping file every image gets a placeholder URL; with one, an image it does not list is an error.
// The seeds and the conformance harness read it. Nothing here makes a network call.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { oraclePath } from "../../conformance/lib/oracle.ts";
import { settingsFromEnv } from "../../src/shop/settings.ts";

export type ImageKind = "product-image" | "collection-image" | "article-image" | "swatch";

export type MappedImage = {
  kind: ImageKind;
  /** Full public ID, which includes the asset folder: `<root>/products/<handle>/<file>`. */
  publicId: string;
  assetFolder: string;
  /** Canonical asset URL as the upload API returned it (versioned, original format and size). */
  secureUrl: string;
  /** What the database stores: `secureUrl` with `f_auto,q_auto`. The storefront loader adds the width. */
  deliveryUrl: string;
  width: number;
  height: number;
  format: string;
  bytes: number;
};

export type CloudinaryMapping = {
  cloudName: string;
  /** `<project>/<env>/<catalog>`: every asset lives under this folder. */
  root: string;
  /** Keyed by the source URL exactly as the catalogue serves it. */
  images: Record<string, MappedImage>;
  /** Set by loadMapping(): whether a mapping file was read. Not part of the file. */
  fromFile?: boolean;
};

function demoPublicBaseUrl(): string | null {
  const raw = settingsFromEnv(process.env).urls.publicUrl?.trim();
  if (!raw) return null;
  const parsed = URL.parse(raw);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return null;
  }
  return raw.replace(/\/+$/, "");
}

/** Where a demo image without a hosted asset points. Serves local SVG placeholders under `/media/demo/` when ARCHWAY_PUBLIC_URL is set. */
export function placeholderImageUrl(folder: string, slug: string, ext = "jpg"): string {
  const publicUrl = demoPublicBaseUrl();
  if (publicUrl) return `${publicUrl}/media/demo/${folder}/${slug}.svg`;
  return `https://media.archway.example/demo/${folder}/${slug}.${ext}`;
}

// Inserts the default transformation: `.../image/upload/v123/id` -> `.../image/upload/f_auto,q_auto/v123/id`.
export function deliveryUrl(secureUrl: string): string {
  const marker = "/image/upload/";
  const at = secureUrl.indexOf(marker);
  if (at < 0) throw new Error(`Not a Cloudinary image upload URL: ${secureUrl}`);
  return `${secureUrl.slice(0, at + marker.length)}f_auto,q_auto/${secureUrl.slice(at + marker.length)}`;
}

/** The mapping's place in the private oracle checkout. */
export const ORACLE_MAPPING = "mockshop/cloudinary-images.json";

/** The mapping file: CLOUDINARY_MAP_PATH, else the one in the private oracle checkout (ARCHWAY_ORACLE_DIR), else none. */
export function mappingPath(): string | null {
  const explicit = process.env.CLOUDINARY_MAP_PATH?.trim();
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`CLOUDINARY_MAP_PATH names no file: ${explicit}`);
    return explicit;
  }
  return oraclePath(ORACLE_MAPPING);
}

/** The mapping, or an empty one when there is no mapping file. */
export function loadMapping(): CloudinaryMapping {
  const path = mappingPath();
  if (!path) return { cloudName: "demo", root: "archway-commerce/demo", images: {}, fromFile: false };
  return { ...JSON.parse(readFileSync(path, "utf8")) as CloudinaryMapping, fromFile: true };
}

// Source URL -> the URL the database stores: the hosted asset, or, when there is no mapping, a placeholder named by a hash of the source URL.
// A mapping that does not list the image is stale, so that throws. The source URL itself is never stored.
export function storedImageUrl(mapping: CloudinaryMapping, sourceUrl: string): string {
  const entry = mapping.images[sourceUrl];
  if (entry) return entry.deliveryUrl;
  if (mapping.fromFile || Object.keys(mapping.images).length > 0) throw new Error(`No hosted image mapping for ${sourceUrl} in ${mapping.root}`);
  const slug = createHash("sha256").update(sourceUrl).digest("hex").slice(0, 16);
  const ext = /\.(jpg|png|webp)(?:[?#]|$)/i.exec(sourceUrl)?.[1].toLowerCase();
  return placeholderImageUrl("catalog", slug, ext);
}

// Stored URL -> source URL, for the conformance harness only.
export function sourceUrlIndex(mapping: CloudinaryMapping): Map<string, string> {
  const index = new Map<string, string>();
  for (const [source, entry] of Object.entries(mapping.images)) {
    const clash = index.get(entry.deliveryUrl);
    if (clash) throw new Error(`${source} and ${clash} map to the same Cloudinary URL ${entry.deliveryUrl}`);
    index.set(entry.deliveryUrl, source);
  }
  return index;
}
