"use client";

import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import { Search } from "lucide-react";
import { useEffect, useState } from "react";
import { FormDialog } from "../../../../components/inv-ui/form-dialog.tsx";
import { NoticeBanner, type Notice } from "../../../../components/inv-ui/notices.tsx";
import { ProductThumb } from "../../../../components/inv-ui/product-thumb.tsx";
import { StatusBadge } from "../../../../components/inv-ui/status-badge.tsx";
import { input } from "../../../../components/inv-ui/styles.ts";
import { invRead } from "../../../../lib/inv/client.ts";
import type { PickerProduct } from "../../../../lib/inv/catalog.ts";

export const PRODUCT_STATUS_TONE = { active: "success", draft: "info", archived: "neutral" } as const;
export const productStatusLabel = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Search the catalog and select products to add. Products already in the collection appear disabled. */
export function ProductPicker({
  open,
  existing,
  busy,
  notice,
  onClose,
  onAdd,
}: {
  open: boolean;
  existing: ReadonlySet<string>;
  busy: boolean;
  notice: Notice | null;
  onClose: () => void;
  onAdd: (products: PickerProduct[]) => void | Promise<void>;
}) {
  const [q, setQ] = useState("");
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [results, setResults] = useState<PickerProduct[] | null>(null);
  const [picked, setPicked] = useState<Map<string, PickerProduct>>(new Map());

  useEffect(() => {
    if (!open) return;
    let alive = true;
    const timer = setTimeout(async () => {
      setFailed(false);
      setResults(null);
      const res = await invRead<{ products: PickerProduct[] }>(`/catalog/product-search?q=${encodeURIComponent(q)}&limit=25`);
      if (!alive) return;
      if (res?.products) setResults(res.products);
      else setFailed(true);
    }, q ? 250 : 0);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [open, q, attempt]);

  function toggle(p: PickerProduct) {
    setPicked((prev) => {
      const next = new Map(prev);
      if (next.has(p.id)) next.delete(p.id);
      else next.set(p.id, p);
      return next;
    });
  }

  function close() {
    setPicked(new Map());
    setQ("");
    onClose();
  }

  return (
    <FormDialog
      open={open}
      title="Add products"
      onClose={close}
      onSubmit={async () => {
        if (picked.size === 0) return;
        await onAdd([...picked.values()]);
        setPicked(new Map());
      }}
      submitLabel={picked.size > 0 ? `Add ${picked.size} ${picked.size === 1 ? "product" : "products"}` : "Add products"}
      busy={busy}
      wide="medium"
      banner={<NoticeBanner notice={notice} />}
    >
      <p className="text-sm text-muted">Changes to membership save separately from collection details. Adding products saves immediately and Discard cannot undo it.</p>
      <div className="relative">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted" aria-hidden />
        <input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          aria-label="Search products"
          placeholder="Search products"
          className={`${input} !pl-8`}
        />
      </div>
      <div className="overflow-hidden rounded-[var(--radius-md)] border border-line">
      <div className="flex justify-between border-b border-line px-4 py-2 text-xs text-dim"><span className="pl-9">Product</span><span className="w-20 sm:w-24">Status</span></div>
      {failed ? <div role="alert">Could not load products. <button type="button" className="underline" onClick={() => setAttempt(n => n + 1)}>Try again</button></div> :
      <ul role="listbox" aria-label="Products" aria-multiselectable className="max-h-72 divide-y divide-line overflow-y-auto">
        {results === null ? (
          <li className="px-3 py-6 text-center text-sm text-muted">Searching…</li>
        ) : results.length === 0 ? (
          <li className="px-3 py-6 text-center text-sm text-muted">No products match your search.</li>
        ) : (
          results.map((p) => {
            const inside = existing.has(p.id);
            return (
              <li key={p.id} role="option" aria-selected={picked.has(p.id)} className="flex items-center gap-3 px-4 py-3">
                <SharedCheckbox
                  id={`pick-${p.id}`}
                  checked={inside || picked.has(p.id)}
                  disabled={inside}
                  onCheckedChange={() => toggle(p)}
                  aria-label={`Select ${p.title}`}
                  className="size-4"
                />
                <label htmlFor={`pick-${p.id}`} className="flex min-w-0 flex-1 cursor-pointer items-center gap-3">
                  {p.imageUrl && <ProductThumb url={p.imageUrl} />}
                  <span className="min-w-0 flex-1 text-sm font-medium text-fg [overflow-wrap:anywhere]">{p.title}</span>
                </label>
                {inside ? <span className="text-[13px] text-muted">Already added</span> : null}
                <span className="w-20 shrink-0 sm:w-24 [&_[data-slot=badge]]:text-[13px]! [&_[data-slot=badge]]:font-normal!"><StatusBadge label={productStatusLabel(p.status)} tone={PRODUCT_STATUS_TONE[p.status as keyof typeof PRODUCT_STATUS_TONE] ?? "neutral"} /></span>
              </li>
            );
          })
        )}
      </ul>}
      </div>
    </FormDialog>
  );
}
