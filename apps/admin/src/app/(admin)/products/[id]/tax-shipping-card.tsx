"use client";

import { Switch } from "../../../../components/inv-ui/switch.tsx";
import { card, input, label } from "../../../../components/inv-ui/styles.ts";
import type { ProductVariantView } from "../../../../lib/inv/catalog.ts";
import { taxCodeProblem } from "../../../../lib/inv/tax-code.ts";
import { hasRealVariant } from "../../../../lib/inv/format.ts";
import type { VariantDraft } from "../../../../lib/inv/product-cards.ts";

/** Tax and shipping per variant, and the product-wide gift card flag. */
export function TaxShippingCard({
  variants,
  drafts,
  isGiftCard,
  onGiftCard,
  taxCode,
  onTaxCode,
  onChange,
}: {
  variants: ProductVariantView[];
  drafts: Record<string, VariantDraft>;
  isGiftCard: boolean;
  onGiftCard: (on: boolean) => void;
  taxCode: string;
  onTaxCode: (value: string) => void;
  onChange: (variantId: string, patch: Partial<VariantDraft>) => void;
}) {
  const taxCodeError = taxCodeProblem(taxCode);
  const multi = variants.length > 1 || variants.some((v) => hasRealVariant(v.title));
  return (
    <section className={`${card} divide-y divide-line`} aria-label="Tax and shipping">
      <h3 className="px-4 py-3 text-sm font-semibold text-fg">Tax and shipping</h3>
      <div className="px-4 py-4">
        <Switch label="This product is a gift card" help="Buying it issues a gift card code to the customer." checked={isGiftCard} onChange={onGiftCard} />
      </div>
      <div className="px-4 py-4">
        <label htmlFor="product-tax-code" className={label}>Tax code</label>
        <input
          id="product-tax-code"
          type="text"
          className={input}
          value={taxCode}
          onChange={(e) => onTaxCode(e.target.value)}
          maxLength={64}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={taxCodeError ? true : undefined}
          aria-describedby="product-tax-code-help"
        />
        <p id="product-tax-code-help" className="mt-1 text-xs text-muted">
          Leave empty to use the provider&apos;s default. Examples: Stripe Tax txcd_99999999, Avalara P0000000, Anrok product ID.
        </p>
        {taxCodeError && <p role="alert" className="mt-1 text-xs text-danger">{taxCodeError}</p>}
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
