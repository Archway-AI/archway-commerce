"use client";

import { Switch } from "../../../../components/inv-ui/switch.tsx";
import { card } from "../../../../components/inv-ui/styles.ts";
import type { ProductVariantView } from "../../../../lib/inv/catalog.ts";
import { hasRealVariant } from "../../../../lib/inv/format.ts";
import type { VariantDraft } from "../../../../lib/inv/product-cards.ts";

/** Tax and shipping per variant, and the product-wide gift card flag. */
export function TaxShippingCard({
  variants,
  drafts,
  isGiftCard,
  onGiftCard,
  onChange,
}: {
  variants: ProductVariantView[];
  drafts: Record<string, VariantDraft>;
  isGiftCard: boolean;
  onGiftCard: (on: boolean) => void;
  onChange: (variantId: string, patch: Partial<VariantDraft>) => void;
}) {
  const multi = variants.length > 1 || variants.some((v) => hasRealVariant(v.title));
  return (
    <section className={`${card} divide-y divide-line`} aria-label="Tax and shipping">
      <h3 className="px-4 py-3 text-sm font-semibold text-fg">Tax and shipping</h3>
      <div className="px-4 py-4">
        <Switch label="This product is a gift card" help="Buying it issues a gift card code to the customer." checked={isGiftCard} onChange={onGiftCard} />
      </div>
      {variants.map((v) => {
        const d = drafts[v.id];
        if (!d) return null;
        const of = multi ? ` (${v.title})` : "";
        return (
          <div key={v.id} className="space-y-3 px-4 py-4">
            {multi && <p className="text-sm font-medium text-fg">{v.title}</p>}
            <Switch label="Charge tax on this product" ariaLabel={`Charge tax on this product${of}`} checked={d.taxable} onChange={(on) => onChange(v.id, { taxable: on })} />
            <Switch
              label="This is a physical product"
              ariaLabel={`This is a physical product${of}`}
              help="Turn this off for products that are not shipped, like a download or a service."
              checked={d.requiresShipping}
              onChange={(on) => onChange(v.id, { requiresShipping: on })}
            />
          </div>
        );
      })}
    </section>
  );
}
