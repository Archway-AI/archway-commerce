"use client";

import { ConfirmDialog } from "../../../../components/ui/dialog.tsx";
import { SimpleSelect } from "../../../../components/ui/select.tsx";
import { useRouter } from "next/navigation";
import { SidePanel } from "@archwayai/ui/ui";
import { useState } from "react";
import { Upload } from "lucide-react";
import { NoticeBanner, noticeFrom, type Notice } from "../../../../components/inv-ui/notices.tsx";
import { btn, input, label } from "../../../../components/inv-ui/styles.ts";
import { assetSummary, blankDigitalForm, digitalBody, digitalProblem, type DigitalAssetView, type DigitalForm } from "../../../../lib/digital-assets.ts";
import { interpretResponse } from "../../../../lib/inv/client.ts";

type VariantChoice = { id: string; title: string };

/** Digital downloads: the files a buyer is sent links to once a variant's order is paid, with the download cap and link lifetime of each. */
export function DigitalAssetsCard({ variants, assets, onDraft, open, onClose }: { open: boolean; onClose: () => void; onDraft?: (value: boolean) => void; variants: VariantChoice[]; assets: Record<string, DigitalAssetView[]> }) {
  const router = useRouter();
  const [variantId, setVariantId] = useState(variants[0]?.id ?? "");
  const [form, setForm] = useState<DigitalForm>(blankDigitalForm);
  const [removing, setRemoving] = useState<DigitalAssetView | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [adding, setAdding] = useState(false);
  const selected = variants.some((v) => v.id === variantId) ? variantId : (variants[0]?.id ?? "");
  const files = assets[selected] ?? [];
  const multi = variants.length > 1;

  async function call(path: string, init: RequestInit, done: string) {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/admin${path}`, init).catch(() => null);
      if (!res) {
        setNotice({ kind: "error", message: "The shop could not be reached. Try again." });
        return false;
      }
      const result = interpretResponse<unknown>(res.status, (await res.json().catch(() => null)) as Record<string, unknown> | null);
      const problem = noticeFrom(result);
      if (problem) {
        setNotice(problem);
        return false;
      }
      setNotice({ kind: "ok", message: done });
      router.refresh();
      return true;
    } finally {
      setBusy(false);
    }
  }

  async function attach() {

    const problem = digitalProblem(form, file);
    if (problem || !file) {
      setNotice({ kind: "error", message: problem ?? "Choose a file to attach." });
      return;
    }
    const ok = await call(`/variants/${selected}/digital-assets`, { method: "POST", body: digitalBody(form, file) }, `Attached ${file.name}.`);
    if (ok) { setFile(null); setForm(blankDigitalForm()); onDraft?.(false); }
  }

  if (!open || variants.length === 0) return null;
  return (
    <SidePanel title="Digital downloads" onClose={() => { if (!busy && !removing) onClose(); }}
      footer={<div className="flex justify-end gap-2">
        <button type="button" className={btn.secondary} disabled={busy} onClick={() => {
          setFile(null); setForm(blankDigitalForm()); setAdding(false); onDraft?.(false); onClose();
        }}>Cancel</button>
        <button type="button" className={btn.primary} disabled={busy} onClick={onClose}>Done</button>
      </div>}>
      <div className="space-y-3 py-3">
        {multi ? (
          <SimpleSelect ariaLabel="Variant" value={selected} onValueChange={setVariantId} options={variants.map((v) => ({ value: v.id, label: v.title }))} className="!w-auto min-w-[10rem]" />
        ) : null}
      </div>
      <div className="py-3">
        <NoticeBanner notice={notice} />
        {files.length === 0 ? <p className="text-sm text-muted">No files attached{multi ? " to this variant" : ""} yet.</p> : null}
        <ul data-testid="digital-assets">
          {files.map((a) => (
            <li key={a.id} className="space-y-2 border-t border-line py-2 first:border-t-0">
              <dl className="grid grid-cols-[auto_1fr] gap-3 text-[13px] [&_dt]:text-muted [&_dd]:text-right">
                <dt>File</dt><dd className="break-all">{a.filename}</dd>
                <dt>Variant</dt><dd>{variants.find(v => v.id === selected)?.title || "Not known"}</dd>
                <dt>Download limit</dt><dd>{a.maxDownloads === null ? "Unlimited" : a.maxDownloads ?? "Not known"}</dd>
              </dl>
              <p className="text-xs text-muted">{assetSummary(a)}</p>
              <button
                type="button"
                className={btn.secondary}
                disabled={busy}
                aria-label={`Delete ${a.filename}`}
                data-archway-action="cm.digital_asset.delete"
                onClick={() => setRemoving(a)}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      </div>
      <p className="text-xs text-muted">File changes save separately. After payment, buyers get a download link on their order page and in their order email. Turn off Physical product for downloads only.</p>
      {files.length && !adding ? <button className={btn.secondary} onClick={() => setAdding(true)}>Attach file</button> :
      <div className="grid gap-3 py-4">
        <div className="min-w-0">
          <label htmlFor="digital-file" className={label}>File (up to 50 MB)</label>
          <label className="block cursor-pointer rounded border border-line p-2 text-sm focus-within:ring-2">
            {file?.name ?? "Choose file"}
            <input id="digital-file" type="file" disabled={busy} className="sr-only" onChange={e => {
              const selectedFile = e.target.files?.[0];
              if (!selectedFile) return;
              setFile(selectedFile);
              onDraft?.(true);
            }} />
          </label>
        </div>
        <div>
          <label htmlFor="digital-max" className={label}>Download limit per buyer (1–1,000,000 or blank)</label>
          <input id="digital-max" inputMode="numeric" placeholder="Unlimited" value={form.maxDownloads} disabled={busy} onChange={(e) => { setForm({ ...form, maxDownloads: e.target.value }); onDraft?.(Boolean(file) || e.target.value !== "" || form.linkTtlDays !== "30"); }} className={input} />
        </div>
        <div>
          <label htmlFor="digital-ttl" className={label}>Link expires after (1–3,650 days)</label>
          <input id="digital-ttl" inputMode="numeric" value={form.linkTtlDays} disabled={busy} onChange={(e) => { setForm({ ...form, linkTtlDays: e.target.value }); onDraft?.(Boolean(file) || form.maxDownloads !== "" || e.target.value !== "30"); }} className={input} />
        </div>
        <div className="flex items-end">
          <button type="button" className={btn.secondary} disabled={busy} data-archway-action="cm.digital_asset.attach" onClick={() => void attach()}>
            <Upload className="size-3.5" aria-hidden />
            {busy ? "Working..." : "Attach file"}
          </button>
        </div>
      </div>}
      {removing && <ConfirmDialog open onOpenChange={open => { if (!open && !busy) setRemoving(null); }}
        size="wide" title={`Delete ${removing.filename}?`} description="Buyers’ download links for this file stop working. This change is separate from saving the product."
        danger busy={busy} confirmLabel="Delete file" onConfirm={() => {
          void call(`/variants/${removing.variantId}/digital-assets/${removing.id}`, { method: "DELETE" }, `Deleted ${removing.filename}.`);
          setRemoving(null);
        }} />}
    </SidePanel>
  );
}
