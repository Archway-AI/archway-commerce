"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { callAdminApi } from "../../../components/governed-notice.tsx";
import { MultiCombobox, type ComboboxOption } from "../../../components/ui/combobox.tsx";
import type { ProductListResponse, ProductSummary } from "../../../lib/engine-types.ts";
import { formatMoney } from "../../../lib/format.ts";

export function SellingPlanResourcePicker({
  idPrefix,
  currency,
  initialProducts = [],
  productIds,
  variantIds,
  disabled = false,
  onChangeProducts,
  onChangeVariants,
}: {
  idPrefix: string;
  currency: string;
  initialProducts?: readonly ProductSummary[];
  productIds: readonly string[];
  variantIds: readonly string[];
  disabled?: boolean;
  onChangeProducts: (next: string[]) => void;
  onChangeVariants: (next: string[]) => void;
}) {
  const [products, setProducts] = useState<ProductSummary[]>(() => [...initialProducts]);
  const loadedRef = useRef(initialProducts.length > 0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (loadedRef.current) return;
    loadedRef.current = true;
    let alive = true;
    void callAdminApi<ProductListResponse>("/products?first=100").then((res) => {
      if (alive && res.ok && res.data?.products) {
        setProducts(res.data.products);
      }
    });
    return () => {
      alive = false;
    };
  }, []);

  function searchCatalog(query: string) {
    if (timerRef.current) clearTimeout(timerRef.current);
    const trimmed = query.trim();
    timerRef.current = setTimeout(async () => {
      const qs = new URLSearchParams({ first: "50" });
      if (trimmed) qs.set("q", trimmed);
      const res = await callAdminApi<ProductListResponse>(`/products?${qs.toString()}`);
      if (res.ok && res.data?.products) {
        setProducts((prev) => {
          const map = new Map(prev.map((p) => [p.id, p]));
          for (const p of res.data!.products) map.set(p.id, p);
          return [...map.values()];
        });
      }
    }, 200);
  }

  const productOptions: ComboboxOption[] = useMemo(
    () =>
      products.map((p) => ({
        value: p.id,
        label: p.title,
        hint: p.handle,
      })),
    [products],
  );

  const variantOptions: ComboboxOption[] = useMemo(
    () =>
      products.flatMap((p) =>
        (p.variants ?? []).map((v) => {
          const variantTitle = v.title && v.title !== "Default Title" ? ` — ${v.title}` : "";
          const price = v.priceMinor !== undefined ? ` (${formatMoney(v.priceMinor, v.currency ?? currency)})` : "";
          return {
            value: v.id,
            label: `${p.title}${variantTitle}${price}`,
            hint: v.sku ?? undefined,
          };
        }),
      ),
    [products, currency],
  );

  return (
    <div className="grid gap-3 border-t border-line pt-3 sm:grid-cols-2">
      <div>
        <label htmlFor={`${idPrefix}-products`} className="mb-1 block text-xs font-medium text-fg">
          Attached products <span className="font-normal text-muted">(optional)</span>
        </label>
        <MultiCombobox
          id={`${idPrefix}-products`}
          ariaLabel="Attached products"
          values={productIds}
          onChange={onChangeProducts}
          options={productOptions}
          onSearch={searchCatalog}
          placeholder="Search products to attach…"
          emptyText="No matching products"
          disabled={disabled}
        />
      </div>
      <div>
        <label htmlFor={`${idPrefix}-variants`} className="mb-1 block text-xs font-medium text-fg">
          Attached variants <span className="font-normal text-muted">(optional)</span>
        </label>
        <MultiCombobox
          id={`${idPrefix}-variants`}
          ariaLabel="Attached variants"
          values={variantIds}
          onChange={onChangeVariants}
          options={variantOptions}
          onSearch={searchCatalog}
          placeholder="Search specific variants…"
          emptyText="No matching variants"
          disabled={disabled}
        />
      </div>
    </div>
  );
}
