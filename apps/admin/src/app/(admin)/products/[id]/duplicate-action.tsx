"use client";

import { SimpleSelect } from "../../../../components/ui/select.tsx";
import { useRouter } from "next/navigation";
import { Copy } from "lucide-react";
import { useState } from "react";
import { FormDialog } from "../../../../components/inv-ui/form-dialog.tsx";
import { NoticeBanner } from "../../../../components/inv-ui/notices.tsx";
import { btn, input, label } from "../../../../components/inv-ui/styles.ts";
import { useInvWrite } from "../../../../components/inv-ui/use-invwrite.ts";

type Duplicated = { newProduct: { id: string; title: string; handle: string; status: string; version: number } };

/** Collect a title, status and selective copy options for productDuplicate, then open the copy in the editor. */
export function DuplicateAction({ productId, title }: { productId: string; title: string }) {
  const router = useRouter();
  const { run, busy, notice, setNotice } = useInvWrite();
  const [open, setOpen] = useState(false);
  const [newTitle, setNewTitle] = useState(`Copy of ${title}`);
  const [status, setStatus] = useState<"DRAFT" | "ACTIVE">("DRAFT");
  const [includeImages, setIncludeImages] = useState(true);
  const [copySku, setCopySku] = useState(true);
  const [copyBarcode, setCopyBarcode] = useState(true);
  const [copyInventory, setCopyInventory] = useState(false);

  async function submit() {
    const res = await run<Duplicated>(`/products/${productId}/duplicate`, {
      method: "POST",
      body: {
        newTitle: newTitle.trim(),
        newStatus: status,
        includeImages,
        copySku,
        copyBarcode,
        copyInventory,
      },
    });
    if (res.kind !== "ok") return;
    const p = res.data.newProduct;
    setOpen(false);
    router.push(`/products/${p.id}?title=${encodeURIComponent(p.title)}&handle=${encodeURIComponent(p.handle)}&status=${encodeURIComponent(p.status)}&version=${p.version}`);
  }

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setNotice(null);
          setOpen(true);
        }}
        className={btn.secondary}
      >
        <Copy className="size-3.5" aria-hidden />
        Duplicate
      </button>
      <FormDialog open={open} title="Duplicate product" onClose={() => setOpen(false)} onSubmit={submit} submitLabel="Duplicate" busy={busy} banner={<NoticeBanner notice={notice} />}>
        <div>
          <label htmlFor="duplicate-title" className={label}>
            Title
          </label>
          <input id="duplicate-title" value={newTitle} onChange={(e) => setNewTitle(e.target.value)} className={input} />
        </div>
        <div>
          <label htmlFor="duplicate-status" className={label}>
            Status
          </label>
          <SimpleSelect id="duplicate-status" value={status} onValueChange={(v) => setStatus(v as "DRAFT" | "ACTIVE")} options={[{ value: "DRAFT", label: "Draft" }, { value: "ACTIVE", label: "Active" }]} />
        </div>
        <fieldset className="space-y-2">
          <legend className={label}>Select details to copy</legend>
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input type="checkbox" checked={includeImages} onChange={(e) => setIncludeImages(e.target.checked)} className="size-4" />
            Duplicate images
          </label>
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input type="checkbox" checked={copySku} onChange={(e) => setCopySku(e.target.checked)} className="size-4" />
            Duplicate SKUs
          </label>
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input type="checkbox" checked={copyBarcode} onChange={(e) => setCopyBarcode(e.target.checked)} className="size-4" />
            Duplicate barcodes
          </label>
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input type="checkbox" checked={copyInventory} onChange={(e) => setCopyInventory(e.target.checked)} className="size-4" />
            Duplicate inventory quantities
          </label>
        </fieldset>
        <p className="text-xs text-muted">
          Options, variants, prices, and metafields are copied.{" "}
          {copyInventory ? "On-hand stock quantities will be copied per location." : "The copy starts with no stock."}
        </p>
      </FormDialog>
    </>
  );
}
