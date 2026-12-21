"use client";

// Upload images or add them by URL, then edit alt text, reorder or remove them.
import { useRef, useState, type ChangeEvent } from "react";
import { ArrowLeft, ArrowRight, Plus, Upload, X } from "lucide-react";
import { Badge } from "../../../components/ui/badge.tsx";
import { Button } from "../../../components/ui/button.tsx";
import { Input } from "../../../components/ui/input.tsx";
import type { ProductMediaItem } from "../../../lib/engine-types.ts";
import { addMediaUrl, mediaPreviewUrl, moveMedia, setMediaAlt } from "../../../lib/media-list.ts";

export function ProductMedia({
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
  onChange: (items: ProductMediaItem[]) => void;
  /** The list is final (an add, move or removal, or an alt text left): save it. */
  onCommit: (items: ProductMediaItem[]) => void;
  onError: (message: string) => void;
}) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [url, setUrl] = useState("");
  const [adding, setAdding] = useState(false);

  const commit = (next: ProductMediaItem[]) => {
    onChange(next);
    onCommit(next);
  };
  function addUrl() {
    const result = addMediaUrl(items, url, title);
    if (!result.ok) {
      onError(result.error);
      return;
    }
    setUrl("");
    setAdding(false);
    commit(result.items);
  }

  return (
    <div className="space-y-2" aria-label="Media" data-testid="product-media">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[13px] font-semibold text-fg">Media</span>
        <span className="text-xs text-muted" data-testid="media-save-scope">
          {saveMode === "immediate"
            ? "Media changes save immediately and are not undone by Discard."
            : "Media saves when you create this product."}
        </span>
      </div>
      <div className="flex flex-wrap items-start gap-2.5">
        {items.map((m, idx) => (
          <div key={`${m.url}-${idx}`} className="w-28 space-y-1" data-testid="media-tile">
            <div className="group relative overflow-hidden rounded-[var(--radius-md)] border border-line bg-surface">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={mediaPreviewUrl(m.url)} alt={m.alt || title || "Product image"} className="aspect-square size-full object-cover" />
              {idx === 0 && (
                <Badge
                  variant="neutral"
                  data-testid="featured-media-badge"
                  className="absolute bottom-1 left-1 bg-bg/90 text-[10px] font-medium"
                >
                  Featured
                </Badge>
              )}
              <button
                type="button"
                aria-label={`Remove image ${idx + 1}`}
                onClick={() => commit(items.filter((_, i) => i !== idx))}
                className="absolute right-1 top-1 flex size-5 cursor-pointer items-center justify-center rounded-full bg-fg/80 text-bg"
              >
                <X className="size-3" aria-hidden />
              </button>
            </div>
            <Input
              aria-label={`Alt text for image ${idx + 1}`}
              placeholder="Alt text"
              value={m.alt ?? ""}
              onChange={(e) => onChange(setMediaAlt(items, idx, e.target.value))}
              onBlur={() => onCommit(items)}
              className="h-7 text-xs"
            />
            <div className="flex justify-between">
              <button
                type="button"
                aria-label={`Move image ${idx + 1} earlier`}
                disabled={idx === 0}
                onClick={() => commit(moveMedia(items, idx, -1))}
                className="cursor-pointer rounded p-0.5 text-muted hover:text-fg disabled:opacity-30"
              >
                <ArrowLeft className="size-3.5" aria-hidden />
              </button>
              <button
                type="button"
                aria-label={`Move image ${idx + 1} later`}
                disabled={idx === items.length - 1}
                onClick={() => commit(moveMedia(items, idx, 1))}
                className="cursor-pointer rounded p-0.5 text-muted hover:text-fg disabled:opacity-30"
              >
                <ArrowRight className="size-3.5" aria-hidden />
              </button>
            </div>
          </div>
        ))}
        <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/avif" multiple aria-label="Upload product media" onChange={onFiles} className="sr-only" />
        <div className="flex gap-2">
          <button
            type="button"
            disabled={uploading}
            onClick={() => fileRef.current?.click()}
            data-archway-action="cm.file.create"
            aria-label="Add media"
            className="flex size-24 cursor-pointer flex-col items-center justify-center gap-1 rounded-[var(--radius-sm)] border border-dashed border-line-strong bg-surface text-xs text-muted hover:border-fg hover:bg-hover hover:text-fg disabled:opacity-50"
          >
            {uploading ? <Upload className="size-4 animate-pulse" aria-hidden /> : <Plus className="size-5" aria-hidden />}
            <span>{uploading ? "Uploading..." : "Upload new"}</span>
          </button>
          <button
            type="button"
            onClick={() => setAdding((a) => !a)}
            aria-expanded={adding}
            className="flex size-24 cursor-pointer flex-col items-center justify-center gap-1 rounded-[var(--radius-sm)] border border-dashed border-line-strong bg-surface text-xs text-muted hover:border-fg hover:bg-hover hover:text-fg"
          >
            <Plus className="size-5" aria-hidden />
            <span>Add from URL</span>
          </button>
        </div>
      </div>
      {adding && (
        <div className="flex max-w-xl gap-1.5">
          <Input
            aria-label="Image URL"
            placeholder="https://example.com/image.jpg"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addUrl();
              }
            }}
          />
          <Button type="button" variant="secondary" size="sm" onClick={addUrl}>
            Add
          </Button>
        </div>
      )}
      <p className="text-xs text-muted">Accepts images (PNG, JPEG, WebP, GIF, AVIF).</p>
    </div>
  );
}
