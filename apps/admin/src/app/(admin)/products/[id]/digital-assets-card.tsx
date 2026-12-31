"use client";

import { ConfirmDialog } from "../../../../components/ui/dialog.tsx";
import { SimpleSelect } from "../../../../components/ui/select.tsx";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Trash2, Upload } from "lucide-react";
import { NoticeBanner, noticeFrom, type Notice } from "../../../../components/inv-ui/notices.tsx";
import { btn, card, input, label } from "../../../../components/inv-ui/styles.ts";
import { assetSummary, blankDigitalForm, digitalBody, digitalProblem, type DigitalAssetView, type DigitalForm } from "../../../../lib/digital-assets.ts";
import { interpretResponse } from "../../../../lib/inv/client.ts";

type VariantChoice = { id: string; title: string };

/** Digital downloads: the files a buyer is sent links to once a variant's order is paid, with the download cap and link lifetime of each. */
export function DigitalAssetsCard({ variants, assets }: { variants: VariantChoice[]; assets: Record<string, DigitalAssetView[]> }) {
  const router = useRouter();
  const [variantId, setVariantId] = useState(variants[0]?.id ?? "");
  const [form, setForm] = useState<DigitalForm>(blankDigitalForm);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [deleting, setDeleting] = useState<DigitalAssetView | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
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
    const file = fileInput.current?.files?.[0] ?? null;
    const problem = digitalProblem(form, file);
    if (problem || !file) {
      setNotice({ kind: "error", message: problem ?? "Choose a file to attach." });
      return;
    }
    const ok = await call(`/variants/${selected}/digital-assets`, { method: "POST", body: digitalBody(form, file) }, `Attached ${file.name}.`);
    if (ok && fileInput.current) fileInput.current.value = "";
  }

  if (variants.length === 0) return null;
  return (
    <section className={`${card} divide-y divide-line`} aria-label="Digital downloads">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        <div>
          <h3 className="text-sm font-semibold text-fg">Digital downloads</h3>
          <p className="mt-0.5 text-xs text-muted">Buyers get a signed download link on their order page and in their order email once the order is paid. Turn off &quot;physical product&quot; for variants that only ship files.</p>
        </div>
        {multi ? (
          <SimpleSelect ariaLabel="Variant" value={selected} onValueChange={setVariantId} options={variants.map((v) => ({ value: v.id, label: v.title }))} className="!w-auto min-w-[10rem]" />
        ) : null}
      </div>
      <div className="px-4 py-3">
        <NoticeBanner notice={notice} />
        {deleting && (
          <ConfirmDialog
            open
            onOpenChange={() => setDeleting(null)}
            title={`Delete ${deleting.filename}?`}
            description="Buyers’ download links for this file will stop working."
            danger
            busy={busy}
            confirmLabel="Delete file"
            onConfirm={async () => {
              await call(`/variants/${selected}/digital-assets/${deleting.id}`, { method: "DELETE" }, `Deleted ${deleting.filename}.`);
              setDeleting(null);
            }}
          />
        )}
        {files.length === 0 ? <p className="text-sm text-muted">No files attached{multi ? " to this variant" : ""} yet.</p> : null}
        <ul data-testid="digital-assets">
          {files.map((a) => (
            <li key={a.id} className="flex items-center justify-between gap-3 border-t border-line py-2 first:border-t-0">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-fg">{a.filename}</p>
                <p className="text-xs text-muted">{assetSummary(a)}</p>
              </div>
              <button
                type="button"
                className={btn.danger}
                disabled={busy}
                aria-label={`Delete ${a.filename}`}
                data-archway-action="cm.digital_asset.delete"
                onClick={() => setDeleting(a)}
              >
                <Trash2 className="size-3.5" aria-hidden />
                Delete
              </button>
            </li>
          ))}
        </ul>
      </div>
      <div className="grid gap-3 px-4 py-4 sm:grid-cols-3">
        <div className="sm:col-span-3">
          <label htmlFor="digital-file" className={label}>File (up to 50 MB)</label>
          <input id="digital-file" ref={fileInput} type="file" disabled={busy} className={input} />
        </div>
        <div>
          <label htmlFor="digital-max" className={label}>Downloads per buyer</label>
          <input id="digital-max" inputMode="numeric" placeholder="Unlimited" value={form.maxDownloads} disabled={busy} onChange={(e) => setForm({ ...form, maxDownloads: e.target.value })} className={input} />
        </div>
        <div>
          <label htmlFor="digital-ttl" className={label}>Link expires after (days)</label>
          <input id="digital-ttl" inputMode="numeric" value={form.linkTtlDays} disabled={busy} onChange={(e) => setForm({ ...form, linkTtlDays: e.target.value })} className={input} />
        </div>
        <div className="flex items-end">
          <button type="button" className={btn.secondary} disabled={busy} data-archway-action="cm.digital_asset.attach" onClick={() => void attach()}>
            <Upload className="size-3.5" aria-hidden />
            {busy ? "Working..." : "Attach file"}
          </button>
        </div>
      </div>
    </section>
  );
}
