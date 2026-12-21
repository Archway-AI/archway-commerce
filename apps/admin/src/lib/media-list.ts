// The product page's media list: what adding by URL, moving, captioning, uploading and saving do to it. Pure, so it is tested without a browser.
import type { ProductDetail, ProductMediaItem } from "./engine-types.ts";
import type { AdminApiResult } from "./product-save.ts";

export const mediaPreviewUrl = (url: string) => url.replace(/^(?:https?:\/\/[^/?#]+)?\/media\//, "/api/media/");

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
  if (items.some((i) => i.url === url)) return { ok: false, error: "That image is already on this product." };
  return { ok: true, items: [...items, { url, alt: title }] };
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

/** The body of PUT /products/:id/media: the whole list, in order. */
export const mediaPayload = (items: ProductMediaItem[], title: string) => ({
  media: items.map((m) => ({ originalSource: m.url, alt: m.alt?.trim() || title || null })),
  replace: true as const,
});

export type MediaCommitOutcome =
  | { kind: "ok"; items: ProductMediaItem[]; savedItems: ProductMediaItem[]; message: string }
  | { kind: "pending"; items: ProductMediaItem[]; savedItems: ProductMediaItem[]; requestId: string; reason: string }
  | { kind: "error"; items: ProductMediaItem[]; savedItems: ProductMediaItem[]; message: string };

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
    added.push({ url: up.url, alt: title || file.name, mimeType: up.mimeType });
  }

  if (added.length === 0) {
    return {
      kind: "error",
      items: savedItems,
      savedItems,
      message: uploadErrors.join(" ") || "Could not upload image.",
    };
  }

  const nextList = [...savedItems, ...added];
  if (mode === "create" || !productId) {
    if (uploadErrors.length > 0) {
      return {
        kind: "error",
        items: nextList,
        savedItems: nextList,
        message: `${uploadErrors.join(" ")} (${added.length} other image${added.length === 1 ? "" : "s"} staged until you create the product.)`,
      };
    }
    return {
      kind: "ok",
      items: nextList,
      savedItems: nextList,
      message: `Staged ${added.length} image${added.length === 1 ? "" : "s"}. Saves when you create this product.`,
    };
  }

  const attach = await commitProductMedia(
    api,
    productId,
    nextList,
    savedItems,
    title,
    `Uploaded and saved ${added.length} image${added.length === 1 ? "" : "s"}.`,
  );
  if (attach.kind === "pending") return attach;
  if (attach.kind === "error") {
    const prefix = `Image${added.length === 1 ? "" : "s"} uploaded, but could not attach to product: `;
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
      message: `${uploadErrors.join(" ")} (${added.length} other image${added.length === 1 ? "" : "s"} attached.)`,
    };
  }
  return attach;
}
