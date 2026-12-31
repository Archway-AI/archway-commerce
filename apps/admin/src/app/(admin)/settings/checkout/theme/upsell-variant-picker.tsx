"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Plus, Search, X } from "lucide-react";
import { callAdminApi } from "../../../../../components/governed-notice.tsx";
import { Field, TextInput } from "../../../../../components/settings-kit.tsx";
import { Badge } from "../../../../../components/ui/badge.tsx";
import type { ProductListResponse, ProductSummary } from "../../../../../lib/engine-types.ts";
import {
  MAX_UPSELL_VARIANTS,
  addUpsellVariantId,
  buildUpsellPickerOptions,
  hasUpsellVariant,
  numericVariantId,
  parseManualVariantIds,
  removeUpsellVariantId,
} from "./upsell-variants.ts";

export function UpsellVariantPicker({
  variantIds,
  onChange,
}: {
  variantIds: string[];
  onChange: (next: string[]) => void;
}) {
  const [query, setQuery] = useState("");
  const [products, setProducts] = useState<ProductSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fetchedOnce = useRef(false);

  async function fetchProducts(searchTerm: string) {
    setLoading(true);
    setLoadError(null);
    try {
      const qs = new URLSearchParams({ first: "50" });
      if (searchTerm.trim()) qs.set("q", searchTerm.trim());
      const res = await callAdminApi<ProductListResponse>(`/products?${qs.toString()}`);
      if (!res.ok) {
        setLoadError(res.error ?? "Could not load products.");
      } else {
        setProducts(res.data?.products ?? []);
      }
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (!pickerOpen) return;
    if (!fetchedOnce.current) {
      fetchedOnce.current = true;
      void fetchProducts(query);
      return;
    }
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      void fetchProducts(query);
    }, 200);
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [pickerOpen, query]);

  const options = useMemo(() => buildUpsellPickerOptions(products), [products]);
  const optionByToken = useMemo(() => {
    const map = new Map<string, (typeof options)[number]>();
    for (const opt of options) {
      if (opt.token) map.set(opt.token, opt);
    }
    return map;
  }, [options]);

  const activeIds = useMemo(() => variantIds.map((v) => v.trim()).filter(Boolean), [variantIds]);
  const atLimit = activeIds.length >= MAX_UPSELL_VARIANTS;
  const anyNumericToken = options.some((o) => o.token !== null);

  return (
    <div className="space-y-2.5">
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-fg">
            Offer variants ({activeIds.length} of {MAX_UPSELL_VARIANTS})
          </span>
          <button
            type="button"
            onClick={() => setPickerOpen((open) => !open)}
            aria-expanded={pickerOpen}
            className="text-xs font-medium text-fg underline underline-offset-4 hover:text-muted"
          >
            {pickerOpen ? "Hide catalog picker" : "Browse catalog"}
          </button>
        </div>

        {activeIds.length > 0 && (
          <ul className="flex flex-wrap gap-1.5" aria-label="Selected offer variants">
            {activeIds.map((raw) => {
              const bare = numericVariantId(raw);
              const matched = bare ? optionByToken.get(bare) : undefined;
              const display = matched ? matched.label : bare ? `#${bare}` : raw;
              return (
                <li key={raw}>
                  <Badge variant="neutral" className="pr-1">
                    <span className="max-w-[200px] truncate">{display}</span>
                    <button
                      type="button"
                      aria-label={`Remove variant ${display}`}
                      onClick={() => onChange(removeUpsellVariantId(variantIds, raw))}
                      className="ml-0.5 rounded-full p-0.5 hover:bg-hover"
                    >
                      <X className="size-3" aria-hidden />
                    </button>
                  </Badge>
                </li>
              );
            })}
          </ul>
        )}

        {pickerOpen && (
          <div className="space-y-2 rounded-[var(--radius-md)] border border-line bg-bg p-2.5" data-testid="upsell-variant-picker">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted" aria-hidden />
              <input
                type="search"
                aria-label="Search products for upsell offer"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search products or SKUs…"
                className="h-8 w-full rounded-[var(--radius-sm)] border border-line-strong bg-surface pl-8 pr-2.5 text-xs text-fg outline-none focus:border-fg"
              />
            </div>

            {loadError && <p role="alert" className="text-xs text-danger">{loadError}</p>}

            {!loading && options.length > 0 && !anyNumericToken && (
              <p className="text-xs text-muted">
                This store&apos;s product list does not include numeric variant IDs yet. Enter numeric variant IDs in the field below.
              </p>
            )}

            <ul
              role="listbox"
              aria-label="Catalog variants"
              className="max-h-48 divide-y divide-line overflow-y-auto rounded-[var(--radius-sm)] border border-line bg-surface"
            >
              {loading && options.length === 0 ? (
                <li className="px-2.5 py-3 text-center text-xs text-muted">Loading products…</li>
              ) : options.length === 0 ? (
                <li className="px-2.5 py-3 text-center text-xs text-muted">No matching products.</li>
              ) : (
                options.map((opt) => {
                  const selected = opt.token ? hasUpsellVariant(activeIds, opt.token) : false;
                  const disabled = !opt.token || selected || atLimit;
                  return (
                    <li key={opt.id} className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs">
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-medium text-fg">{opt.productTitle}</p>
                        <p className="truncate text-muted">
                          {opt.variantTitle !== "Default Title" ? opt.variantTitle : "Default"}
                          {opt.sku ? <span className="ml-1.5 font-mono">{opt.sku}</span> : null}
                          {opt.priceLabel ? <span className="ml-1.5 tabular-nums">{opt.priceLabel}</span> : null}
                          {opt.token ? <span className="ml-1.5 font-mono">#{opt.token}</span> : null}
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={disabled}
                        onClick={() => {
                          if (opt.token) onChange(addUpsellVariantId(variantIds, opt.token));
                        }}
                        className="inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2 py-1 text-xs font-medium text-fg hover:bg-hover disabled:opacity-45"
                      >
                        <Plus className="size-3" aria-hidden />
                        {selected ? "Added" : "Add"}
                      </button>
                    </li>
                  );
                })
              )}
            </ul>
          </div>
        )}
      </div>

      <Field
        id="offer-variants"
        label="Variant IDs"
        help="Pick from the catalog above or enter up to three numeric variant IDs separated by commas. Prices and availability come from the catalog."
      >
        <TextInput
          id="offer-variants"
          value={variantIds.join(",")}
          onChange={(value) => onChange(parseManualVariantIds(value))}
        />
      </Field>
    </div>
  );
}
