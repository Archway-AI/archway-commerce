"use client";

import { EmptyState } from "@archwayai/ui/ui";
import { calendarLabel } from "@/lib/calendar-label.ts";
import { callAdminApi } from "@/components/governed-notice.tsx";
import { useEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  Crosshair,
  Lock,
  TriangleAlert,
  Unlock,
  X,
} from "lucide-react";
import {
  ASPECT_PRESETS,
  clampFocalPoint,
  computeCropRect,
  computeResizedDimensions,
  fileNameFromUrl,
  copyFileText,
  filePreviewSrc,
  formatFileSize,
  fileType,
  type AdminFileItem,
  type AspectPresetKey,
} from "../../../../lib/files-editor.ts";

export function ImageEditorModal({
  file,
  unavailable,
  setUnavailable,
  onClose,
  onSaved,
}: {
  file: AdminFileItem;
  unavailable: boolean;
  setUnavailable: (failed: boolean) => void;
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
  const [copyFailed, setCopyFailed] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [copiedFocal, setCopiedFocal] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, [unavailable]);

  const rotatedDims =
    rotation % 180 === 0
      ? { w: naturalSize.w, h: naturalSize.h }
      : { w: naturalSize.h, h: naturalSize.w };

  const cropRect =
    rotatedDims.w > 0 && rotatedDims.h > 0
      ? computeCropRect(rotatedDims.w, rotatedDims.h, preset, orientation, focal)
      : null;

  const hasTransforms =
    focal.x !== 50 || focal.y !== 50 ||
    preset !== "free" ||
    rotation !== 0 ||
    flipH ||
    flipV ||
    (naturalSize.w > 0 && (resizeW !== naturalSize.w || resizeH !== naturalSize.h));

  function close() {
    if (!saving && (!(hasTransforms || altDraft !== (file.alt ?? "")) || window.confirm("Discard changes to this copy?"))) onClose();
  }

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
      if (altDraft) form.append("alt", altDraft);

      const res = await callAdminApi("/media/upload", { method: "POST", body: form });
      if (res.pending) throw new Error("Awaiting approval.");
      if (!res.ok) throw new Error(res.error ?? "Upload failed.");
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save edited copy.");
    } finally {
      setSaving(false);
    }
  }

  if (unavailable) return (
    <EmptyState className="py-24 [&_p]:text-sm!" role="alert" title="Content file could not load" icon={<TriangleAlert aria-hidden />}
      description={`Try opening ${name || "the file"} again.`} primaryLabel="Try again" onPrimary={() => setUnavailable(false)}
      secondaryLabel="Back to files" onSecondary={close} />
  );

  return (
    <dialog ref={dialog} onCancel={event => { event.preventDefault(); close(); }}
      aria-modal="true"
      aria-label={`File preview and editor: ${name}`}
      className="m-auto h-[90dvh] lg:h-[min(700px,80dvh)] w-[94vw] max-w-[1080px] rounded-lg open:flex flex-col backdrop:bg-fg/30 bg-surface text-fg"
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <h2 className="truncate text-sm font-medium text-fg">{name}</h2>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="rounded border border-line px-3 py-1.5 text-[13px] font-medium" onClick={async () => {
            const ok = await copyFileText(file.url, navigator.clipboard);
            setCopiedUrl(ok);
            setCopyFailed(!ok);
            if (ok) setTimeout(() => setCopiedUrl(false), 1800);
          }}>{copiedUrl ? "Copied" : "Copy URL"}</button>
          {isImage && hasTransforms && (
            <button
              type="button"
              onClick={resetTransforms}
              className="rounded-[var(--radius-sm)] border border-line px-3 py-1.5 text-[13px] font-medium text-fg hover:bg-surface-strong"
            >
              Reset
            </button>
          )}
          <button type="button" className="rounded-[var(--radius-sm)] border border-line px-3 py-1.5 text-[13px] font-medium" disabled={saving} onClick={close}>Discard</button>
          {isImage && (
            <button
              type="button"
              disabled={saving || naturalSize.w === 0}
              onClick={() => void saveEditedCopy()}
              className="rounded-[var(--radius-sm)] bg-fg px-3 py-1.5 text-[13px] font-medium text-bg hover:bg-fg/90 disabled:opacity-50"
            >
              {saving ? "Saving..." : "Save as new file"}
            </button>
          )}
          <button
            type="button"
            aria-label="Close editor"
            onClick={close}
            className="inline-flex size-8 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-surface-strong hover:text-fg"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>
      </header>
      {copyFailed && <label className="px-4 py-2 text-sm" role="alert">Could not copy. Select the file URL to copy it manually.
        <input readOnly aria-label="File URL" value={file.url} onFocus={e => e.target.select()} className="block w-full border border-line bg-surface p-1" />
      </label>}

      <div className="grid min-h-0 flex-1 overflow-auto lg:overflow-hidden lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="relative flex items-center justify-center overflow-auto bg-surface-subtle p-6">
          {isImage ? (
            <div className="relative inline-block max-h-full max-w-full">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                ref={imgRef}
                src={previewSrc}
                onError={() => { setUnavailable(true); setNaturalSize({ w: 0, h: 0 }); }}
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
                  className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-line-strong bg-surface/60 p-1.5 shadow"
                >
                  <Crosshair className="size-3.5 text-fg" />
                </span>
              )}
              <canvas ref={canvasRef} className="hidden" />
            </div>
          ) : (
            <div className="max-w-md space-y-2 rounded-lg border border-line bg-surface p-6 text-center">
              <p className="font-mono text-sm text-fg">{name}</p>
              <p className="text-[13px] text-muted">Preview and transform controls are available for image files.</p>
              <a
                href={file.url}
                target="_blank"
                rel="noreferrer"
                className="mt-2 inline-block text-[13px] font-medium text-fg underline underline-offset-4"
              >
                Open file in new tab
              </a>
            </div>
          )}
        </div>

        <aside className="flex min-w-0 flex-col gap-4 lg:overflow-y-auto border-t border-line bg-surface p-4 lg:border-l lg:border-t-0">
            <div>
              <label htmlFor="file-editor-alt" className="mb-1 block text-[13px] font-medium">
                Alt text
              </label>
              <input
                id="file-editor-alt"
                type="text"
                value={altDraft}
                onChange={(e) => setAltDraft(e.target.value)}
                placeholder="Describe this image for screen readers"
                className="w-full rounded border border-line bg-surface px-2.5 py-1.5 text-fg"
              />
            </div>
          {error && (
            <div role="alert" className="text-sm text-danger">
              {error}
            </div>
          )}

          {isImage && (
            <div className="space-y-3">
              <div role="tablist" aria-label="Image editor tools" className="flex flex-wrap justify-start gap-1 rounded bg-surface">
                {([
                  ["crop", "Crop"],
                  ["resize", "Resize"],
                  ["focal", "Focal point"],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={tab === key}
                    onClick={() => setTab(key)}
                    className={`flex items-center justify-center gap-1 rounded px-2 py-1.5 text-[13px] ${
                      tab === key ? "bg-surface-strong font-medium text-fg" : "text-muted hover:text-fg"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {tab === "crop" && (
                <div className="space-y-3 text-[13px]">
                  <div>
                    <p className="mb-1.5 font-medium text-fg">Aspect ratio</p>
                    <div className="flex flex-wrap gap-1">
                      {(["free", "1:1", "4:5", "16:9"] as const).map((key) => (
                        <button
                          key={key}
                          type="button"
                          onClick={() => setPreset(key)}
                          className={`rounded border px-2 py-1.5 text-left font-medium ${
                            preset === key
                              ? "border-line-strong bg-surface-strong text-fg"
                              : "border-line text-fg hover:bg-surface-strong"
                          }`}
                        >
                          {key === "free" ? "Original" : key === "1:1" ? "Square" : key}
                        </button>
                      ))}
                      <label className="inline-flex items-center">
                        <select aria-label="More aspect ratios" className="bg-surface text-[13px]" value={preset === "4:3" || preset === "3:2" ? preset : ""}
                          onChange={e => setPreset(e.target.value as AspectPresetKey)}>
                          <option value="" disabled>More</option>
                          {ASPECT_PRESETS.filter(p => p.key === "4:3" || p.key === "3:2").map(p => <option key={p.key} value={p.key}>{p.label}</option>)}
                        </select>
                      </label>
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
                                ? "border-line-strong bg-surface-strong text-fg"
                                : "border-line text-fg hover:bg-surface-strong"
                            }`}
                          >
                            {o}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  <div>
                    <p className="mb-1.5 font-medium text-fg">Turn and flip</p>
                    <div className="flex flex-wrap gap-1">
                      <button
                        type="button"
                        aria-label="Rotate left 90 degrees"
                        onClick={() => setRotation((r) => (r + 270) % 360)}
                        className="whitespace-nowrap rounded border border-line p-2 font-medium text-fg hover:bg-surface-strong"
                      >
                        <span>Left</span>
                      </button>
                      <button
                        type="button"
                        aria-label="Rotate right 90 degrees"
                        onClick={() => setRotation((r) => (r + 90) % 360)}
                        className="whitespace-nowrap rounded border border-line p-2 font-medium text-fg hover:bg-surface-strong"
                      >
                        <span>Right</span>
                      </button>
                      <button
                        type="button"
                        aria-label="Flip horizontal"
                        aria-pressed={flipH}
                        onClick={() => setFlipH((v) => !v)}
                        className={`whitespace-nowrap rounded border p-2 font-medium ${
                          flipH ? "border-line-strong bg-surface-strong text-fg" : "border-line text-fg hover:bg-surface-strong"
                        }`}
                      >
                        <span>Flip across</span>
                      </button>
                      <button
                        type="button"
                        aria-label="Flip vertical"
                        aria-pressed={flipV}
                        onClick={() => setFlipV((v) => !v)}
                        className={`whitespace-nowrap rounded border p-2 font-medium ${
                          flipV ? "border-line-strong bg-surface-strong text-fg" : "border-line text-fg hover:bg-surface-strong"
                        }`}
                      >
                        <span>Flip down</span>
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
                <div className="space-y-3 text-[13px]">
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
                        className="w-full rounded border border-line bg-surface px-2 py-1.5 text-fg tabular-nums"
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
                        className="w-full rounded border border-line bg-surface px-2 py-1.5 text-fg tabular-nums"
                      />
                    </label>
                  </div>
                  <button
                    type="button"
                    onClick={() => setLockAspect((v) => !v)}
                    className="inline-flex items-center gap-1.5 rounded border border-line px-2.5 py-1.5 text-fg hover:bg-surface-strong"
                  >
                    {lockAspect ? <Lock className="size-3.5" aria-hidden /> : <Unlock className="size-3.5" aria-hidden />}
                    {lockAspect ? "Aspect ratio locked" : "Aspect ratio unlocked"}
                  </button>
                </div>
              )}

              {tab === "focal" && (
                <div className="space-y-2 text-[13px]">
                  <p className="text-fg">
                    Click anywhere on the image to position the focal point for cropped frames.
                  </p>
                  <div className="flex items-center justify-between rounded border border-line bg-surface px-2.5 py-2 font-mono text-fg">
                    <span>object-position: {focal.x}% {focal.y}%</span>
                    <button
                      type="button"
                      onClick={async () => {
                        if (!await copyFileText(`object-position: ${focal.x}% ${focal.y}%;`, navigator.clipboard)) {
                          setCopiedFocal(false);
                          setError("Could not copy. Select the object-position text to copy it manually.");
                          return;
                        }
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

          <div className="rounded-[var(--radius-md)] border border-line p-3 text-[13px]">
            <h3 className="sr-only">File details</h3>
            <dl className="grid grid-cols-[auto_1fr] gap-2 [&_dd]:text-right [&_dt]:text-muted">
              <dt>Type</dt><dd>{fileType(file) === "—" ? "Not known" : fileType(file)}</dd>
              <dt>Size</dt><dd>{file.sizeBytes == null ? "Not known" : formatFileSize(file.sizeBytes)}</dd>
              <dt>Pixels</dt><dd>{naturalSize.w && naturalSize.h ? `${naturalSize.w} × ${naturalSize.h}` : "Not known"}</dd>
              <dt>Added</dt><dd>{calendarLabel(file.createdAt)}</dd>
            </dl>

          </div>
        </aside>
      </div>
    </dialog>
  );
}
