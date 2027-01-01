"use client";

import { Dialog, DialogContent, DialogTitle } from "../../../../components/ui/dialog.tsx";
import { useRef, useState } from "react";
import {
  Check,
  Copy,
  Crop,
  Crosshair,
  FlipHorizontal2,
  FlipVertical2,
  Lock,
  RotateCcw,
  RotateCw,
  Scaling,
  Unlock,
  X,
} from "lucide-react";
import {
  ASPECT_PRESETS,
  clampFocalPoint,
  computeCropRect,
  computeResizedDimensions,
  fileNameFromUrl,
  filePreviewSrc,
  formatFileSize,
  type AdminFileItem,
  type AspectPresetKey,
} from "../../../../lib/files-editor.ts";

export function ImageEditorModal({
  file,
  onClose,
  onSaved,
}: {
  file: AdminFileItem;
  onClose: () => void;
  onSaved: () => void;
}) {
  const isImage = file.kind === "image";
  const previewSrc = filePreviewSrc(file.url);
  const name = fileNameFromUrl(file.url);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [tab, setTab] = useState<"crop" | "resize" | "focal">("crop");
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number }>({
    w: file.width ?? 0,
    h: file.height ?? 0,
  });
  const [preset, setPreset] = useState<AspectPresetKey>("free");
  const [orientation, setOrientation] = useState<"landscape" | "portrait">("landscape");
  const [rotation, setRotation] = useState(0);
  const [flipH, setFlipH] = useState(false);
  const [flipV, setFlipV] = useState(false);
  const [focal, setFocal] = useState({ x: 50, y: 50 });
  const [resizeW, setResizeW] = useState(file.width ?? 0);
  const [resizeH, setResizeH] = useState(file.height ?? 0);
  const [lockAspect, setLockAspect] = useState(true);
  const [altDraft, setAltDraft] = useState(file.alt ?? "");
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [copiedFocal, setCopiedFocal] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const rotatedDims =
    rotation % 180 === 0
      ? { w: naturalSize.w, h: naturalSize.h }
      : { w: naturalSize.h, h: naturalSize.w };

  const cropRect =
    rotatedDims.w > 0 && rotatedDims.h > 0
      ? computeCropRect(rotatedDims.w, rotatedDims.h, preset, orientation, focal)
      : null;

  const hasTransforms =
    preset !== "free" ||
    rotation !== 0 ||
    flipH ||
    flipV ||
    (naturalSize.w > 0 && (resizeW !== naturalSize.w || resizeH !== naturalSize.h));

  function resetTransforms() {
    setPreset("free");
    setOrientation("landscape");
    setRotation(0);
    setFlipH(false);
    setFlipV(false);
    setFocal({ x: 50, y: 50 });
    setResizeW(naturalSize.w);
    setResizeH(naturalSize.h);
    setError(null);
  }

  async function saveEditedCopy() {
    const img = imgRef.current;
    const canvas = canvasRef.current;
    if (!img || !canvas || naturalSize.w === 0 || naturalSize.h === 0) return;

    setSaving(true);
    setError(null);
    try {
      const rotW = rotation % 180 === 0 ? naturalSize.w : naturalSize.h;
      const rotH = rotation % 180 === 0 ? naturalSize.h : naturalSize.w;

      const stage = document.createElement("canvas");
      stage.width = rotW;
      stage.height = rotH;
      const sctx = stage.getContext("2d");
      if (!sctx) throw new Error("Canvas context unavailable");
      sctx.translate(rotW / 2, rotH / 2);
      sctx.rotate((rotation * Math.PI) / 180);
      sctx.scale(flipH ? -1 : 1, flipV ? -1 : 1);
      sctx.drawImage(img, -naturalSize.w / 2, -naturalSize.h / 2);

      const rect = computeCropRect(rotW, rotH, preset, orientation, focal);
      const outW = tab === "resize" && resizeW > 0 ? resizeW : rect.sw;
      const outH = tab === "resize" && resizeH > 0 ? resizeH : rect.sh;

      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Canvas context unavailable");
      ctx.drawImage(stage, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, outW, outH);

      const mime = file.mimeType === "image/jpeg" || file.mimeType === "image/webp" ? file.mimeType : "image/png";
      const ext = mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : "png";
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mime, 0.92));
      if (!blob) throw new Error("Could not export edited image (cross-origin images cannot be exported).");

      const base = name.replace(/\.[^.]+$/, "");
      const outFile = new File([blob], `${base}-edited.${ext}`, { type: mime });
      const form = new FormData();
      form.append("file", outFile);
      if (altDraft.trim()) form.append("alt", altDraft.trim());

      const res = await fetch("/api/admin/media/upload", { method: "POST", body: form });
      const json = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) throw new Error(json?.error ?? `Upload failed (HTTP ${res.status})`);
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save edited copy.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        showClose={false}
        aria-describedby={undefined}
        aria-label={`File preview and editor: ${name}`}
        className="flex h-dvh max-h-none w-full max-w-none flex-col rounded-none border-0 bg-bg text-fg"
      >
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
          <div className="min-w-0">
            <DialogTitle className="truncate font-mono text-sm font-semibold text-fg">{name}</DialogTitle>
            <p className="text-xs text-muted">
              {[
                file.mimeType ?? file.kind,
                naturalSize.w > 0 ? `${naturalSize.w} x ${naturalSize.h}px` : null,
                formatFileSize(file.sizeBytes),
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </div>
          <div className="flex items-center gap-2">
            {isImage && hasTransforms && (
              <button
                type="button"
                onClick={resetTransforms}
                className="rounded-[var(--radius-sm)] border border-line-strong px-3 py-1.5 text-xs font-medium text-fg hover:bg-hover"
              >
                Reset
              </button>
            )}
            {isImage && (
              <button
                type="button"
                disabled={saving || naturalSize.w === 0}
                onClick={() => void saveEditedCopy()}
                className="rounded-[var(--radius-sm)] bg-primary px-3 py-1.5 text-xs font-semibold text-on-primary hover:bg-primary-hover disabled:opacity-50"
              >
                {saving ? "Saving..." : "Save as new file"}
              </button>
            )}
            <button
              type="button"
              aria-label="Close editor"
              onClick={onClose}
              className="inline-flex size-8 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg"
            >
              <X className="size-4" aria-hidden />
            </button>
          </div>
        </header>

        <div className="grid min-h-0 flex-1 lg:grid-cols-[minmax(0,1fr)_320px]">
          <div className="relative flex items-center justify-center overflow-auto bg-bg p-6">
            {isImage ? (
              <div className="relative inline-block max-h-full max-w-full">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  ref={imgRef}
                  src={previewSrc}
                  alt={file.alt ?? name}
                  crossOrigin="anonymous"
                  onLoad={(e) => {
                    const el = e.currentTarget;
                    setNaturalSize({ w: el.naturalWidth, h: el.naturalHeight });
                    setResizeW(el.naturalWidth);
                    setResizeH(el.naturalHeight);
                  }}
                  onClick={(e) => {
                    if (tab !== "focal") return;
                    const rect = e.currentTarget.getBoundingClientRect();
                    const x = ((e.clientX - rect.left) / rect.width) * 100;
                    const y = ((e.clientY - rect.top) / rect.height) * 100;
                    setFocal(clampFocalPoint(x, y));
                  }}
                  style={{
                    transform: `rotate(${rotation}deg) scale(${flipH ? -1 : 1}, ${flipV ? -1 : 1})`,
                    aspectRatio:
                      preset !== "free" && cropRect ? `${cropRect.sw} / ${cropRect.sh}` : undefined,
                    objectFit: preset !== "free" ? "cover" : "contain",
                    objectPosition: `${focal.x}% ${focal.y}%`,
                  }}
                  className={`max-h-[72vh] max-w-full rounded border border-line transition-transform ${
                    tab === "focal" ? "cursor-crosshair" : ""
                  }`}
                />
                {tab === "focal" && (
                  <span
                    aria-hidden
                    style={{ left: `${focal.x}%`, top: `${focal.y}%` }}
                    className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-fg bg-bg p-1.5 shadow"
                  >
                    <Crosshair className="size-3.5 text-fg" />
                  </span>
                )}
                <canvas ref={canvasRef} className="hidden" />
              </div>
            ) : (
              <div className="max-w-md space-y-2 rounded-lg border border-line bg-surface p-6 text-center">
                <p className="font-mono text-sm text-fg">{name}</p>
                <p className="text-xs text-muted">Preview and transform controls are available for image files.</p>
                <a
                  href={file.url}
                  target="_blank"
                  rel="noreferrer"
                  className="mt-2 inline-block text-xs font-medium text-fg underline underline-offset-4"
                >
                  Open file in new tab
                </a>
              </div>
            )}
          </div>

          <aside className="flex flex-col gap-4 overflow-y-auto border-t border-line bg-surface p-4 lg:border-l lg:border-t-0">
            {error && (
              <div role="alert" className="banner banner-err text-xs">
                {error}
              </div>
            )}

            {isImage && (
              <div className="space-y-3">
                <div role="tablist" aria-label="Image editor tools" className="grid grid-cols-3 gap-1 rounded bg-bg p-1">
                  {([
                    ["crop", "Crop", Crop],
                    ["resize", "Resize", Scaling],
                    ["focal", "Focal", Crosshair],
                  ] as const).map(([key, label, Icon]) => (
                    <button
                      key={key}
                      type="button"
                      role="tab"
                      aria-selected={tab === key}
                      onClick={() => setTab(key)}
                      className={`flex items-center justify-center gap-1 rounded px-2 py-1.5 text-xs font-medium ${
                        tab === key ? "bg-hover text-fg" : "text-muted hover:text-fg"
                      }`}
                    >
                      <Icon className="size-3.5" aria-hidden />
                      {label}
                    </button>
                  ))}
                </div>

                {tab === "crop" && (
                  <div className="space-y-3 text-xs">
                    <div>
                      <p className="mb-1.5 font-medium text-fg">Aspect ratio</p>
                      <div className="grid grid-cols-2 gap-1.5">
                        {ASPECT_PRESETS.map((p) => (
                          <button
                            key={p.key}
                            type="button"
                            onClick={() => setPreset(p.key)}
                            className={`rounded border px-2 py-1.5 text-left ${
                              preset === p.key
                                ? "border-fg bg-hover text-fg"
                                : "border-line-strong text-fg hover:bg-hover"
                            }`}
                          >
                            {p.label}
                          </button>
                        ))}
                      </div>
                    </div>
                    {preset !== "free" && preset !== "1:1" && (
                      <div>
                        <p className="mb-1.5 font-medium text-fg">Orientation</p>
                        <div className="grid grid-cols-2 gap-1.5">
                          {(["landscape", "portrait"] as const).map((o) => (
                            <button
                              key={o}
                              type="button"
                              onClick={() => setOrientation(o)}
                              className={`rounded border px-2 py-1.5 capitalize ${
                                orientation === o
                                  ? "border-fg bg-hover text-fg"
                                  : "border-line-strong text-fg hover:bg-hover"
                              }`}
                            >
                              {o}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                    <div>
                      <p className="mb-1.5 font-medium text-fg">Transform</p>
                      <div className="grid grid-cols-4 gap-1.5">
                        <button
                          type="button"
                          aria-label="Rotate left 90 degrees"
                          onClick={() => setRotation((r) => (r + 270) % 360)}
                          className="flex flex-col items-center gap-1 rounded border border-line-strong p-2 text-fg hover:bg-hover"
                        >
                          <RotateCcw className="size-3.5" aria-hidden />
                          <span>-90°</span>
                        </button>
                        <button
                          type="button"
                          aria-label="Rotate right 90 degrees"
                          onClick={() => setRotation((r) => (r + 90) % 360)}
                          className="flex flex-col items-center gap-1 rounded border border-line-strong p-2 text-fg hover:bg-hover"
                        >
                          <RotateCw className="size-3.5" aria-hidden />
                          <span>+90°</span>
                        </button>
                        <button
                          type="button"
                          aria-label="Flip horizontal"
                          aria-pressed={flipH}
                          onClick={() => setFlipH((v) => !v)}
                          className={`flex flex-col items-center gap-1 rounded border p-2 ${
                            flipH ? "border-fg bg-hover text-fg" : "border-line-strong text-fg hover:bg-hover"
                          }`}
                        >
                          <FlipHorizontal2 className="size-3.5" aria-hidden />
                          <span>Flip H</span>
                        </button>
                        <button
                          type="button"
                          aria-label="Flip vertical"
                          aria-pressed={flipV}
                          onClick={() => setFlipV((v) => !v)}
                          className={`flex flex-col items-center gap-1 rounded border p-2 ${
                            flipV ? "border-fg bg-hover text-fg" : "border-line-strong text-fg hover:bg-hover"
                          }`}
                        >
                          <FlipVertical2 className="size-3.5" aria-hidden />
                          <span>Flip V</span>
                        </button>
                      </div>
                    </div>
                    {cropRect && (
                      <p className="text-muted">
                        Output dimensions: {cropRect.sw} x {cropRect.sh}px
                      </p>
                    )}
                  </div>
                )}

                {tab === "resize" && (
                  <div className="space-y-3 text-xs">
                    <div className="grid grid-cols-2 gap-2">
                      <label className="space-y-1 text-fg">
                        Width (px)
                        <input
                          type="number"
                          min={1}
                          max={8192}
                          value={resizeW || ""}
                          onChange={(e) => {
                            const next = computeResizedDimensions(
                              naturalSize.w || 1,
                              naturalSize.h || 1,
                              "width",
                              Number(e.target.value) || 1,
                              lockAspect,
                            );
                            setResizeW(next.width);
                            setResizeH(next.height);
                          }}
                          className="w-full rounded border border-line-strong bg-bg px-2 py-1.5 text-fg tabular-nums"
                        />
                      </label>
                      <label className="space-y-1 text-fg">
                        Height (px)
                        <input
                          type="number"
                          min={1}
                          max={8192}
                          value={resizeH || ""}
                          onChange={(e) => {
                            const next = computeResizedDimensions(
                              naturalSize.w || 1,
                              naturalSize.h || 1,
                              "height",
                              Number(e.target.value) || 1,
                              lockAspect,
                            );
                            setResizeW(next.width);
                            setResizeH(next.height);
                          }}
                          className="w-full rounded border border-line-strong bg-bg px-2 py-1.5 text-fg tabular-nums"
                        />
                      </label>
                    </div>
                    <button
                      type="button"
                      onClick={() => setLockAspect((v) => !v)}
                      className="inline-flex items-center gap-1.5 rounded border border-line-strong px-2.5 py-1.5 text-fg hover:bg-hover"
                    >
                      {lockAspect ? <Lock className="size-3.5" aria-hidden /> : <Unlock className="size-3.5" aria-hidden />}
                      {lockAspect ? "Aspect ratio locked" : "Aspect ratio unlocked"}
                    </button>
                  </div>
                )}

                {tab === "focal" && (
                  <div className="space-y-2 text-xs">
                    <p className="text-fg">
                      Click anywhere on the image to position the focal point for cropped frames.
                    </p>
                    <div className="flex items-center justify-between rounded border border-line bg-bg px-2.5 py-2 font-mono text-fg">
                      <span>object-position: {focal.x}% {focal.y}%</span>
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard?.writeText(`object-position: ${focal.x}% ${focal.y}%;`).catch(() => {});
                          setCopiedFocal(true);
                          setTimeout(() => setCopiedFocal(false), 1800);
                        }}
                        className="text-muted hover:text-fg"
                        aria-label="Copy focal point CSS"
                      >
                        {copiedFocal ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="space-y-3 border-t border-line pt-3 text-xs">
              <h3 className="font-semibold text-fg">File details</h3>
              <div>
                <label htmlFor="file-editor-alt" className="mb-1 block text-muted">
                  Alt text (used when saving a new copy)
                </label>
                <input
                  id="file-editor-alt"
                  type="text"
                  value={altDraft}
                  onChange={(e) => setAltDraft(e.target.value)}
                  placeholder="Describe this image for screen readers"
                  className="w-full rounded border border-line-strong bg-bg px-2.5 py-1.5 text-fg"
                />
              </div>
              <div>
                <p className="mb-1 text-muted">File URL</p>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    readOnly
                    value={file.url}
                    aria-label="File URL"
                    className="min-w-0 flex-1 rounded border border-line-strong bg-bg px-2 py-1 font-mono text-[11px] text-fg"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard?.writeText(file.url).catch(() => {});
                      setCopiedUrl(true);
                      setTimeout(() => setCopiedUrl(false), 1800);
                    }}
                    className="inline-flex items-center gap-1 rounded border border-line-strong px-2 py-1 text-fg hover:bg-hover"
                  >
                    {copiedUrl ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                    {copiedUrl ? "Copied" : "Copy"}
                  </button>
                </div>
              </div>
            </div>
          </aside>
        </div>
      </DialogContent>
    </Dialog>
  );
}
