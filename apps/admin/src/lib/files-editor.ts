export type AdminFileItem = {
  id: string;
  legacyId?: number;
  gid?: string;
  kind: "image" | "video" | "generic_file" | string;
  url: string;
  alt: string | null;
  mimeType: string | null;
  width?: number | null;
  height?: number | null;
  sizeBytes: number | null;
  createdAt: string;
};

export type FileKindFilter = "all" | "image" | "video" | "other";
export type FileSortKey = "newest" | "oldest" | "largest" | "name";

export function fileType(file?: Pick<AdminFileItem, "mimeType" | "kind">): string {
  const format = file?.mimeType?.split(";")[0]?.split("/")[1];
  if (format && format !== "octet-stream") return format.replace(/\+xml$/, "").toUpperCase();
  return file?.kind === "video" ? "Video" : file?.kind === "image" ? "Image" : "—";
}

export function filePreviewSrc(url: string): string {
  return url.includes("/media/") ? `/api/media/${url.split("/media/")[1]}` : url;
}

export function fileNameFromUrl(url: string): string {
  const clean = url.split("?")[0]?.split("#")[0] ?? url;
  return clean.split("/").pop() || url;
}

export function formatFileSize(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || bytes < 0) return "Unknown";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function filterFiles(
  files: readonly AdminFileItem[],
  opts: { q?: string; kind?: FileKindFilter },
): AdminFileItem[] {
  const needle = (opts.q ?? "").trim().toLowerCase();
  const kind = opts.kind ?? "all";
  return files.filter((f) => {
    if (kind === "image" && f.kind !== "image") return false;
    if (kind === "video" && f.kind !== "video") return false;
    if (kind === "other" && (f.kind === "image" || f.kind === "video")) return false;
    if (!needle) return true;
    const name = fileNameFromUrl(f.url).toLowerCase();
    return (
      name.includes(needle) ||
      (f.alt ?? "").toLowerCase().includes(needle) ||
      (f.mimeType ?? "").toLowerCase().includes(needle) ||
      f.url.toLowerCase().includes(needle)
    );
  });
}

export function sortFiles(files: readonly AdminFileItem[], sort: FileSortKey): AdminFileItem[] {
  const out = [...files];
  out.sort((a, b) => {
    if (sort === "oldest") return a.createdAt.localeCompare(b.createdAt);
    if (sort === "largest") return (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0);
    if (sort === "name") return fileNameFromUrl(a.url).localeCompare(fileNameFromUrl(b.url));
    return b.createdAt.localeCompare(a.createdAt);
  });
  return out;
}

export type AspectPresetKey = "free" | "1:1" | "4:3" | "16:9" | "3:2" | "4:5";

export const ASPECT_PRESETS: readonly { key: AspectPresetKey; label: string; ratio: number | null }[] = [
  { key: "free", label: "Original", ratio: null },
  { key: "1:1", label: "1:1 Square", ratio: 1 },
  { key: "4:3", label: "4:3", ratio: 4 / 3 },
  { key: "16:9", label: "16:9", ratio: 16 / 9 },
  { key: "3:2", label: "3:2", ratio: 3 / 2 },
  { key: "4:5", label: "4:5 Portrait", ratio: 4 / 5 },
];

export type CropRect = { sx: number; sy: number; sw: number; sh: number };

export function computeCropRect(
  sourceWidth: number,
  sourceHeight: number,
  preset: AspectPresetKey,
  orientation: "landscape" | "portrait" = "landscape",
  focal: { x: number; y: number } = { x: 50, y: 50 },
): CropRect {
  const w = Math.max(1, Math.round(sourceWidth));
  const h = Math.max(1, Math.round(sourceHeight));
  const baseRatio = ASPECT_PRESETS.find((p) => p.key === preset)?.ratio ?? null;
  if (!baseRatio) return { sx: 0, sy: 0, sw: w, sh: h };

  const targetRatio = orientation === "portrait" && baseRatio > 1 ? 1 / baseRatio : orientation === "landscape" && baseRatio < 1 ? 1 / baseRatio : baseRatio;
  const currentRatio = w / h;
  let sw = w;
  let sh = h;
  if (currentRatio > targetRatio) {
    sw = Math.max(1, Math.round(h * targetRatio));
  } else {
    sh = Math.max(1, Math.round(w / targetRatio));
  }
  const clamped = clampFocalPoint(focal.x, focal.y);
  const cx = (clamped.x / 100) * w;
  const cy = (clamped.y / 100) * h;
  const sx = Math.min(w - sw, Math.max(0, Math.round(cx - sw / 2)));
  const sy = Math.min(h - sh, Math.max(0, Math.round(cy - sh / 2)));
  return { sx, sy, sw, sh };
}

export function clampFocalPoint(x: number, y: number): { x: number; y: number } {
  const clamp = (n: number) => Math.min(100, Math.max(0, Math.round(n)));
  return { x: clamp(x), y: clamp(y) };
}

export function computeResizedDimensions(
  currentW: number,
  currentH: number,
  changed: "width" | "height",
  nextValue: number,
  lockAspect: boolean,
): { width: number; height: number } {
  const safeW = Math.max(1, Math.round(currentW));
  const safeH = Math.max(1, Math.round(currentH));
  const val = Math.min(8192, Math.max(1, Math.round(nextValue)));
  if (!lockAspect) {
    return changed === "width" ? { width: val, height: safeH } : { width: safeW, height: val };
  }
  const ratio = safeW / safeH;
  if (changed === "width") {
    return { width: val, height: Math.max(1, Math.round(val / ratio)) };
  }
  return { width: Math.max(1, Math.round(val * ratio)), height: val };
}

export async function copyFileText(value: string, clipboard: Pick<Clipboard, "writeText"> | undefined) {
  if (!clipboard) return false;
  try {
    await clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}
