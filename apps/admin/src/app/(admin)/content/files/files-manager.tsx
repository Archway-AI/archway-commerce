"use client";

import { useRouter } from "next/navigation";
import { useMemo, useRef, useState } from "react";
import { Copy, Check, FileText, Film, Grid2X2, Image as ImageIcon, List, Search, SlidersHorizontal, Upload } from "lucide-react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { ConfirmDialog } from "../../../../components/ui/dialog.tsx";
import { NativeSelect } from "../../../../components/ui/native-select.tsx";
import {
  fileNameFromUrl,
  filePreviewSrc,
  filterFiles,
  formatFileSize,
  sortFiles,
  type AdminFileItem,
  type FileKindFilter,
  type FileSortKey,
} from "../../../../lib/files-editor.ts";
import { relativeDate } from "../../../../lib/relative.ts";
import { BulkResults, useBulkScope, fileDeleteDescription, selectedFiles, type BulkResult } from "../bulk-results.tsx";
import { ImageEditorModal } from "./image-editor-modal.tsx";

export function FilesManager({
  files,
  timeZone,
}: {
  files: readonly AdminFileItem[];
  timeZone: string;
}) {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [kind, setKind] = useState<FileKindFilter>("all");
  const [sort, setSort] = useState<FileSortKey>("newest");
  const [layout, setLayout] = useState<"list" | "grid">("list");
  const [q, setQ] = useState("");
  const [altText, setAltText] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [showSelectedOnly, setShowSelectedOnly] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [editing, setEditing] = useState<AdminFileItem | null>(null);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  const bulk = useBulkScope();
  const [result, setResult] = useState<BulkResult | null>(null);
  const chosen = useMemo(() => selectedFiles(files, selectedIds), [files, selectedIds]);

  const visible = useMemo(() => {
    const filtered = sortFiles(filterFiles(files, { q, kind }), sort);
    if (showSelectedOnly && selectedIds.length > 0) {
      const set = new Set(selectedIds);
      return filtered.filter((f) => set.has(f.id));
    }
    return filtered;
  }, [files, q, kind, sort, showSelectedOnly, selectedIds]);

  const counts = useMemo(() => {
    let image = 0;
    let video = 0;
    let other = 0;
    for (const f of files) {
      if (f.kind === "image") image++;
      else if (f.kind === "video") video++;
      else other++;
    }
    return { all: files.length, image, video, other };
  }, [files]);

  async function uploadList(fileList: FileList | File[]) {
    const list = Array.from(fileList);
    if (list.length === 0) return;
    setUploading(true);
    setFeedback(null);
    let uploaded = 0;
    const errors: string[] = [];
    try {
      for (const file of list) {
        const form = new FormData();
        form.append("file", file);
        if (altText.trim()) form.append("alt", altText.trim());
        const res = await fetch("/api/admin/media/upload", { method: "POST", body: form }).catch(() => null);
        if (!res) {
          errors.push(`${file.name}: network error`);
          continue;
        }
        const json = (await res.json().catch(() => null)) as { error?: string } | null;
        if (!res.ok) {
          errors.push(`${file.name}: ${json?.error ?? `HTTP ${res.status}`}`);
        } else {
          uploaded++;
        }
      }
      if (errors.length > 0) {
        setFeedback({ kind: "error", message: `Uploaded ${uploaded}; failed: ${errors.join("; ")}` });
      } else {
        setAltText("");
        setFeedback({ kind: "ok", message: `Uploaded ${uploaded} ${uploaded === 1 ? "file" : "files"}.` });
      }
      router.refresh();
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  async function deleteSelected() {
    setConfirmDelete(false);
    setDeleting(true);
    setFeedback(null);
    setResult(null);
    try {
      await bulk.run(
        "Delete files",
        chosen,
        ({ id }) => callAdminApi(`/files/${encodeURIComponent(id)}`, { method: "DELETE" }),
        (next) => {
          setResult(next);
          if (next.interrupted) return;
          setSelectedIds([]);
          setShowSelectedOnly(false);
          router.refresh();
        },
      );
    } finally {
      setDeleting(false);
    }
  }

  function toggleRow(id: string, checked: boolean) {
    setSelectedIds((prev) => {
      const next = checked ? Array.from(new Set([...prev, id])) : prev.filter((x) => x !== id);
      if (next.length === 0) setShowSelectedOnly(false);
      return next;
    });
  }

  const allVisibleSelected = visible.length > 0 && visible.every((f) => selectedIds.includes(f.id));
  function toggleAllVisible(checked: boolean) {
    if (checked) {
      setSelectedIds((prev) => Array.from(new Set([...prev, ...visible.map((f) => f.id)])));
    } else {
      const visSet = new Set(visible.map((f) => f.id));
      setSelectedIds((prev) => {
        const next = prev.filter((id) => !visSet.has(id));
        if (next.length === 0) setShowSelectedOnly(false);
        return next;
      });
    }
  }

  async function copyUrl(file: AdminFileItem) {
    await navigator.clipboard?.writeText(file.url).catch(() => {});
    setCopiedId(file.id);
    setTimeout(() => setCopiedId((cur) => (cur === file.id ? null : cur)), 1800);
  }

  const now = new Date();

  return (
    <div className="space-y-4">
      <GovernedFeedback feedback={feedback} />
      <BulkResults result={result} />

      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          if (e.dataTransfer.files?.length) void uploadList(e.dataTransfer.files);
        }}
        className={`flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-lg)] border border-dashed p-4 transition-colors ${
          dragOver ? "border-primary bg-surface-strong" : "border-line-strong bg-surface"
        }`}
      >
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-sm font-medium text-fg">Upload files</p>
          <p className="text-xs text-muted">
            Drag and drop images, videos, or documents here, or choose files from your computer.
          </p>
          <input
            type="text"
            aria-label="Default alt text for upload"
            value={altText}
            onChange={(e) => setAltText(e.target.value)}
            placeholder="Optional alt text for uploaded files"
            className="mt-1 w-full max-w-sm rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1 text-xs text-fg"
          />
        </div>
        <div className="flex items-center gap-2">
          <input
            ref={inputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files?.length) void uploadList(e.target.files);
            }}
          />
          <button
            type="button"
            disabled={uploading}
            data-archway-action="cm.file.create"
            onClick={() => inputRef.current?.click()}
            className={BUTTON_PRIMARY}
          >
            <Upload className="mr-1.5 size-3.5" aria-hidden />
            {uploading ? "Uploading..." : "Upload files"}
          </button>
        </div>
      </div>

      <section className="rounded-[var(--radius-lg)] border border-line bg-surface" aria-label="Files library">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-2">
          {selectedIds.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-semibold text-fg">{selectedIds.length} selected</span>
              <button type="button" disabled={deleting} onClick={() => setShowSelectedOnly((v) => !v)} className={BUTTON_SECONDARY}>
                {showSelectedOnly ? "Show all files" : "Show all selected"}
              </button>
              <button
                type="button"
                disabled={deleting}
                data-archway-action="cm.file.delete"
                onClick={() => setConfirmDelete(true)}
                className={`${BUTTON_SECONDARY} text-danger`}
              >
                Delete files
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => {
                  setSelectedIds([]);
                  setShowSelectedOnly(false);
                }}
                className="text-muted hover:text-fg"
              >
                Clear
              </button>
            </div>
          ) : (
            <div className="flex flex-1 flex-wrap items-center gap-2">
              <div role="tablist" aria-label="File type" className="flex items-center gap-1">
                {([
                  ["all", `All (${counts.all})`],
                  ["image", `Images (${counts.image})`],
                  ["video", `Videos (${counts.video})`],
                  ["other", `Other (${counts.other})`],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={kind === key}
                    onClick={() => setKind(key)}
                    className={`rounded-[var(--radius-sm)] px-2.5 py-1 text-xs font-medium ${
                      kind === key ? "bg-surface-strong text-fg" : "text-muted hover:bg-hover"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <label className="relative min-w-[180px] flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted" aria-hidden />
                <input
                  type="search"
                  aria-label="Search files"
                  placeholder="Search file name, alt text, or MIME type"
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg py-1 pl-8 pr-2.5 text-xs text-fg"
                />
              </label>
              <NativeSelect
                aria-label="Sort files"
                value={sort}
                onChange={(e) => setSort(e.target.value as FileSortKey)}
                className="rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2 py-1 text-xs text-fg"
              >
                <option value="newest">Newest first</option>
                <option value="oldest">Oldest first</option>
                <option value="largest">Largest first</option>
                <option value="name">File name (A to Z)</option>
              </NativeSelect>
              <div className="flex items-center rounded-[var(--radius-sm)] border border-line bg-bg p-0.5">
                <button
                  type="button"
                  aria-label="List view"
                  aria-pressed={layout === "list"}
                  onClick={() => setLayout("list")}
                  className={`rounded p-1 ${layout === "list" ? "bg-surface-strong text-fg" : "text-muted hover:text-fg"}`}
                >
                  <List className="size-3.5" aria-hidden />
                </button>
                <button
                  type="button"
                  aria-label="Grid view"
                  aria-pressed={layout === "grid"}
                  onClick={() => setLayout("grid")}
                  className={`rounded p-1 ${layout === "grid" ? "bg-surface-strong text-fg" : "text-muted hover:text-fg"}`}
                >
                  <Grid2X2 className="size-3.5" aria-hidden />
                </button>
              </div>
            </div>
          )}
        </div>

        {visible.length === 0 ? (
          <div className="px-6 py-12 text-center text-sm text-muted">
            {files.length === 0 ? "No files uploaded yet." : "No files match your search."}
          </div>
        ) : layout === "grid" ? (
          <div className="grid grid-cols-2 gap-3 p-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
            {visible.map((file) => {
              const name = fileNameFromUrl(file.url);
              const preview = filePreviewSrc(file.url);
              const checked = selectedIds.includes(file.id);
              return (
                <div key={file.id} className="group relative flex flex-col overflow-hidden rounded-[var(--radius-md)] border border-line bg-bg">
                  <div className="absolute left-2 top-2 z-10">
                    <input
                      type="checkbox"
                      aria-label={`Select ${name}`}
                      checked={checked}
                      onChange={(e) => toggleRow(file.id, e.target.checked)}
                      className="size-4 rounded border-line-strong bg-surface"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => setEditing(file)}
                    className="flex aspect-square w-full items-center justify-center overflow-hidden bg-surface-strong"
                  >
                    {file.kind === "image" ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={preview} alt={file.alt ?? name} className="size-full object-cover" />
                    ) : file.kind === "video" ? (
                      <Film className="size-8 text-muted" aria-hidden />
                    ) : (
                      <FileText className="size-8 text-muted" aria-hidden />
                    )}
                  </button>
                  <div className="space-y-0.5 p-2 text-xs">
                    <button type="button" onClick={() => setEditing(file)} className="block w-full truncate text-left font-medium text-fg hover:underline">
                      {name}
                    </button>
                    <p className="text-[11px] text-muted">{formatFileSize(file.sizeBytes)}</p>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
            <table className="w-full text-left text-[13px]">
              <thead>
                <tr className="border-b border-line bg-surface-strong text-xs text-muted">
                  <th className="w-9 px-3 py-2">
                    <input
                      type="checkbox"
                      aria-label="Select all visible files"
                      checked={allVisibleSelected}
                      onChange={(e) => toggleAllVisible(e.target.checked)}
                    />
                  </th>
                  <th className="px-3 py-2 font-medium">File</th>
                  <th className="px-3 py-2 font-medium">Alt text</th>
                  <th className="px-3 py-2 font-medium">Type</th>
                  <th className="px-3 py-2 text-right font-medium">Size</th>
                  <th className="px-3 py-2 font-medium">Date added</th>
                  <th className="px-3 py-2 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {visible.map((file) => {
                  const name = fileNameFromUrl(file.url);
                  const preview = filePreviewSrc(file.url);
                  const checked = selectedIds.includes(file.id);
                  return (
                    <tr key={file.id} className="hover:bg-hover">
                      <td className="px-3 py-2">
                        <input
                          type="checkbox"
                          aria-label={`Select ${name}`}
                          checked={checked}
                          onChange={(e) => toggleRow(file.id, e.target.checked)}
                        />
                      </td>
                      <td className="px-3 py-2">
                        <button
                          type="button"
                          onClick={() => setEditing(file)}
                          className="flex items-center gap-2.5 text-left hover:underline"
                        >
                          {file.kind === "image" ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={preview} alt={file.alt ?? ""} className="size-9 shrink-0 rounded-[var(--radius-sm)] border border-line object-cover" />
                          ) : (
                            <span className="flex size-9 shrink-0 items-center justify-center rounded-[var(--radius-sm)] border border-line text-muted">
                              {file.kind === "video" ? <Film className="size-4" aria-hidden /> : <ImageIcon className="size-4" aria-hidden />}
                            </span>
                          )}
                          <span className="max-w-[240px] truncate font-mono text-xs text-fg">{name}</span>
                        </button>
                      </td>
                      <td className="max-w-[200px] truncate px-3 py-2 text-xs text-muted">
                        {file.alt || "No alt text"}
                      </td>
                      <td className="px-3 py-2 font-mono text-xs text-muted">{file.mimeType ?? file.kind}</td>
                      <td className="whitespace-nowrap px-3 py-2 text-right text-xs tabular-nums text-muted">
                        {formatFileSize(file.sizeBytes)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-xs text-muted">
                        {relativeDate(file.createdAt, now, timeZone)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-right">
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => void copyUrl(file)}
                            aria-label={`Copy URL for ${name}`}
                            className="inline-flex size-7 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg"
                            title="Copy URL"
                          >
                            {copiedId === file.id ? <Check className="size-3.5 text-fg" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditing(file)}
                            aria-label={`Inspect or edit ${name}`}
                            className="inline-flex size-7 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg"
                            title="Open preview and image editor"
                          >
                            <SlidersHorizontal className="size-3.5" aria-hidden />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete ${selectedIds.length} ${selectedIds.length === 1 ? "file" : "files"}?`}
        description={fileDeleteDescription(chosen)}
        confirmLabel="Delete files"
        danger
        busy={deleting}
        onConfirm={() => void deleteSelected()}
      />

      {editing && (
        <ImageEditorModal
          file={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            setFeedback({ kind: "ok", message: "Edited copy saved to Files." });
            router.refresh();
          }}
        />
      )}
    </div>
  );
}
