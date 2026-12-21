"use client";

import { Switch } from "../../../../components/inv-ui/switch.tsx";
import { card, input, label } from "../../../../components/inv-ui/styles.ts";
import type { ProductVariantView } from "../../../../lib/inv/catalog.ts";
import { hasRealVariant } from "../../../../lib/inv/format.ts";
import type { VariantDraft } from "../../../../lib/inv/product-cards.ts";

/** Each variant has a barcode, a tracking setting and a choice to continue selling at zero stock. */
export function InventorySettingsCard({
  variants,
  drafts,
  onChange,
}: {
  variants: ProductVariantView[];
  drafts: Record<string, VariantDraft>;
  onChange: (variantId: string, patch: Partial<VariantDraft>) => void;
}) {
  const multi = variants.length > 1 || variants.some((v) => hasRealVariant(v.title));
  return (
    <section className={`${card} divide-y divide-line`} aria-label="Inventory settings">
      <h3 className="px-4 py-3 text-sm font-semibold text-fg">Inventory</h3>
      {variants.map((v) => {
        const d = drafts[v.id];
        if (!d) return null;
        const of = multi ? ` (${v.title})` : "";
        return (
          <div key={v.id} className="space-y-3 px-4 py-4">
            {multi && (
              <p className="text-sm font-medium text-fg">
                {v.title}
                {v.sku ? <span className="ml-2 text-xs font-normal text-muted">SKU: {v.sku}</span> : null}
              </p>
            )}
            <div className="max-w-sm">
              <label htmlFor={`barcode-${v.id}`} className={label}>
                Barcode (ISBN, UPC, GTIN, etc.){of}
              </label>
              <input id={`barcode-${v.id}`} value={d.barcode} onChange={(e) => onChange(v.id, { barcode: e.target.value })} className={input} />
            </div>
            <Switch label="Track quantity" ariaLabel={`Track quantity${of}`} checked={d.inventoryTracked} onChange={(on) => onChange(v.id, { inventoryTracked: on })} />
            <Switch
              label="Continue selling when out of stock"
              ariaLabel={`Continue selling when out of stock${of}`}
              help="Customers can still buy this when it has no stock left."
              checked={d.inventoryPolicy === "continue"}
              onChange={(on) => onChange(v.id, { inventoryPolicy: on ? "continue" : "deny" })}
            />
          </div>
        );
      })}
    </section>
  );
}
