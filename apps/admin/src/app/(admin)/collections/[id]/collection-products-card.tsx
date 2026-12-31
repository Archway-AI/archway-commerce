"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowDown, ArrowUp, Plus, X } from "lucide-react";
import { ProductThumb } from "../../../../components/inv-ui/product-thumb.tsx";
import { StatusBadge } from "../../../../components/inv-ui/status-badge.tsx";
import { btn } from "../../../../components/inv-ui/styles.ts";
import type { CollectionProduct } from "../../../../lib/inv/catalog.ts";
import { plural } from "../../../../lib/inv/format.ts";
import { PRODUCT_STATUS_TONE, productStatusLabel } from "./product-picker.tsx";

/**
 * The products in the collection, in their saved order. A manual collection lets the merchant add, remove and (when it is sorted manually) move
 * products; a smart collection lists what its saved conditions chose and changes only when the conditions are saved.
 */
export function CollectionProductsCard({
  products,
  total,
  smart,
  canReorder,
  busy,
  onAdd,
  onRemove,
  onMove,
  hint,
  sort,
}: {
  products: CollectionProduct[];
  total: number;
  smart: boolean;
  canReorder: boolean;
  busy: boolean;
  onAdd: () => void;
  onRemove: (p: CollectionProduct) => void;
  onMove: (p: CollectionProduct, newPosition: number) => void;
  sort?: ReactNode;
  hint?: string | undefined;
}) {
  const [limit, setLimit] = useState(4);
  const shown = smart ? products.slice(0, limit) : products;
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
        <h3 className="mr-auto text-sm font-medium text-fg">Products in this collection</h3>
        {sort}
        {!smart && (
          <button type="button" aria-describedby="collection-membership-scope" onClick={onAdd} disabled={busy} className={btn.secondary}>
            <Plus className="size-3.5" aria-hidden />
            Add products
          </button>
        )}
      </div>
      {!smart && (
        <p id="collection-membership-scope" data-testid="collection-membership-scope" className="px-4 py-2 text-xs text-muted">
          Adding, removing, or reordering products saves immediately. Title, details, sort order, and collection type save when you click Save.
        </p>
      )}
      {hint ? <p className="px-4 py-2 text-xs text-muted">{hint}</p> : null}
      {products.length === 0 ? (
        <div className="border-t border-line px-4 py-8 text-center">
          <p className="text-sm font-medium text-fg">{smart ? "No products match these conditions yet" : "There are no products in this collection"}</p>
          <p className="mt-1 text-sm text-muted">{smart ? "Change the conditions and save to see matching products." : "Add products so customers can find them here."}</p>
        </div>
      ) : (
        <>
        <div className="flex justify-between px-4 py-2 text-xs text-dim"><span>Product</span><span>Status</span></div>
        <ul aria-label="Products in this collection" className="divide-y divide-line border-t border-line">
          {shown.map((p, i) => (
            <li key={p.id} className="flex items-center gap-3 px-4 py-2">
              <ProductThumb url={p.imageUrl} />
              <Link href={`/products/${p.id}`} className="min-w-0 flex-1 truncate text-sm font-medium text-fg hover:underline">
                {p.title}
              </Link>
              <StatusBadge label={productStatusLabel(p.status)} tone={PRODUCT_STATUS_TONE[p.status as keyof typeof PRODUCT_STATUS_TONE] ?? "neutral"} />
              {canReorder && (
                <span className="flex shrink-0">
                  <button
                    type="button"
                    aria-describedby="collection-membership-scope"
                    aria-label={`Move ${p.title} up`}
                    disabled={busy || i === 0}
                    onClick={() => onMove(p, i - 1)}
                    className="inline-flex size-7 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg disabled:opacity-30"
                  >
                    <ArrowUp className="size-4" aria-hidden />
                  </button>
                  <button
                    type="button"
                    aria-describedby="collection-membership-scope"
                    aria-label={`Move ${p.title} down`}
                    disabled={busy || i === products.length - 1}
                    onClick={() => onMove(p, i + 1)}
                    className="inline-flex size-7 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg disabled:opacity-30"
                  >
                    <ArrowDown className="size-4" aria-hidden />
                  </button>
                </span>
              )}
              {!smart && (
                <button
                  type="button"
                  aria-describedby="collection-membership-scope"
                  aria-label={`Remove ${p.title} from collection`}
                  disabled={busy}
                  onClick={() => onRemove(p)}
                  className="inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg disabled:opacity-30"
                >
                  <X className="size-4" aria-hidden />
                </button>
              )}
            </li>
          ))}
        </ul>
        </>
      )}
      <p className="flex items-center justify-between border-t border-line px-4 py-3 text-[13px] text-muted">
        <span>{shown.length} of {plural(total, "product")}</span>
        {shown.length < products.length && <button type="button" className={btn.secondary} onClick={() => setLimit(n => n + 20)}>Show more</button>}
      </p>
    </div>
  );
}
