"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Search, TriangleAlert } from "lucide-react";
import { PlainBadge } from "../../../components/badges.tsx";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../components/governed-notice.tsx";
import { Checkbox, FilterChips } from "@archwayai/ui/ui";
import { TitleSlot } from "@/components/frame-page.tsx";
import { LeaveGuard } from "@/components/save-bar.tsx";
import { Button } from "../../../components/ui/button.tsx";
import { formatMoney, minorToInput, moneyProblem } from "../../../lib/format.ts";
import type { MarketRecord } from "../../../lib/markets.ts";

type CatalogProductRow = {
  id: string;
  title: string;
  handle: string;
  status: string;
  variants?: {
    id: string;
    legacyId?: number;
    legacyResourceId?: string;
    gid?: string;
    title?: string;
    sku?: string | null;
    priceMinor?: string | number;
  }[];
};

type MarketFixedPriceRow = {
  variantId: string;
  variantGid: string;
  productId: string;
  productTitle: string;
  variantTitle: string;
  sku: string | null;
  shopPriceMinor: string;
  priceMinor: string;
  compareAtMinor: string | null;
};

type MarketCatalogResponse = {
  marketId: string;
  excludedProductIds: string[];
  includedCount: number;
  excludedCount: number;
};

type MarketPricesResponse = {
  marketId: string;
  currency: string;
  shopCurrency: string;
  prices: MarketFixedPriceRow[];
};

const inputCls =
  "w-full rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2.5 py-1.5 text-sm text-fg placeholder:text-muted focus:border-fg focus:outline-none";

export function MarketCatalogDialog({
  market,
  shopCurrency,
  canEdit,
}: {
  market: MarketRecord | null;
  shopCurrency: string;
  canEdit: boolean;

}) {
  const router = useRouter();
  const [catalogView, setCatalogView] = useState<"all" | "own" | "excluded">("all");
  const [includedOnly, setIncludedOnly] = useState(false);
  const [search, setSearch] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(Boolean(market));
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  const [included, setIncluded] = useState<number | null>(null);
  const [products, setProducts] = useState<CatalogProductRow[]>([]);
  const [savedExcluded, setSavedExcluded] = useState<Set<string>>(new Set());
  const [draftExcluded, setDraftExcluded] = useState<Set<string>>(new Set());

  const marketCurrency = market?.currencySettings.baseCurrency.toUpperCase() ?? shopCurrency;
  const [fixedPrices, setFixedPrices] = useState<Map<string, MarketFixedPriceRow>>(new Map());
  const [priceDrafts, setPriceDrafts] = useState<Record<string, string>>({});
  const [pendingResets, setPendingResets] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (!market) return;
    let cancelled = false;

    Promise.all([
      callAdminApi<MarketCatalogResponse>(`/markets/${encodeURIComponent(market.uuid)}/catalog`),
      callAdminApi<MarketPricesResponse>(`/markets/${encodeURIComponent(market.uuid)}/prices`),
      callAdminApi<{ products: CatalogProductRow[] }>("/products?first=100"),
    ])
      .then(([catalog, prices, result]) => {
        if (cancelled) return;
        if ([catalog, prices, result].some(r => r.status === 403)) {
          setFeedback({ kind: "error", message: "This admin cannot read the catalog or edit fixed prices. No changes were made." });
          return;
        }
        if (!catalog.ok || !prices.ok || !result.ok || !catalog.data || !prices.data || !result.data) throw new Error();
        const { data: cat } = catalog;
        const { data: pr } = prices;
        const { data: prods } = result;
        if (cancelled) return;
        setIncluded(cat.includedCount);
        const excl = new Set(cat?.excludedProductIds ?? []);
        setSavedExcluded(excl);
        setDraftExcluded(new Set(excl));
        setProducts(prods?.products ?? []);
        const byVariant = new Map<string, MarketFixedPriceRow>();
        const initialInputs: Record<string, string> = {};
        for (const p of pr?.prices ?? []) {
          byVariant.set(p.variantId, p);
          initialInputs[p.variantId] = minorToInput(p.priceMinor, marketCurrency);
        }
        setFixedPrices(byVariant);
        setPriceDrafts(initialInputs);
        setPendingResets(new Set());
      })
      .catch(() => {
        if (!cancelled) setFeedback({ kind: "error", message: "Could not load market catalog and prices." });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [market, marketCurrency, attempt]);



  const catalogDiff = useMemo(() => {
    const excludeProductIds: string[] = [];
    const includeProductIds: string[] = [];
    for (const id of draftExcluded) {
      if (!savedExcluded.has(id)) excludeProductIds.push(id);
    }
    for (const id of savedExcluded) {
      if (!draftExcluded.has(id)) includeProductIds.push(id);
    }
    return { excludeProductIds, includeProductIds, dirty: excludeProductIds.length > 0 || includeProductIds.length > 0 };
  }, [draftExcluded, savedExcluded]);

  const allVariants = useMemo(() => {
    const list: {
      productId: string;
      variantId: string;
      variantGid: string | null;
      productTitle: string;
      variantTitle: string;
      sku: string | null;
      shopPriceMinor: string;
      fixed: MarketFixedPriceRow | null;
    }[] = [];
    for (const p of products) {
      for (const v of p.variants ?? []) {
        const fixed = fixedPrices.get(v.id) ?? null;
        const legacyId = v.legacyResourceId ?? v.legacyId;
        const variantGid = fixed?.variantGid ?? v.gid ?? (legacyId && /^\d+$/.test(String(legacyId)) ? `gid://shopify/ProductVariant/${legacyId}` : null);
        list.push({
          productId: p.id,
          variantId: v.id,
          variantGid,
          productTitle: p.title,
          variantTitle: v.title ?? "Default",
          sku: v.sku ?? null,
          shopPriceMinor: String(v.priceMinor ?? ""),
          fixed,
        });
      }
    }
    for (const fixed of fixedPrices.values()) {
      if (list.some((item) => item.variantId === fixed.variantId)) continue;
      list.push({
        productId: fixed.productId,
        variantId: fixed.variantId,
        variantGid: fixed.variantGid,
        productTitle: fixed.productTitle,
        variantTitle: fixed.variantTitle,
        sku: fixed.sku,
        shopPriceMinor: fixed.shopPriceMinor,
        fixed,
      });
    }
    return list;
  }, [products, fixedPrices]);
  const groups = new Map<string, typeof allVariants>();
  const catalog = new Map(products.map(product => [product.id, product]));
  for (const row of allVariants) {
    const group = groups.get(row.productId);
    if (group) group.push(row);
    else groups.set(row.productId, [row]);
    if (!catalog.has(row.productId)) catalog.set(row.productId, {
      id: row.productId, title: row.productTitle, handle: "", status: "",
    });
  }
  const needle = search.trim().toLowerCase();
  const visible = [...catalog.values()].filter(product => {
    if (includedOnly && draftExcluded.has(product.id)) return false;
    if (catalogView === "excluded" && !draftExcluded.has(product.id)) return false;
    const variants = groups.get(product.id) ?? [];
    if (catalogView === "own" && !variants.some(row => row.fixed)) return false;
    return !needle || `${product.title} ${product.handle}`.toLowerCase().includes(needle)
      || variants.some(row => `${row.variantTitle} ${row.sku ?? ""}`.toLowerCase().includes(needle));
  });

  const priceChanges = useMemo(() => {
    const toSet: { variantId: string; variantGid: string; amount: string }[] = [];
    const toRemove: string[] = [];
    for (const row of allVariants) {
      if (!row.variantGid) continue;
      if (pendingResets.has(row.variantId)) {
        if (row.fixed) toRemove.push(row.variantGid);
        continue;
      }
      const typed = (priceDrafts[row.variantId] ?? "").trim();
      const saved = row.fixed ? minorToInput(row.fixed.priceMinor, marketCurrency) : "";
      if (typed !== saved) {
        toSet.push({ variantId: row.variantId, variantGid: row.variantGid, amount: typed });
      }
    }
    return { toSet, toRemove, dirty: toSet.length > 0 || toRemove.length > 0 };
  }, [allVariants, priceDrafts, pendingResets, marketCurrency]);

  function toggleProduct(productId: string) {
    setDraftExcluded((prev) => {
      const next = new Set(prev);
      if (next.has(productId)) next.delete(productId);
      else next.add(productId);
      return next;
    });
  }

  function markReset(variantId: string) {
    setPendingResets((prev) => new Set(prev).add(variantId));
  }

  function undoReset(variantId: string) {
    setPendingResets((prev) => {
      const next = new Set(prev);
      next.delete(variantId);
      return next;
    });
  }

  async function saveCatalog() {
    if (!market || !canEdit || !catalogDiff.dirty || saving) return;
    setSaving(true);
    setFeedback(null);
    try {
      const res = await callAdminApi<MarketCatalogResponse>(
        `/markets/${encodeURIComponent(market.uuid)}/catalog`,
        {
          method: "PUT",
          body: {
            includeProductIds: catalogDiff.includeProductIds,
            excludeProductIds: catalogDiff.excludeProductIds,
          },
          idempotencyKey: `ui-mkt-cat-${market.uuid}-${crypto.randomUUID()}`,
        },
      );
      if (res.pending) {
        setFeedback({ kind: "pending", ...res.pending });
      } else if (!res.ok) {
        setFeedback({ kind: "error", message: res.error ?? "Could not save catalog changes." });
      } else {
        const nextExcl = new Set(res.data?.excludedProductIds ?? [...draftExcluded]);
        setIncluded(res.data?.includedCount ?? null);
        setSavedExcluded(nextExcl);
        setDraftExcluded(new Set(nextExcl));
        setFeedback({ kind: "ok", message: "Market catalog updated." });
        router.refresh();
      }
    } catch {
      setFeedback({ kind: "error", message: "Could not confirm all changes. Reload before retrying." });
    } finally {
      setSaving(false);
    }
  }

  async function savePrices() {
    if (!market || !canEdit || !priceChanges.dirty || saving) return;
    for (const change of priceChanges.toSet) {
      const problem = moneyProblem(change.amount, marketCurrency);
      if (problem) return setFeedback({ kind: "error", message: "Fixed price. " + problem + " To remove the price, choose “Use default”." });
    }
    setSaving(true);
    setFeedback(null);
    try {
      if (priceChanges.toSet.length > 0) {
        const res = await callAdminApi(`/markets/${encodeURIComponent(market.uuid)}/prices`, {
          method: "PUT",
          body: {
            prices: priceChanges.toSet.map((p) => ({
              variantId: p.variantGid,
              price: { amount: p.amount, currencyCode: marketCurrency },
            })),
          },
          idempotencyKey: `ui-mkt-price-set-${market.uuid}-${crypto.randomUUID()}`,
        });
        if (res.pending) {
          setFeedback({ kind: "pending", ...res.pending });
          return;
        }
        if (!res.ok) {
          setFeedback({ kind: "error", message: res.error ?? "Could not save fixed prices." });
          return;
        }
      }

      if (priceChanges.toRemove.length > 0) {
        const res = await callAdminApi(`/markets/${encodeURIComponent(market.uuid)}/prices/delete`, {
          method: "POST",
          body: { variantIds: priceChanges.toRemove },
          idempotencyKey: `ui-mkt-price-del-${market.uuid}-${crypto.randomUUID()}`,
        });
        if (res.pending) {
          setFeedback({ kind: "pending", ...res.pending });
          return;
        }
        if (!res.ok) {
          setFeedback({ kind: "error", message: res.error ?? "Could not reset fixed prices." });
          return;
        }
      }

      const read = await callAdminApi<MarketPricesResponse>(`/markets/${encodeURIComponent(market.uuid)}/prices`);
      const refreshed = read.ok && read.data;
      if (!refreshed) throw new Error();
      if (refreshed) {
        const byVariant = new Map<string, MarketFixedPriceRow>();
        const inputs: Record<string, string> = {};
        for (const p of refreshed.prices) {
          byVariant.set(p.variantId, p);
          inputs[p.variantId] = minorToInput(p.priceMinor, marketCurrency);
        }
        setFixedPrices(byVariant);
        setPriceDrafts(inputs);
      }
      setPendingResets(new Set());
      setFeedback({ kind: "ok", message: "Fixed prices saved." });
      router.refresh();
    } catch {
      setFeedback({ kind: "error", message: "Could not confirm all changes. Reload before retrying." });
    } finally {
      setSaving(false);
    }
  }

  const changed = new Set([...priceChanges.toRemove, ...priceChanges.toSet.map(p => p.variantGid)]);
  const affected = catalogDiff.dirty ? catalogDiff.includeProductIds.length + catalogDiff.excludeProductIds.length
    : new Set(allVariants.filter(v => v.variantGid && changed.has(v.variantGid)).map(v => v.productId)).size;
  const dirty = catalogDiff.dirty || priceChanges.dirty;
  if (!loading && included === null) {
    return <div><div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <FilterChips label="Inclusion" value={catalogView} onValueChange={value => { setCatalogView(value); setIncludedOnly(false); }} options={[{ value: "all", label: "All" }, { value: "own", label: "Own price" }, { value: "excluded", label: "Excluded" }]} />
      <input type="search" className={inputCls + " max-w-56 text-[13px]!"} placeholder="Filter products" value={search} onChange={e => setSearch(e.target.value)} />
    </div><div className="mx-auto max-w-md space-y-3 py-20 text-center">
      <span className="mx-auto grid size-10 place-items-center rounded-md bg-surface-strong"><TriangleAlert aria-label="Warning" className="size-4"/></span>
      <h2 className="text-[15px] font-semibold">Catalog and prices could not load</h2>
      <p className="text-sm text-muted">The market’s other settings are available.</p>
      {feedback?.kind === "error" && feedback.message !== "Could not load market catalog and prices." && <GovernedFeedback feedback={feedback} />}
      <Button type="button" variant="secondary" onClick={() => {
        setFeedback(null);
        setLoading(true);
        setAttempt(previous => previous + 1);
      }}>Try again</Button>
    </div></div>;
  }
  return (
    <div className="min-w-0 space-y-4">
      <LeaveGuard dirty={dirty} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <FilterChips label="Inclusion" value={catalogView} onValueChange={value => { setCatalogView(value); setIncludedOnly(false); }} options={[
          { value: "all", label: "All" }, { value: "own", label: "Own price" }, { value: "excluded", label: "Excluded" },
        ]} />
        <label className="relative w-full sm:w-60">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted" aria-hidden />
          <input type="search" value={search} onChange={e => setSearch(e.target.value)}
            placeholder="Filter products" aria-label="Filter products, variants or SKU"
            className="h-8 w-full rounded-[var(--radius-sm)] border border-line-strong bg-surface pl-8 pr-2.5 text-[13px]" />
        </label>
      </div>
      <details className="text-[13px] text-muted">
        <summary>{includedOnly ? "More · Included only" : "More"}</summary>
        <label className="mt-2 flex items-center gap-2">
          <Checkbox checked={includedOnly} onCheckedChange={value => { setCatalogView("all"); setIncludedOnly(value === true); }} />
          Included only
        </label>
      </details>
      {feedback && <GovernedFeedback feedback={feedback} />}
      {dirty && <p className="text-[13px] text-muted">
        Changes affect {affected} product{affected === 1 ? "" : "s"} when applied. Save or discard before editing {catalogDiff.dirty ? "prices" : "inclusion"}.
        {priceChanges.dirty && ` ${priceChanges.toSet.length} override(s) to save, ${priceChanges.toRemove.length} reset(s) pending.`}
      </p>}
      {loading ? <p role="status">Loading catalog and pricing…</p> : included !== null && <>
        <div className="overflow-hidden rounded-md border border-line">
          <div className="hidden grid-cols-[minmax(0,1fr)_7rem_minmax(14rem,1fr)] gap-3 px-4 py-2.5 text-xs text-dim md:grid">
            <span>Product</span><span>Status</span>{!market?.primary && <span>Price in {marketCurrency}</span>}
          </div>
          {visible.length === 0 && <p className="p-4 text-sm text-muted">No matching products.</p>}
          <ul className="text-sm">
            {visible.map(product => {
              const excluded = draftExcluded.has(product.id);
              const variants = groups.get(product.id) ?? [];
              return <li key={product.id} className="grid items-center gap-3 border-t border-line px-4 py-3 md:grid-cols-[minmax(0,1fr)_7rem_minmax(14rem,1fr)]">
                <div className="flex min-w-0 items-center gap-3">
                  <Checkbox checked={!excluded} aria-label={`Include ${product.title}`}
                    disabled={!canEdit || saving || priceChanges.dirty || feedback?.kind === "pending"}
                    onCheckedChange={() => toggleProduct(product.id)} />
                  <div className="min-w-0 wrap-anywhere">
                    <p className="font-medium">{product.title}</p>
                    {variants.length === 1 && <p className="text-[13px] text-muted">{variants[0]?.variantTitle}</p>}
                  </div>
                </div>
                <PlainBadge label={excluded ? "Excluded" : "Included"} tone={excluded ? "neutral" : "success"} />
                {!market?.primary && <div className="space-y-2">
                  {!variants.length && "—"}
                  {variants.map(row => {
                    const reset = pendingResets.has(row.variantId);
                    const disabled = !canEdit || saving || feedback?.kind === "pending" || catalogDiff.dirty || !row.variantGid;
                    return <div key={row.variantId} className="space-y-1">
                      {variants.length > 1 && <p className="text-[13px]">{row.variantTitle}</p>}
                      <div className="flex flex-wrap items-center gap-2">
                        <input type="text" inputMode="decimal" disabled={disabled || reset}
                          aria-label={`Fixed price for ${product.title} ${row.variantTitle}`} placeholder="—"
                          value={reset ? "" : priceDrafts[row.variantId] ?? ""}
                          onChange={e => setPriceDrafts(prev => ({ ...prev, [row.variantId]: e.target.value }))}
                          className={`${inputCls} max-w-28 tabular-nums`} />
                        <span className="text-[13px] text-muted">{reset ? "Reset pending" : row.fixed || priceDrafts[row.variantId] ? "Own price" : "Default"}</span>
                        {canEdit && row.fixed && <button type="button" className="text-[13px] font-medium underline" disabled={disabled}
                          onClick={() => reset ? undoReset(row.variantId) : markReset(row.variantId)}>{reset ? "Undo" : "Use default"}</button>}
                      </div>
                      <p className="text-[13px] text-muted">{row.sku && `${row.sku} · `}Base ({shopCurrency}) {/^\d+$/.test(row.shopPriceMinor) ? formatMoney(row.shopPriceMinor, shopCurrency) : "—"}</p>
                    </div>;
                  })}
                </div>}
              </li>;
            })}
          </ul>
          <p className="border-t border-line px-4 py-3 text-[13px] text-muted">{included} included · {savedExcluded.size} excluded · {fixedPrices.size} fixed prices. Showing up to 100 products and saved overrides.</p>
        </div>
        {!market?.primary && <p className="text-[13px] text-muted">Variants without a fixed price inherit the converted {marketCurrency} price. You can undo a reset until you save.</p>}
      </>}
      {dirty && <TitleSlot>
        <Button type="button" variant="secondary" disabled={saving} onClick={() => {
          setDraftExcluded(new Set(savedExcluded));
          setPriceDrafts(Object.fromEntries([...fixedPrices].map(([id, row]) => [id, minorToInput(row.priceMinor, marketCurrency)])));
          setPendingResets(new Set());
        }}>Discard</Button>
        <Button type="button" disabled={feedback?.kind === "pending" || !canEdit || saving}
          onClick={() => void (catalogDiff.dirty ? saveCatalog() : savePrices())}>
          {saving ? "Saving…" : catalogDiff.dirty ? "Save catalog" : "Save price overrides"}
        </Button>
      </TitleSlot>}
    </div>
  );
}
