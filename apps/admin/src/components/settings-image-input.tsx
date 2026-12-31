"use client";

import { useId, useState } from "react";
import { Button } from "./ui/button.tsx";

/** What the engine's upload accepts (src/storage/port.ts): these five image types, up to 5 MB. */
const ACCEPT = "image/png,image/jpeg,image/webp,image/gif,image/avif";
const FORMATS = "PNG, JPG, WEBP, GIF or AVIF, up to 5 MB.";

/** One image: its preview, an upload through the existing media route, and Remove. The page's save bar stores the new address. */
export function SettingsImageInput({ label, help, value, onChange, shape, onUploading }: {
  label: string;
  help: string;
  value: string;
  onChange: (url: string) => void;
  shape: "wide" | "square" | "cover";
  onUploading?: (busy: boolean) => void;
}) {
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function upload(file: File) {
    setError(null);
    setBusy(true);
    onUploading?.(true);
    try {
      const form = new FormData();
      form.set("file", file);
      form.set("alt", label);
      const res = await fetch("/api/admin/media/upload", { method: "POST", body: form }).catch(() => null);
      const json = (await res?.json().catch(() => null)) as { url?: string; error?: string } | null;
      if (!res?.ok || !json?.url) setError(json?.error ?? `We could not upload ${file.name}.`);
      else onChange(json.url);
    } finally {
      setBusy(false);
      onUploading?.(false);
    }
  }

  const path = value.replace(/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?=\/)/i, "");
  const localMedia =
    /^\/media\/[\da-f-]{36}\/[\da-f-]{36}\.(?:png|jpg|webp|gif|avif)$/i.test(path) ||
    /^\/media\/demo\/[a-z0-9_-]{1,80}\/[a-z0-9_-]+\.(?:svg|jpg|png|webp)$/i.test(path);
  const previewUrl = localMedia ? `/api${path}` : value;
  const box = shape === "square" ? "size-24" : shape === "cover" ? "h-32 w-full max-w-sm" : "h-20 w-48";
  return (
    <div className="space-y-2">
      <div>
        <p className="text-xs font-medium text-fg">{label}</p>
        <p className="text-xs text-muted">{help}</p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <div className={`${box} flex shrink-0 items-center justify-center overflow-hidden rounded-[var(--radius-md)] border border-dashed border-line-strong bg-bg text-xs text-muted`}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {value ? <img src={previewUrl} alt={`${label} preview`} className="size-full object-contain" /> : "No image"}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input id={id} type="file" accept={ACCEPT} className="sr-only" disabled={busy} aria-label={`${label} file`}
            onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ""; if (file) void upload(file); }} />
          <Button type="button" variant="secondary" disabled={busy} onClick={() => document.getElementById(id)?.click()}>
            {busy ? "Uploading…" : value ? "Replace" : "Add image"}
          </Button>
          {value ? <Button type="button" variant="ghost" disabled={busy} onClick={() => onChange("")}>Remove</Button> : null}
        </div>
      </div>
      <p className="text-xs text-dim">{FORMATS}</p>
      {error ? <p role="alert" className="text-xs text-danger">{error}</p> : null}
    </div>
  );
}
