"use client";

import { Checkbox, Disclosure } from "@archwayai/ui/ui";
import { input, label } from "../../../../components/inv-ui/styles.ts";
import type { ProductVariantView } from "../../../../lib/inv/catalog.ts";
import { taxCodeProblem } from "../../../../lib/inv/tax-code.ts";

import { SimpleSelect } from "../../../../components/ui/select.tsx";
import { countryOptions } from "../../../../lib/general-form.ts";
import { customsProblem, type CustomsDraft, type VariantDraft } from "../../../../lib/inv/product-cards.ts";

/** Tax and shipping per variant, and the product-wide gift card flag. */
export function TaxShippingCard({
  variants,
  drafts,
  isGiftCard,
  onGiftCard,
  renderWeight,
  taxCodeKnown = true,
  taxCode,
  onTaxCode,
  onChange,
}: {
  variants: ProductVariantView[];
  drafts: Record<string, CustomsDraft & Pick<VariantDraft, "taxable" | "requiresShipping">>;
  isGiftCard: boolean;
  onGiftCard: (on: boolean) => void;
  renderWeight?: (id: string) => React.ReactNode;
  taxCodeKnown?: boolean;
  taxCode: string;
  onTaxCode: (value: string) => void;
  onChange: (variantId: string, patch: Partial<CustomsDraft & VariantDraft>) => void;
}) {
  const taxCodeError = taxCodeProblem(taxCode);
  const countries = countryOptions("");
  const multi = variants.length > 1;
  return (
    <section className="divide-y divide-line" aria-label="Tax and shipping">

      {variants.map((v) => {
        const d = drafts[v.id];
        if (!d) return null;
        const of = multi ? ` (${v.title})` : "";
        return (
          <div key={v.id} className="space-y-3 py-4">
            {multi && <p className="text-sm font-medium text-fg">{v.title}</p>}
            {d.requiresShipping === undefined ? <p>Physical product · Not known</p> : <label className="flex items-center gap-2 text-sm">
              <Checkbox aria-label={`This is a physical product${of}`} checked={d.requiresShipping}
                onCheckedChange={on => onChange(v.id, { requiresShipping: on === true })} /> Physical product
            </label>}
            {renderWeight?.(v.id)}
            {v.countryOfOrigin === undefined ? <p>Country of origin · Not known</p> :
              <div className="grid gap-1">
                <span className={label}>Country of origin</span>
                <SimpleSelect className="h-9 text-sm font-normal" ariaLabel={`Country of origin${of}`} value={d.countryOfOrigin}
                  options={countries} onValueChange={countryOfOrigin => onChange(v.id, { countryOfOrigin })} />
              </div>}
            {d.taxable === undefined ? <p>Charge tax · Not known</p> : <label className="flex items-center gap-2 text-sm">
              <Checkbox aria-label={`Charge tax on this product${of}`} checked={d.taxable}
                onCheckedChange={on => onChange(v.id, { taxable: on === true })} /> Charge tax
            </label>}
          </div>
        );
      })}
      <div className="py-4">
        {isGiftCard === undefined ? "Gift card status · Not known" : <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={isGiftCard} onCheckedChange={on => onGiftCard(on === true)} /> This product is a gift card
        </label>}
        {isGiftCard && <p className="text-sm text-muted">Buying it issues a gift card code to the customer.</p>}
      </div>
      <Disclosure summary="For developers" open openOnError className="py-4">
        {variants.map(v => {
          const d = drafts[v.id];
          if (!d) return null;
          const problem = customsProblem(d.hsCode);
          return <label key={v.id} className="mb-3 grid gap-1 text-[13px] font-medium [&_input]:font-normal">
            Customs code{multi ? ` (${v.title})` : ""}
            <input value={d.hsCode} className={input} disabled={v.hsCode === undefined}
              placeholder={v.hsCode === undefined ? "Not known" : undefined}
              aria-invalid={!!problem} onChange={e => onChange(v.id, { hsCode: e.target.value })} />
            {problem && <span role="alert" className="text-xs text-danger">{problem}</span>}
          </label>;
        })}
        <label htmlFor="product-tax-code" className={label}>Tax code</label>
        <input
          disabled={!taxCodeKnown}
          placeholder={taxCodeKnown ? undefined : "Not known"}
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
      </Disclosure>
    </section>
  );
}
