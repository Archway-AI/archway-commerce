"use client";

// Upload images, videos and 3D models or add them by URL, then edit alt text and posters, reorder or remove them.
import { useRef, useState, type ChangeEvent, type KeyboardEvent } from "react";
import { SidePanel } from "@archwayai/ui/ui";
import { Box, Download, ExternalLink, Film, Plus, Upload } from "lucide-react";
import { Badge } from "../../../components/ui/badge.tsx";
import { Button } from "../../../components/ui/button.tsx";
import { Input } from "../../../components/ui/input.tsx";
import type { ProductMediaItem } from "../../../lib/engine-types.ts";
import {
  addExternalVideo, addMediaUrl, featuredIndex, isExternalVideoUrl, MEDIA_ACCEPT, mediaKind, mediaKindName, mediaPreviewUrl, mediaThumbUrl, POSTER_ERROR,
  posterUrl, setMediaAlt, setMediaPoster,
} from "../../../lib/media-list.ts";

/** A small still of any media: its picture, or an icon for a video or 3D model without one. */
export function MediaThumb({ item, alt }: { item: ProductMediaItem; alt: string }) {
  const src = mediaThumbUrl(item);
  // eslint-disable-next-line @next/next/no-img-element
  if (src) return <img src={src} alt={alt} className="size-full object-cover" />;
  const Icon = mediaKind(item) === "model_3d" ? Box : Film;
  return (
    <span role="img" aria-label={alt} className="flex size-full items-center justify-center text-muted">
      <Icon className="size-1/3 min-h-3.5 min-w-3.5" aria-hidden />
    </span>
  );
}

/** What a tile shows. A video from this shop plays here; an external one is a link, never a frame, and a 3D model is a download. */
function MediaBody({ item, title }: { item: ProductMediaItem; title: string }) {
  const kind = mediaKind(item);
  const alt = item.alt || title || `Product ${mediaKindName(item)}`;
  if (kind === "video") {
    return (
      <video
        controls
        preload="metadata"
        poster={mediaThumbUrl(item) ?? undefined}
        src={mediaPreviewUrl(item.url)}
        aria-label={alt}
        className="aspect-square size-full bg-hover object-contain"
      />
    );
  }
  const linkClass = "flex items-center justify-center gap-1 border-t border-line px-1 py-1 text-xs text-fg hover:underline";
  return (
    <>
      <div className="aspect-square w-full">
        <MediaThumb item={item} alt={alt} />
      </div>
      {kind === "external_video" && isExternalVideoUrl(item.url) && (
        <a href={item.url} target="_blank" rel="noopener noreferrer" className={linkClass}>
          <ExternalLink className="size-3" aria-hidden /> Open video
        </a>
      )}
      {kind === "model_3d" && (
        <a href={mediaPreviewUrl(item.url)} download rel="noopener noreferrer" className={linkClass}>
          <Download className="size-3" aria-hidden /> Download
        </a>
      )}
    </>
  );
}

const KIND_BADGE = { video: "Video", external_video: "External video", model_3d: "3D model" } as const;

export function ProductMedia({
  onDraft,
  items,
  title,
  uploading,
  saveMode = "immediate",
  onFiles,
  onChange,
  onCommit,
  onError,
}: {
  items: ProductMediaItem[];
  title: string;
  uploading: boolean;
  saveMode?: "immediate" | "deferred" | undefined;
  onFiles: (e: ChangeEvent<HTMLInputElement>) => void;
  /** The list changed on screen. */
  onDraft?: (dirty: boolean) => void;
  onChange: (items: ProductMediaItem[]) => void;
  /** The list is final (an add, move or removal, or an alt text left): save it. */
  onCommit: (items: ProductMediaItem[]) => void;
  onError: (message: string) => void;
}) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [url, setUrl] = useState("");
  const [poster, setPoster] = useState("");
  const [adding, setAdding] = useState<"url" | "video" | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const featured = featuredIndex(items);

  const commit = (next: ProductMediaItem[]) => {
    onChange(next);
    onCommit(next);
  };
  function move(from: number, to: number) {
    const next = [...items];
    next.splice(to, 0, ...next.splice(from, 1));
    commit(next);
    setSelected(to);
  }
  function addUrl() {
    const result = adding === "video" ? addExternalVideo(items, url, poster, title) : addMediaUrl(items, url, title);
    if (!result.ok) {
      onError(result.error);
      return;
    }
    setUrl("");
    setPoster("");
    setAdding(null);
    onDraft?.(false);
    commit(result.items);
  }
  function openForm(form: "url" | "video") {
    setUrl("");
    setPoster("");
    onDraft?.(false);
    setAdding((open) => (open === form ? null : form));
  }
  function commitPoster(item: ProductMediaItem) {
    if (item.previewUrl?.trim() && !posterUrl(item.previewUrl)) onError(POSTER_ERROR);
    else onCommit(items);
  }
  const onEnter = (e: KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addUrl();
    }
  };

  return (
    <div className="space-y-2 rounded-lg border border-line bg-[var(--ds-card)] p-4" aria-label="Photos" data-testid="product-media">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className={saveMode === "immediate" ? "text-sm font-semibold text-fg" : "text-sm font-medium text-fg"}>{saveMode === "immediate" ? "Photos" : "Media"}</span>
        <span className="text-xs text-muted" data-testid="media-save-scope">
          {saveMode === "immediate"
            ? "Media changes save immediately and are not undone by Discard."
            : "Media saves when you create this product."}
        </span>
      </div>
      <div className="flex flex-wrap items-start gap-2.5">
        {items.map((m, idx) => {
          const kind = mediaKind(m);
          const name = `${mediaKindName(m)} ${idx + 1}`;
          return (
          <div key={`${m.url}-${idx}`} className={`${kind === "video" ? "w-56" : "w-24"} space-y-1`} data-testid="media-tile" data-media-kind={kind}>
            <div className="group relative overflow-hidden rounded-[var(--radius-md)] border border-line bg-surface">
              <MediaBody item={m} title={title} />
              <div className="pointer-events-none absolute left-1 top-1 flex flex-col items-start gap-1">
                {kind !== "image" && (
                  <Badge variant="neutral" className="bg-bg/90 text-[10px] font-medium">{KIND_BADGE[kind]}</Badge>
                )}
                {idx === featured && (
                  <Badge variant="neutral" data-testid="featured-media-badge" className="sr-only">Featured</Badge>
                )}
              </div>
              <button type="button" disabled={uploading} aria-label={`Edit photos · ${name}`} onClick={() => setSelected(idx)}
                className={kind === "image" ? "absolute inset-0 cursor-pointer" : "absolute right-1 top-1 rounded bg-bg px-2 text-xs"}>
                {kind !== "image" && "Edit"}
              </button>
            </div>
          </div>
          );
        })}
        <input disabled={uploading} ref={fileRef} type="file" accept={MEDIA_ACCEPT} multiple aria-label="Upload product media" onChange={onFiles} className="sr-only" />
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={uploading}
            onClick={() => setSelected(items.length)}
            data-archway-action="cm.file.create"
            aria-label="Add media"
            className="flex size-24 cursor-pointer flex-col items-center justify-center gap-1 rounded-[var(--radius-sm)] border border-dashed border-line-strong bg-surface text-xs text-muted hover:border-fg hover:bg-hover hover:text-fg disabled:opacity-50"
          >
            {uploading ? <Upload className="size-4 animate-pulse" aria-hidden /> : <Plus className="size-5" aria-hidden />}

          </button>
        </div>
      </div>
      {selected !== null && (
        <SidePanel title="Photos" onClose={() => setSelected(null)}
          footer={<Button type="button" onClick={() => setSelected(null)}>Done</Button>}>
          <fieldset disabled={uploading} aria-busy={uploading} className="min-w-0 space-y-4">
            {saveMode === "immediate" && <p className="text-sm text-muted">Media changes save immediately and are not undone by Discard.</p>}
            {items[selected] && <>
              <MediaBody item={items[selected]} title={title} />
              <label className="grid gap-1 text-[13px] font-medium [&_input]:font-normal">Alt text
                <Input aria-label={`Alt text for photo ${selected + 1}`} value={items[selected].alt ?? ""}
                  onChange={e => onChange(setMediaAlt(items, selected, e.target.value))} onBlur={() => onCommit(items)} />
              </label>
              {mediaKind(items[selected]) !== "image" && <label className="grid gap-1 text-sm">Poster URL
                <Input value={items[selected].previewUrl ?? ""}
                  onChange={e => onChange(setMediaPoster(items, selected, e.target.value))}
                  onBlur={() => commitPoster(items[selected]!)} />
              </label>}
              <div className="flex flex-wrap gap-2">
                {mediaKind(items[selected]) === "image" && selected !== featured &&
                  <Button variant="secondary" type="button" onClick={() => move(selected, 0)}>Choose primary photo</Button>}
                {selected > 0 && <Button variant="secondary" type="button" onClick={() => move(selected, selected - 1)}>Move up</Button>}
                {selected < items.length - 1 && <Button variant="secondary" type="button" onClick={() => move(selected, selected + 1)}>Move down</Button>}
                <Button variant="secondary" type="button" onClick={() => {
                  commit(items.filter((_, i) => i !== selected));
                  setSelected(null);
                }}>Remove</Button>
              </div>
            </>}
            <Button type="button" variant="secondary" disabled={uploading} onClick={() => fileRef.current?.click()}>Upload photo</Button>
      <div className="flex flex-wrap gap-3">
          <button
            type="button"
            onClick={() => openForm("url")}
            aria-expanded={adding === "url"}
            className="text-xs text-muted underline hover:text-fg"
          >
            <span>Add from URL</span>
          </button>
          <button
            type="button"
            onClick={() => openForm("video")}
            aria-expanded={adding === "video"}
            className="text-xs text-muted underline hover:text-fg"
          >
            <span>Add video link</span>
          </button>
      </div>
      {adding && (
        <div className="flex max-w-xl flex-wrap gap-1.5 sm:flex-nowrap">
          <Input
            aria-label={adding === "video" ? "Video link" : "Image URL"}
            placeholder={adding === "video" ? "https://www.youtube.com/watch?v=... or https://vimeo.com/..." : "https://example.com/image.jpg"}
            value={url}
            onChange={(e) => { setUrl(e.target.value); onDraft?.(Boolean(e.target.value || poster)); }}
            onKeyDown={onEnter}
          />
          {adding === "video" && (
            <Input
              aria-label="Poster URL (optional)"
              placeholder="Poster URL (optional)"
              value={poster}
              onChange={(e) => { setPoster(e.target.value); onDraft?.(Boolean(e.target.value || url)); }}
              onKeyDown={onEnter}
            />
          )}
          <Button type="button" variant="secondary" size="sm" onClick={addUrl}>
            Add
          </Button>
        </div>
      )}
      <p className="text-xs text-muted">Accepts images (PNG, JPEG, WebP, GIF, AVIF) up to 5 MiB, videos (MP4, WebM) up to 25 MiB, 3D models (GLB, USDZ) up to 20 MiB, and YouTube or Vimeo links.</p>
          </fieldset>
        </SidePanel>
      )}
    </div>
  );
}
