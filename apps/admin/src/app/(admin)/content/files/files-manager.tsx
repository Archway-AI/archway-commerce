"use client";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.tsx";
import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import { useRouter, useSearchParams } from "next/navigation";
import { useMemo, useRef, useState } from "react";
import { Copy, Check, FileText, Film, Image as ImageIcon, Search, SlidersHorizontal } from "lucide-react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { Page, BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { ConfirmDialog } from "../../../../components/ui/dialog.tsx";
import { SelectField } from "@archwayai/ui/ui";
import { TitleSlot } from "@/components/frame-page.tsx";
import {
  fileNameFromUrl,
  copyFileText,
  filePreviewSrc,
  filterFiles,
  formatFileSize,
  fileType,
  sortFiles,
  type AdminFileItem,
  type FileKindFilter,
  type FileSortKey,
} from "../../../../lib/files-editor.ts";
import { relativeDate } from "../../../../lib/relative.ts";
import { ImageEditorModal } from "./image-editor-modal.tsx";

export function FilesManager({
  files,
  timeZone,
  loadError,
}: {
  files: readonly AdminFileItem[];
  timeZone: string;
  loadError?: string | null;
}) {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [kind, setKind] = useState<FileKindFilter>("all");
  const [sort, setSort] = useState<FileSortKey>("newest");
  const [layout, setLayout] = useState<"list" | "grid">("list");
  const q = useSearchParams().get("q") ?? "";
  function setQ(value: string) {
    const url = new URL(window.location.href);
    if (value) url.searchParams.set("q", value);
    else url.searchParams.delete("q");
    window.history.replaceState(null, "", url);
  }
  const [altText, setAltText] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [showSelectedOnly, setShowSelectedOnly] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deletionNotices, setDeletionNotices] = useState<{ name: string; feedback: ActionFeedback }[]>([]);
  const selectedName = (id: string) => fileNameFromUrl(files.find(file => file.id === id)?.url ?? "") || id;
  const [deleting, setDeleting] = useState(false);
  const [manualUrl, setManualUrl] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [editing, setEditing] = useState<AdminFileItem | null>(null);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  const [limit, setLimit] = useState(5);
  const matching = useMemo(() => {
    const filtered = sortFiles(filterFiles(files, { q, kind }), sort);
    if (showSelectedOnly && selectedIds.length > 0) {
      const set = new Set(selectedIds);
      return filtered.filter((f) => set.has(f.id));
    }
    return filtered;
  }, [files, q, kind, sort, showSelectedOnly, selectedIds]);

  const visible = matching.slice(0, limit);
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
    if (uploading || list.length === 0) return;
    setUploading(true);
    setFeedback(null);
    let uploaded = 0;
    const errors: string[] = [];
    try {
      for (const file of list) {
        const form = new FormData();
        form.append("file", file);
        if (altText.trim()) form.append("alt", altText.trim());
        const res = await callAdminApi("/media/upload", { method: "POST", body: form }).catch(() => null);
        if (!res?.ok || res.pending) {
          errors.push(`${file.name}: ${res?.pending ? "Awaiting approval" : res?.error ?? "Upload unconfirmed"}`);
        } else {
          uploaded++;
        }
      }
      if (errors.length > 0) {
        setFeedback({ kind: "error", message: `Uploaded ${uploaded}. Check: ${errors.join("; ")}` });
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
    let deleted = 0;
    const notices: typeof deletionNotices = [];
    const failed: string[] = [];
    setDeletionNotices([]);
    try {
      for (const id of selectedIds) {
        const name = selectedName(id);
        const res = await callAdminApi(`/files/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => null);
        if (res?.pending) notices.push({ name, feedback: { kind: "pending", ...res.pending } });
        else if (res?.ok) deleted++;
        else if (!res || res.status >= 500) {
          notices.push({ name, feedback: { kind: "error", message: "Deletion unconfirmed. Check the file before retrying." } });
        } else failed.push(name);
      }
      setSelectedIds([]);
      setShowSelectedOnly(false);
      setDeletionNotices(notices);
      if (failed.length > 0) {
        setFeedback({ kind: "error", message: `Deleted ${deleted}. Failed to delete ${failed.length}: ${failed.join(", ")}.` });
      } else if (deleted > 0) {
        setFeedback({ kind: "ok", message: `Deleted ${deleted} ${deleted === 1 ? "file" : "files"}.` });
      }
      router.refresh();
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
    if (!await copyFileText(file.url, navigator.clipboard)) {
      setCopiedId(null);
      setManualUrl(file.url);
      return;
    }
    setManualUrl("");
    setCopiedId(file.id);
    setTimeout(() => setCopiedId((cur) => (cur === file.id ? null : cur)), 1800);
  }

  const now = new Date();

  return (
    <Page title={unavailable ? "Content" : "Files"} hideTabs={unavailable}>
      {loadError && <p role="alert" className="banner banner-err mb-4">Could not load files: {loadError}</p>}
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
        className={`space-y-4 ${dragOver ? "outline outline-line-strong" : ""}`}
      >
      <GovernedFeedback feedback={feedback} />
      {deletionNotices.map(({ name, feedback: result }, index) => (
        <div className="wrap-anywhere" key={index}>{name}<GovernedFeedback feedback={result} /></div>
      ))}
      {manualUrl && <label className="block text-sm" role="alert">Could not copy. Select the file URL to copy it manually.
        <input readOnly aria-label="File URL" value={manualUrl} onFocus={e => e.target.select()} className="block w-full border border-line bg-surface p-1" />
      </label>}
      <TitleSlot>
          <Popover>
            <PopoverTrigger asChild><button type="button" className={BUTTON_SECONDARY}>More</button></PopoverTrigger>
            <PopoverContent align="end">
              <label className="text-sm">Alt text for uploads
          <input
            type="text"
            aria-label="Default alt text for upload"
            value={altText}
            onChange={(e) => setAltText(e.target.value)}
            placeholder="Optional alt text for uploaded files"
            className="mt-1 w-full max-w-sm rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1 text-xs text-fg"
          />
              </label>
            </PopoverContent>
          </Popover>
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

            {uploading ? "Uploading..." : "Upload files"}
          </button>
      </TitleSlot>
      <section hidden={unavailable} className="space-y-4" aria-label="Files library">
        <div className="flex flex-wrap items-center justify-between gap-2">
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
              <SelectField aria-label="File type" className="w-auto [&_button]:h-8! [&_button]:text-[13px]! [&_button]:font-medium!" value={kind} onValueChange={v => setKind(v as FileKindFilter)}
                options={[
                  { value: "all", label: "All types" },
                  { value: "image", label: `Images (${counts.image})` },
                  { value: "video", label: `Videos (${counts.video})` },
                  { value: "other", label: `Other (${counts.other})` },
                ]} />
              <SelectField className="w-auto max-w-full [&_button]:h-8! [&_button]:text-[13px]! [&_button]:font-medium!" aria-label="Sort files" value={sort} onValueChange={v => setSort(v as FileSortKey)}
                options={[{ value: "newest", label: "Newest first" }, { value: "oldest", label: "Oldest first" },
                  { value: "largest", label: "Largest first" }, { value: "name", label: "File name (A to Z)" }]} />
              <div className="flex items-center gap-1 text-sm">
                <button
                  type="button"
                  aria-label="List view"
                  aria-pressed={layout === "list"}
                  onClick={() => setLayout("list")}
                  className={`rounded px-2 py-1 text-[13px] aria-pressed:font-medium ${layout === "list" ? "bg-surface-strong text-fg" : "text-muted hover:text-fg"}`}
                >
                  List
                </button>
                <button
                  type="button"
                  aria-label="Grid view"
                  aria-pressed={layout === "grid"}
                  onClick={() => setLayout("grid")}
                  className={`rounded px-2 py-1 text-[13px] aria-pressed:font-medium ${layout === "grid" ? "bg-surface-strong text-fg" : "text-muted hover:text-fg"}`}
                >
                  Grid
                </button>
              </div>
              <label className="relative ml-auto min-w-[180px] max-w-64 flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted" aria-hidden />
                <input
                  type="search"
                  aria-label="Search files"
                  placeholder="Search name, alt text or type"
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg py-1 pl-8 pr-2.5 text-[13px] text-fg"
                />
              </label>
            </div>
          )}
        </div>

        {visible.length === 0 ? (
          <div className="px-6 py-12 text-center text-sm text-muted">
            {files.length === 0 ? "No files uploaded yet." : "No files match your search."}
          </div>
        ) : <div className="overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface">
          {layout === "grid" ? (
          <div className="grid grid-cols-2 gap-3 p-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
            {visible.map((file) => {
              const name = fileNameFromUrl(file.url);
              const preview = filePreviewSrc(file.url);
              const checked = selectedIds.includes(file.id);
              return (
                <div key={file.id} className="group relative flex flex-col overflow-hidden rounded-[var(--radius-md)] border border-line bg-bg">
                  <div className="absolute left-2 top-2 z-10">
                    <SharedCheckbox
                      aria-label={`Select ${name}`}
                      checked={checked}
                      onCheckedChange={selectedValue => toggleRow(file.id, selectedValue === true)}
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
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-line bg-surface text-xs text-muted">
                  <th className="w-9 px-3 py-2">
                    <SharedCheckbox
                      className={selectedIds.length ? "" : "pointer-fine:opacity-0 hover:opacity-100 focus-visible:opacity-100"} aria-label="Select all visible files"
                      checked={allVisibleSelected}
                      onCheckedChange={selectedValue => toggleAllVisible(selectedValue === true)}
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
                        <SharedCheckbox
                          aria-label={`Select ${name}`}
                          checked={checked}
                          onCheckedChange={selectedValue => toggleRow(file.id, selectedValue === true)}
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
                          <span className="max-w-48 truncate text-sm text-fg sm:max-w-60" title={name}>{name}</span>
                        </button>
                      </td>
                      <td className="max-w-[200px] truncate px-3 py-2 text-sm text-fg">
                        {file.alt || <span className="text-[13px] text-muted"><span className="mr-1 text-warning" aria-hidden>●</span>No alt text</span>}
                      </td>
                      <td className="px-3 py-2 text-sm text-fg">{fileType(file)}</td>
                      <td className="whitespace-nowrap px-3 py-2 text-right text-sm tabular-nums text-fg">
                        {formatFileSize(file.sizeBytes)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-sm text-fg">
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
          <div className="flex items-center justify-between border-t border-line px-4 py-3 text-[13px] text-muted">
            {visible.length} of {matching.length} files
            {visible.length < matching.length && <button className={BUTTON_SECONDARY} onClick={() => setLimit(n => n + 20)}>Show more</button>}
          </div>
        </div>}
      </section>

      <ConfirmDialog
        open={confirmDelete}
        size="regular"
        onOpenChange={setConfirmDelete}
        title={`Delete ${selectedIds.length} ${selectedIds.length === 1 ? "file" : "files"}?`}
        description="These files may still be used in your store. Check where you use them before deleting. Existing links may break."
        confirmLabel="Delete files"
        danger
        busy={deleting}
        onConfirm={() => void deleteSelected()}
      >
        <div className="min-w-0 max-w-full mt-3 max-h-56 overflow-auto rounded-[var(--radius-md)] border border-line px-4">
          <table className="w-full text-left text-sm">
            <thead className="text-xs text-muted [&_th]:py-2 [&_th]:font-normal"><tr><th>File</th><th className="w-1/4 text-left!">Type</th></tr></thead>
            <tbody>{selectedIds.map(id => (
              <tr key={id} className="border-t border-line">
                <td className="wrap-anywhere py-2">{selectedName(id)}</td>
                <td className="h-12 text-left!">{fileType(files.find(file => file.id === id))}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      </ConfirmDialog>

      {editing && (
        <ImageEditorModal
          file={editing}
          unavailable={unavailable}
          setUnavailable={setUnavailable}
          onClose={() => { setEditing(null); setUnavailable(false); }}
          onSaved={() => {
            setEditing(null);
            setFeedback({ kind: "ok", message: "Edited copy saved to Files." });
            router.refresh();
          }}
        />
      )}
    </div>
    </Page>
  );
}
