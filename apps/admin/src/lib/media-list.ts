// The product page's media list: what adding by URL, moving, captioning, uploading and saving do to it. Pure, so it is tested without a browser.
import type { ProductDetail, ProductMediaItem, ProductMediaKind } from "./engine-types.ts";
import type { AdminApiResult } from "./product-save.ts";

export const mediaPreviewUrl = (url: string) => url.replace(/^(?:https?:\/\/[^/?#]+)?\/media\//, "/api/media/");

const MIB = 1024 * 1024;
/** What an upload may be: the engine's list (src/storage/port.ts), which decides. */
const UPLOADS: Record<string, { kind: Exclude<ProductMediaKind, "external_video">; mimeType: string }> = {
  png: { kind: "image", mimeType: "image/png" },
  jpg: { kind: "image", mimeType: "image/jpeg" },
  jpeg: { kind: "image", mimeType: "image/jpeg" },
  webp: { kind: "image", mimeType: "image/webp" },
  gif: { kind: "image", mimeType: "image/gif" },
  avif: { kind: "image", mimeType: "image/avif" },
  mp4: { kind: "video", mimeType: "video/mp4" },
  m4v: { kind: "video", mimeType: "video/mp4" },
  webm: { kind: "video", mimeType: "video/webm" },
  glb: { kind: "model_3d", mimeType: "model/gltf-binary" },
  usdz: { kind: "model_3d", mimeType: "model/vnd.usdz+zip" },
};
const UPLOAD_MIB = { image: 5, video: 25, model_3d: 20 } as const;
const KIND_NAME: Record<ProductMediaKind, string> = { image: "image", video: "video", external_video: "external video", model_3d: "3D model" };

/** The file input's `accept`. Browsers know no type for .glb and .usdz, so models are named by extension. */
export const MEDIA_ACCEPT = "image/png,image/jpeg,image/webp,image/gif,image/avif,video/mp4,video/webm,.glb,.usdz";

const uploadTypeOf = (nameOrUrl: string) => {
  const ext = /\.([a-z0-9]+)$/i.exec(nameOrUrl.replace(/[?#].*$/, ""))?.[1]?.toLowerCase() ?? "";
  return Object.hasOwn(UPLOADS, ext) ? UPLOADS[ext] : undefined;
};

export const mediaKind = (item: Pick<ProductMediaItem, "kind">): ProductMediaKind => item.kind ?? "image";
export const mediaKindName = (item: Pick<ProductMediaItem, "kind">): string => KIND_NAME[mediaKind(item)];

/** The address to put in an `<img>` for an item, or null when it has no picture. A video or model file is never one. */
export function mediaThumbUrl(item: ProductMediaItem): string | null {
  const url = mediaKind(item) === "image" ? item.url : item.previewUrl;
  return url ? mediaPreviewUrl(url) : null;
}

/** The place of the item whose picture stands for the product, as the engine picks it: the first image, else the first preview. -1 when none has one. */
export function featuredIndex(items: readonly ProductMediaItem[]): number {
  const image = items.findIndex((m) => mediaKind(m) === "image");
  return image >= 0 ? image : items.findIndex((m) => Boolean(m.previewUrl));
}

/** Why a picked file cannot be uploaded, before it is sent, or null. */
export function uploadProblem(file: Pick<File, "name" | "size">): string | null {
  const kind = uploadTypeOf(file.name)?.kind;
  if (!kind || file.size <= UPLOAD_MIB[kind] * MIB) return null;
  return `${file.name} is too large. A ${KIND_NAME[kind]} can be up to ${UPLOAD_MIB[kind]} MiB.`;
}

const STORED_PATH = /^\/media\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(?:png|jpg|webp|gif|avif)$/i;

/** A preview picture's address as the engine takes it: https, or a stored file's own /media/ path. Null when it is neither. */
export function posterUrl(raw: string): string | null {
  const url = raw.trim();
  if (STORED_PATH.test(url)) return url;
  const parsed = URL.parse(url);
  if (!parsed || parsed.username || parsed.password) return null;
  if ((uploadTypeOf(parsed.pathname)?.kind ?? "image") !== "image") return null;
  if (parsed.protocol === "https:") return url;
  return parsed.protocol === "http:" && STORED_PATH.test(parsed.pathname) ? parsed.pathname : null;
}
export const POSTER_ERROR = "Enter an image address that starts with https:// for the poster.";

/** Whether an address is a YouTube or Vimeo video's. The engine reads it again and stores the address it builds from the video's id. */
export function isExternalVideoUrl(raw: string): boolean {
  const url = URL.parse(raw.trim());
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port) return false;
  const path = url.pathname.replace(/\/+$/, "");
  if (url.hostname === "youtu.be") return /^\/[\w-]{11}$/.test(path);
  if (url.hostname === "youtube.com" || url.hostname === "www.youtube.com") {
    return path === "/watch" ? /^[\w-]{11}$/.test(url.searchParams.get("v") ?? "") : /^\/(?:embed|shorts|live)\/[\w-]{11}$/.test(path);
  }
  if (url.hostname === "vimeo.com") return /^\/\d{1,12}(?:\/[0-9a-f]{6,40})?$/i.test(path);
  return url.hostname === "player.vimeo.com" && /^\/video\/\d{1,12}$/.test(path);
}

export function addExternalVideo(
  items: ProductMediaItem[],
  raw: string,
  poster: string,
  title: string,
): { ok: true; items: ProductMediaItem[] } | { ok: false; error: string } {
  const url = raw.trim();
  if (!isExternalVideoUrl(url)) return { ok: false, error: "Enter a YouTube or Vimeo video address that starts with https://." };
  if (items.some((i) => i.url === url)) return { ok: false, error: "That video is already on this product." };
  const previewUrl = poster.trim() ? posterUrl(poster) : null;
  if (poster.trim() && !previewUrl) return { ok: false, error: POSTER_ERROR };
  return { ok: true, items: [...items, { url, alt: title, kind: "external_video", previewUrl }] };
}

export type MediaApiCaller = <T>(
  path: string,
  init: { method: "GET" | "PUT"; body?: unknown },
) => Promise<AdminApiResult<T>>;

export function addMediaUrl(
  items: ProductMediaItem[],
  raw: string,
  title: string,
): { ok: true; items: ProductMediaItem[] } | { ok: false; error: string } {
  const url = raw.trim();
  let parsed: URL | null = null;
  try {
    parsed = new URL(url);
  } catch {
    /* falls through */
  }
  if (!parsed || !/^https?:$/.test(parsed.protocol)) {
    return { ok: false, error: "Enter a web address that starts with http:// or https://." };
  }
  if (isExternalVideoUrl(url)) return addExternalVideo(items, url, "", title);
  if (items.some((i) => i.url === url)) return { ok: false, error: "That image is already on this product." };
  const type = uploadTypeOf(parsed.pathname);
  return { ok: true, items: [...items, { url, alt: title, ...(type && type.kind !== "image" ? type : {}) }] };
}

export function moveMedia(items: ProductMediaItem[], index: number, by: -1 | 1): ProductMediaItem[] {
  const to = index + by;
  if (to < 0 || to >= items.length) return items;
  const next = [...items];
  [next[index], next[to]] = [next[to]!, next[index]!];
  return next;
}

export const setMediaAlt = (items: ProductMediaItem[], index: number, alt: string): ProductMediaItem[] =>
  items.map((m, i) => (i === index ? { ...m, alt } : m));

export const setMediaPoster = (items: ProductMediaItem[], index: number, previewUrl: string): ProductMediaItem[] =>
  items.map((m, i) => (i === index ? { ...m, previewUrl: previewUrl || null } : m));

/** The preview to send: null clears it. One the engine would refuse is left out, which keeps what is stored. */
function previewField(m: ProductMediaItem): { previewUrl?: string | null } {
  if (!m.previewUrl?.trim()) return { previewUrl: null };
  const previewUrl = posterUrl(m.previewUrl);
  return previewUrl ? { previewUrl } : {};
}

/** The body of PUT /products/:id/media: the whole list, in order. An image is sent without a kind, the engine's default. */
export const mediaPayload = (items: ProductMediaItem[], title: string) => ({
  media: items.map((m) => ({
    originalSource: m.url,
    alt: m.alt?.trim() || title || null,
    ...(mediaKind(m) === "image" ? {} : { kind: mediaKind(m), ...previewField(m) }),
  })),
  replace: true as const,
});

export type MediaCommitOutcome =
  | { kind: "ok"; items: ProductMediaItem[]; savedItems: ProductMediaItem[]; message: string }
  | { kind: "pending"; items: ProductMediaItem[]; savedItems: ProductMediaItem[]; requestId: string; reason: string }
  | { kind: "error"; items: ProductMediaItem[]; savedItems: ProductMediaItem[]; message: string };

export type MediaCommitResolution = {
  /** True when no newer local edit or commit happened while this commit was in flight. */
  isLatest: boolean;
  /** True when another commit is already queued behind this one. */
  hasQueued: boolean;
};

export type MediaCommitQueue = {
  noteLocalChange(): number;
  hasPending(): boolean;
  getSaved(): ProductMediaItem[];
  setSaved(items: ProductMediaItem[]): void;
  enqueue(
    run: (savedItems: ProductMediaItem[]) => Promise<MediaCommitOutcome | null>,
    onSettled: (outcome: MediaCommitOutcome, resolution: MediaCommitResolution) => void,
    onThrow: (savedItems: ProductMediaItem[], resolution: MediaCommitResolution) => void,
  ): Promise<void>;
};

/**
 * Hydrates newly persisted server `id`s onto in-progress local media items without clobbering
 * newer local edits (for example alt text typed while an earlier URL add was still saving).
 */
export function mergePersistedMediaIds(
  current: readonly ProductMediaItem[],
  persisted: readonly ProductMediaItem[],
): ProductMediaItem[] {
  const idByUrl = new Map<string, string>();
  for (const item of persisted) {
    if (item.id && !idByUrl.has(item.url)) idByUrl.set(item.url, item.id);
  }
  return current.map((item) => {
    if (item.id) return item;
    const id = idByUrl.get(item.url);
    return id ? { ...item, id } : item;
  });
}

/**
 * Merges a completed upload batch into a newer local draft without restoring removed tiles or
 * clobbering newer local caption edits. Appends only URLs newly added by the upload (`savedItems`
 * minus `beforeUploadSaved`) that are not already present in `current`.
 */
export function mergeUploadedMediaIntoDraft(
  current: readonly ProductMediaItem[],
  beforeUploadSaved: readonly ProductMediaItem[],
  afterUploadSaved: readonly ProductMediaItem[],
): ProductMediaItem[] {
  const hydrated = mergePersistedMediaIds(current, afterUploadSaved);
  const preExistingUrls = new Set(beforeUploadSaved.map((m) => m.url));
  const currentUrls = new Set(hydrated.map((m) => m.url));
  const newlyUploaded = afterUploadSaved.filter((m) => !preExistingUrls.has(m.url) && !currentUrls.has(m.url));
  return newlyUploaded.length > 0 ? [...hydrated, ...newlyUploaded] : hydrated;
}

/**
 * Rebases a queued media list onto `latestSaved` at execution time so items added asynchronously
 * by an earlier queued upload (whose URLs were not visible when this edit was queued) are not
 * deleted by `replace: true`, while items explicitly removed by the user stay removed.
 */
export function rebaseQueuedMediaList(
  knownUrlsAtEnqueue: ReadonlySet<string>,
  targetList: readonly ProductMediaItem[],
  latestSaved: readonly ProductMediaItem[],
): ProductMediaItem[] {
  const targetUrls = new Set(targetList.map((m) => m.url));
  const addedSinceEnqueue = latestSaved.filter((m) => !knownUrlsAtEnqueue.has(m.url) && !targetUrls.has(m.url));
  return addedSinceEnqueue.length > 0 ? [...targetList, ...addedSinceEnqueue] : [...targetList];
}

/**
 * Serializes immediate product-media mutations in strict FIFO order and tracks a monotonic local
 * edit version so an earlier HTTP response never overwrites a newer caption, reorder, or upload.
 */
export function createMediaCommitQueue(initialSaved: ProductMediaItem[]): MediaCommitQueue {
  let savedItems = initialSaved;
  let localVersion = 0;
  let pendingCount = 0;
  let tail: Promise<void> = Promise.resolve();

  return {
    noteLocalChange() {
      localVersion += 1;
      return localVersion;
    },
    hasPending() {
      return pendingCount > 0;
    },
    getSaved() {
      return savedItems;
    },
    setSaved(items: ProductMediaItem[]) {
      savedItems = items;
    },
    enqueue(run, onSettled, onThrow) {
      localVersion += 1;
      const seq = localVersion;
      pendingCount += 1;
      const task = tail.then(async () => {
        try {
          const outcome = await run(savedItems);
          if (outcome) {
            savedItems = outcome.savedItems;
            pendingCount -= 1;
            onSettled(outcome, { isLatest: seq === localVersion, hasQueued: pendingCount > 0 });
            return;
          }
          pendingCount -= 1;
        } catch {
          pendingCount -= 1;
          onThrow(savedItems, { isLatest: seq === localVersion, hasQueued: pendingCount > 0 });
        }
      });
      tail = task.catch(() => {});
      return task;
    },
  };
}

export type MediaFileUploadResult =
  | { ok: true; fileId?: string | undefined; url: string; mimeType?: string | undefined }
  | { ok: false; error: string };

/**
 * Persists an edited product's media list immediately via PUT /products/:id/media.
 * On error or pending approval, reverts displayed tiles to `savedItems` so UI state matches server state.
 * On success, refreshes `/products/:id` to hydrate persisted `cm__media.id` values (distinct from `cm__files.id`).
 */
export async function commitProductMedia(
  api: MediaApiCaller,
  productId: string,
  nextList: ProductMediaItem[],
  savedItems: ProductMediaItem[],
  title: string,
  successMessage = "Saved product media.",
): Promise<MediaCommitOutcome> {
  const res = await api(`/products/${productId}/media`, {
    method: "PUT",
    body: mediaPayload(nextList, title),
  });
  if (res.pending) {
    return {
      kind: "pending",
      items: savedItems,
      savedItems,
      requestId: res.pending.requestId,
      reason: res.pending.reason,
    };
  }
  if (!res.ok) {
    return {
      kind: "error",
      items: savedItems,
      savedItems,
      message: res.error ?? "Could not update product media.",
    };
  }
  let persisted = nextList;
  const refreshed = await api<ProductDetail>(`/products/${productId}`, { method: "GET" }).catch(() => null);
  if (refreshed?.ok && Array.isArray(refreshed.data?.media)) {
    persisted = refreshed.data.media;
  }
  return { kind: "ok", items: persisted, savedItems: persisted, message: successMessage };
}

/**
 * Uploads selected files and, in edit mode, immediately attaches them to the product.
 * Guarantees that an attachment error or pending approval is never overwritten by an upload-success message.
 */
export async function uploadAndAttachMedia({
  files,
  savedItems,
  title,
  mode,
  productId,
  upload,
  api,
}: {
  files: readonly File[];
  savedItems: ProductMediaItem[];
  title: string;
  mode: "create" | "edit";
  productId?: string | undefined;
  upload: (file: File) => Promise<MediaFileUploadResult>;
  api: MediaApiCaller;
}): Promise<MediaCommitOutcome> {
  const added: ProductMediaItem[] = [];
  const uploadErrors: string[] = [];

  for (const file of files) {
    const up = await upload(file);
    if (!up.ok) {
      uploadErrors.push(up.error);
      continue;
    }
    const kind = uploadTypeOf(file.name)?.kind;
    added.push({ url: up.url, alt: title || file.name, mimeType: up.mimeType, ...(kind && kind !== "image" ? { kind } : {}) });
  }

  const noun = added.every((m) => mediaKind(m) === "image") ? "image" : "file";
  const count = `${added.length} ${noun}${added.length === 1 ? "" : "s"}`;
  if (added.length === 0) {
    return {
      kind: "error",
      items: savedItems,
      savedItems,
      message: uploadErrors.join(" ") || "Could not upload the file.",
    };
  }

  const nextList = [...savedItems, ...added];
  if (mode === "create" || !productId) {
    if (uploadErrors.length > 0) {
      return {
        kind: "error",
        items: nextList,
        savedItems: nextList,
        message: `${uploadErrors.join(" ")} (${added.length} other ${noun}${added.length === 1 ? "" : "s"} staged until you create the product.)`,
      };
    }
    return {
      kind: "ok",
      items: nextList,
      savedItems: nextList,
      message: `Staged ${count}. Saves when you create this product.`,
    };
  }

  const attach = await commitProductMedia(
    api,
    productId,
    nextList,
    savedItems,
    title,
    `Uploaded and saved ${count}.`,
  );
  if (attach.kind === "pending") return attach;
  if (attach.kind === "error") {
    const prefix = `${noun === "image" ? "Image" : "File"}${added.length === 1 ? "" : "s"} uploaded, but could not attach to product: `;
    const details = uploadErrors.length > 0 ? `${attach.message} ${uploadErrors.join(" ")}` : attach.message;
    return {
      kind: "error",
      items: attach.items,
      savedItems: attach.savedItems,
      message: `${prefix}${details}`,
    };
  }
  if (uploadErrors.length > 0) {
    return {
      kind: "error",
      items: attach.items,
      savedItems: attach.savedItems,
      message: `${uploadErrors.join(" ")} (${added.length} other ${noun}${added.length === 1 ? "" : "s"} attached.)`,
    };
  }
  return attach;
}
