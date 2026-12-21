// What a cm__media row shows, for every API that reads one: the still picture that stands for it, and the sources of a video or 3D model.
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { mediaKindOf, mimeForExtension } from "../storage/port.ts";
import { parseExternalVideo } from "./external-video.ts";
import type { ExternalVideo } from "./external-video.ts";

type MediaKind = "image" | "video" | "external_video" | "model_3d";
type StillSource<Id> = {
  kind: MediaKind; legacyId: Id; imageLegacyId: Id | null; url: string; alt: string | null; width: number | null; height: number | null;
  previewUrl: string | null; previewWidth: number | null; previewHeight: number | null;
};
/** A picture. One that is a preview has no ids: it is not an image of the shop's own. */
export type Still<Id> = { legacyId: Id | null; imageLegacyId: Id | null; url: string; alt: string | null; width: number | null; height: number | null };
type PlayableSource = { kind: MediaKind; url: string; mimeType: string | null; width: number | null; height: number | null; sources: unknown };
export type MediaSource = { url: string; mimeType: string; format: string; width: number | null; height: number | null };

// ---- still pictures ---------------------------------------------------------------------------

/** The picture for a media row: an image itself, else its preview. Null when it has none: a video or model file is never an image's address. */
export function stillOf<Id>(m: StillSource<Id>): Still<Id> | null {
  if (m.kind === "image") return m;
  return m.previewUrl ? { legacyId: null, imageLegacyId: null, url: m.previewUrl, alt: m.alt, width: m.previewWidth, height: m.previewHeight } : null;
}

/** A product's featured picture, from its media in order: the first image, else the first preview. */
export function featuredStill<Id>(list: readonly StillSource<Id>[]): Still<Id> | null {
  const pick = list.find((m) => m.kind === "image") ?? list.find((m) => m.previewUrl);
  return pick ? stillOf(pick) : null;
}

/** `stillOf(m).url` in SQL, for a cm__media row under the alias `m`. */
export const stillUrl = (alias: SQL) => sql`(case when ${alias}.kind = 'image' then ${alias}.url else ${alias}.preview_url end)`;
/** Whether a cm__media row under the alias has a still picture. */
export const hasStill = (alias: SQL) => sql`(${alias}.kind = 'image' or ${alias}.preview_url is not null)`;
/** The address of `featuredStill`, as a subquery over the cm__products row under the alias `p`. */
export const PRODUCT_STILL_URL = sql`(select ${stillUrl(sql`m`)} from base.cm__media m where m.org_id = p.org_id and m.product_id = p.id and ${hasStill(sql`m`)}
  order by (m.kind = 'image') desc, m.position, m.id limit 1)`;

// ---- video and model sources ------------------------------------------------------------------

const formatOf = (mimeType: string) => (mimeType === "model/vnd.usdz+zip" ? "usdz" : mimeType === "model/gltf-binary" ? "glb" : mimeType.split("/")[1] ?? "");

/** The stored `sources`, each with every field, in a fixed key order. */
export function storedSources(value: unknown): MediaSource[] {
  if (!Array.isArray(value)) return [];
  return value.filter((s) => typeof s?.url === "string" && typeof s.mimeType === "string").map((s) => ({
    url: s.url, mimeType: s.mimeType, format: s.format ?? formatOf(s.mimeType), width: s.width ?? null, height: s.height ?? null,
  }));
}

/** The type of the media's own file: what is stored when it fits the kind, else what its address says, else the kind's usual type. */
function ownMimeType(m: PlayableSource): string {
  const fromUrl = mimeForExtension(URL.parse(m.url)?.pathname ?? m.url);
  return [m.mimeType, fromUrl].find((mime) => mediaKindOf(mime) === m.kind) ?? (m.kind === "video" ? "video/mp4" : "model/gltf-binary");
}

/** The files a player may pick from: the stored sources, or the media's own file when there are none. */
export function playableSources(m: PlayableSource): MediaSource[] {
  const stored = storedSources(m.sources);
  if (stored.length) return stored;
  const mimeType = ownMimeType(m);
  return [{ url: m.url, mimeType, format: formatOf(mimeType), width: m.width, height: m.height }];
}

/** An external video's addresses and host. A row written before addresses were checked keeps its own. */
export const externalVideoOf = (url: string): ExternalVideo => parseExternalVideo(url) ?? { host: /vimeo/i.test(URL.parse(url)?.hostname ?? "") ? "VIMEO" : "YOUTUBE", embedUrl: url, originUrl: url };
