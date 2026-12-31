"use client";

import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import { SimpleSelect } from "../../../../components/ui/select.tsx";
import { requestLeave } from "../../../../components/save-bar.tsx";
import { useRouter } from "next/navigation";

import { useState } from "react";
import { FormDialog } from "../../../../components/inv-ui/form-dialog.tsx";
import { NoticeBanner } from "../../../../components/inv-ui/notices.tsx";
import { input, label } from "../../../../components/inv-ui/styles.ts";
import { useInvWrite } from "../../../../components/inv-ui/use-invwrite.ts";

type Duplicated = { newProduct: { id: string; title: string; handle: string; status: string; version: number } };

/** Collect a title, status and selective copy options for productDuplicate, then open the copy in the editor. */
export function DuplicateAction({ productId, title, onClose }: { onClose: () => void; productId: string; title: string }) {
  const router = useRouter();
  const { run, busy, notice } = useInvWrite();

  const [newTitle, setNewTitle] = useState(`${title}, copy`);
  const [status, setStatus] = useState<"DRAFT" | "ACTIVE">("DRAFT");
  const [includeImages, setIncludeImages] = useState(true);
  const [copySku, setCopySku] = useState(false);
  const [copyBarcode, setCopyBarcode] = useState(false);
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
    onClose();
    requestLeave(() => router.push(`/products/${p.id}?title=${encodeURIComponent(p.title)}&handle=${encodeURIComponent(p.handle)}&status=${encodeURIComponent(p.status)}&version=${p.version}`));
  }

  return (
    <>
      <FormDialog open title={`Duplicate ${title}`} onClose={onClose} onSubmit={submit} submitLabel="Duplicate product" busy={busy} banner={<NoticeBanner notice={notice} />}>
        <p className="text-sm text-muted wrap-anywhere">Options, variants, prices and fields are copied with the product.</p>
        <div>
          <label htmlFor="duplicate-title" className={label}>
            Title
          </label>
          <input id="duplicate-title" value={newTitle} onChange={(e) => setNewTitle(e.target.value)} className={`${input} !h-9`} />
        </div>
        <div>
          <label htmlFor="duplicate-status" className={label}>
            Status
          </label>
          <SimpleSelect className="h-9 text-sm font-normal" id="duplicate-status" value={status} onValueChange={(v) => setStatus(v as "DRAFT" | "ACTIVE")} options={[{ value: "DRAFT", label: "Draft" }, { value: "ACTIVE", label: "Active" }]} />
        </div>
        <fieldset className="space-y-2">
          <legend className="sr-only">Select details to copy</legend>
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <SharedCheckbox checked={includeImages} onCheckedChange={selectedValue => setIncludeImages(selectedValue === true)} className="size-4" />
            Duplicate images
          </label>
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <SharedCheckbox checked={copySku} onCheckedChange={selectedValue => setCopySku(selectedValue === true)} className="size-4" />
            Duplicate SKUs
          </label>
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <SharedCheckbox checked={copyBarcode} onCheckedChange={selectedValue => setCopyBarcode(selectedValue === true)} className="size-4" />
            Duplicate barcodes
          </label>
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <SharedCheckbox checked={copyInventory} onCheckedChange={selectedValue => setCopyInventory(selectedValue === true)} className="size-4" />
            Duplicate inventory quantities
          </label>
        </fieldset>
        <p className="text-[13px] text-muted">
          {status === "ACTIVE" && "The copy will be active. "}
          {copyInventory ? "Quantities in stock will be copied per location." : "The copy starts with no stock."}
        </p>
      </FormDialog>
    </>
  );
}
