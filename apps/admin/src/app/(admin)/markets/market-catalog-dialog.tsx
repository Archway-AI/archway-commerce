"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { RotateCcw, Search, Undo2 } from "lucide-react";
import { PlainBadge } from "../../../components/badges.tsx";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../components/governed-notice.tsx";
import { ModalDialog } from "../../../components/modal-dialog.tsx";
import { Button } from "../../../components/ui/button.tsx";
import { formatMoney, minorToInput } from "../../../lib/format.ts";
import type { MarketRecord } from "../../../lib/markets.ts";

type CatalogProductRow = {
  id: string;
  title: string;
  handle: string;
  status: string;
  variants?: {
    id: string;
    legacyId?: number;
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
  "w-full rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2.5 py-1.5 text-xs text-fg placeholder:text-muted focus:border-fg focus:outline-none";

export function MarketCatalogDialog({
  market,
  shopCurrency,
  canEdit,
  onClose,
}: {
  market: MarketRecord | null;
  shopCurrency: string;
  canEdit: boolean;
  onClose: () => void;
}) {
  const router = useRouter();
  const [tab, setTab] = useState<"catalog" | "prices">("catalog");
  const [catalogView, setCatalogView] = useState<"all" | "included" | "excluded">("all");
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(Boolean(market));
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  const [products, setProducts] = useState<CatalogProductRow[]>([]);
  const [savedExcluded, setSavedExcluded] = useState<Set<string>>(new Set());
  const [draftExcluded, setDraftExcluded] = useState<Set<string>>(new Set());

  const [fixedPrices, setFixedPrices] = useState<Map<string, MarketFixedPriceRow>>(new Map());
  const [priceDrafts, setPriceDrafts] = useState<Record<string, string>>({});
  const [pendingResets, setPendingResets] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (!market) return;
    let cancelled = false;

    Promise.all([
      fetch(`/api/admin/markets/${encodeURIComponent(market.uuid)}/catalog`).then((r) => (r.ok ? (r.json() as Promise<MarketCatalogResponse>) : null)),
      fetch(`/api/admin/markets/${encodeURIComponent(market.uuid)}/prices`).then((r) => (r.ok ? (r.json() as Promise<MarketPricesResponse>) : null)),
      fetch("/api/admin/products?first=100").then((r) => (r.ok ? (r.json() as Promise<{ products?: CatalogProductRow[] }>) : null)),
    ])
      .then(([cat, pr, prods]) => {
        if (cancelled) return;
        const excl = new Set(cat?.excludedProductIds ?? []);
        setSavedExcluded(excl);
        setDraftExcluded(new Set(excl));
        setProducts(prods?.products ?? []);
        const byVariant = new Map<string, MarketFixedPriceRow>();
        const initialInputs: Record<string, string> = {};
        const priceCurrency = (pr?.currency ?? market.currencySettings.baseCurrency ?? shopCurrency).toUpperCase();
        for (const p of pr?.prices ?? []) {
          byVariant.set(p.variantId, p);
          initialInputs[p.variantId] = minorToInput(p.priceMinor, priceCurrency);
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
  }, [market, shopCurrency]);

  const marketCurrency = market?.currencySettings.baseCurrency.toUpperCase() ?? shopCurrency;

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

  const filteredProducts = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return products.filter((p) => {
      const isExcluded = draftExcluded.has(p.id);
      if (catalogView === "included" && isExcluded) return false;
      if (catalogView === "excluded" && !isExcluded) return false;
      if (!needle) return true;
      return `${p.title} ${p.handle}`.toLowerCase().includes(needle);
    });
  }, [products, draftExcluded, catalogView, search]);

  const variantRows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const list: {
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
        const variantGid = fixed?.variantGid ?? v.gid ?? (typeof v.legacyId === "number" ? `gid://shopify/ProductVariant/${v.legacyId}` : null);
        if (needle && !`${p.title} ${v.title ?? ""} ${v.sku ?? ""}`.toLowerCase().includes(needle)) continue;
        list.push({
          variantId: v.id,
          variantGid,
          productTitle: p.title,
          variantTitle: v.title ?? "Default",
          sku: v.sku ?? null,
          shopPriceMinor: String(v.priceMinor ?? "0"),
          fixed,
        });
      }
    }
    for (const fixed of fixedPrices.values()) {
      if (list.some((item) => item.variantId === fixed.variantId)) continue;
      if (needle && !`${fixed.productTitle} ${fixed.variantTitle} ${fixed.sku ?? ""}`.toLowerCase().includes(needle)) continue;
      list.push({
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
  }, [products, fixedPrices, search]);

  const priceChanges = useMemo(() => {
    const toSet: { variantId: string; variantGid: string; amount: string }[] = [];
    const toRemove: string[] = [];
    for (const row of variantRows) {
      if (!row.variantGid) continue;
      if (pendingResets.has(row.variantId)) {
        if (row.fixed) toRemove.push(row.variantGid);
        continue;
      }
      const typed = (priceDrafts[row.variantId] ?? "").trim();
      const saved = row.fixed ? minorToInput(row.fixed.priceMinor, marketCurrency) : "";
      if (typed && typed !== saved) {
        toSet.push({ variantId: row.variantId, variantGid: row.variantGid, amount: typed });
      }
    }
    return { toSet, toRemove, dirty: toSet.length > 0 || toRemove.length > 0 };
  }, [variantRows, priceDrafts, pendingResets, marketCurrency]);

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
        setSavedExcluded(nextExcl);
        setDraftExcluded(new Set(nextExcl));
        setFeedback({ kind: "ok", message: "Market catalog updated." });
        router.refresh();
      }
    } finally {
      setSaving(false);
    }
  }

  async function savePrices() {
    if (!market || !canEdit || !priceChanges.dirty || saving) return;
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

      const refreshed = await fetch(`/api/admin/markets/${encodeURIComponent(market.uuid)}/prices`).then((r) =>
        r.ok ? (r.json() as Promise<MarketPricesResponse>) : null,
      );
      if (refreshed) {
        const byVariant = new Map<string, MarketFixedPriceRow>();
        const inputs: Record<string, string> = {};
        const refreshedCurrency = (refreshed.currency ?? marketCurrency).toUpperCase();
        for (const p of refreshed.prices) {
          byVariant.set(p.variantId, p);
          inputs[p.variantId] = minorToInput(p.priceMinor, refreshedCurrency);
        }
        setFixedPrices(byVariant);
        setPriceDrafts(inputs);
      }
      setPendingResets(new Set());
      setFeedback({ kind: "ok", message: "Fixed prices saved." });
      router.refresh();
    } finally {
      setSaving(false);
    }
  }

  const includedCount = Math.max(0, products.length - draftExcluded.size);

  return (
    <ModalDialog
      open={Boolean(market)}
      onClose={onClose}
      title={market ? `${market.name}: Catalog & fixed prices` : "Market catalog"}
      size="wide"
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2.5">
          <div className="inline-flex rounded-[var(--radius-sm)] border border-line bg-surface-subtle p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setTab("catalog")}
              className={`rounded px-3 py-1 font-medium ${tab === "catalog" ? "bg-primary text-on-primary" : "text-muted hover:text-fg"}`}
            >
              Products ({includedCount} included · {draftExcluded.size} excluded)
            </button>
            {!market?.primary && (
              <button
                type="button"
                onClick={() => setTab("prices")}
                className={`rounded px-3 py-1 font-medium ${tab === "prices" ? "bg-primary text-on-primary" : "text-muted hover:text-fg"}`}
              >
                Fixed prices ({fixedPrices.size} customized)
              </button>
            )}
          </div>

          <div className="relative w-full sm:w-60">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted" aria-hidden />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={tab === "catalog" ? "Filter products" : "Filter variants or SKU"}
              className="h-8 w-full rounded-[var(--radius-sm)] border border-line-strong bg-surface pl-8 pr-2.5 text-xs text-fg"
            />
          </div>
        </div>

        {feedback && <GovernedFeedback feedback={feedback} />}

        {loading ? (
          <p className="py-6 text-center text-sm text-muted">Loading catalog and pricing…</p>
        ) : tab === "catalog" ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              {(["all", "included", "excluded"] as const).map((view) => (
                <button
                  key={view}
                  type="button"
                  onClick={() => setCatalogView(view)}
                  className={`rounded-full border px-2.5 py-0.5 font-medium capitalize ${
                    catalogView === view ? "border-fg bg-surface-strong text-fg" : "border-line text-muted hover:text-fg"
                  }`}
                >
                  {view}
                </button>
              ))}
            </div>

            {filteredProducts.length === 0 ? (
              <p className="py-6 text-center text-xs text-muted">No matching products in this view.</p>
            ) : (
              <ul className="max-h-80 divide-y divide-line overflow-y-auto rounded-[var(--radius-md)] border border-line">
                {filteredProducts.map((p) => {
                  const excluded = draftExcluded.has(p.id);
                  return (
                    <li key={p.id} className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
                      <div className="min-w-0">
                        <p className="truncate font-medium text-fg">{p.title}</p>
                        <p className="text-[11px] text-muted">{p.handle} · {p.status}</p>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <PlainBadge label={excluded ? "Excluded" : "Included"} tone={excluded ? "neutral" : "success"} />
                        {canEdit && (
                          <Button type="button" variant="secondary" size="sm" onClick={() => toggleProduct(p.id)}>
                            {excluded ? "Include" : "Exclude"}
                          </Button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            <div className="flex items-center justify-between gap-2 border-t border-line pt-3">
              <span className="text-xs text-muted">
                {catalogDiff.dirty
                  ? `${catalogDiff.includeProductIds.length + catalogDiff.excludeProductIds.length} unsaved catalog change(s)`
                  : "All products inherit default inclusion unless excluded."}
              </span>
              <div className="flex items-center gap-2">
                {catalogDiff.dirty && (
                  <Button type="button" variant="secondary" size="sm" onClick={() => setDraftExcluded(new Set(savedExcluded))}>
                    Discard
                  </Button>
                )}
                <Button type="button" variant="default" size="sm" disabled={!canEdit || !catalogDiff.dirty || saving} onClick={() => void saveCatalog()}>
                  {saving ? "Saving…" : "Save catalog"}
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <p className="text-xs text-muted">
              Variants without a fixed price automatically inherit the converted {marketCurrency} price. Resetting a fixed price queues an explicit undoable reset until you save.
            </p>
            {variantRows.length === 0 ? (
              <p className="py-6 text-center text-xs text-muted">No product variants found.</p>
            ) : (
              <div className="max-h-80 min-w-0 max-w-full overflow-x-auto overflow-y-auto rounded-[var(--radius-md)] border border-line">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-line bg-surface-subtle font-medium text-muted">
                      <th className="px-3 py-2">Variant</th>
                      <th className="px-3 py-2">Base ({shopCurrency})</th>
                      <th className="px-3 py-2">Status</th>
                      <th className="px-3 py-2">Fixed price ({marketCurrency})</th>
                      <th className="px-3 py-2 text-right">Reset</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {variantRows.map((row) => {
                      const isResetting = pendingResets.has(row.variantId);
                      const isCustom = Boolean(row.fixed) && !isResetting;
                      return (
                        <tr key={row.variantId}>
                          <td className="px-3 py-2">
                            <div className="font-medium text-fg">{row.productTitle}</div>
                            <div className="text-[11px] text-muted">
                              {row.variantTitle}{row.sku ? ` · ${row.sku}` : ""}
                            </div>
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 tabular-nums text-muted">
                            {formatMoney(row.shopPriceMinor, shopCurrency)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2">
                            {isResetting ? (
                              <PlainBadge label="Reset pending" tone="warning" />
                            ) : isCustom ? (
                              <PlainBadge label="Customized" tone="info" />
                            ) : (
                              <PlainBadge label="Inherited" tone="neutral" />
                            )}
                          </td>
                          <td className="px-3 py-2">
                            <input
                              type="text"
                              inputMode="decimal"
                              disabled={!canEdit || !row.variantGid || isResetting}
                              aria-label={`Fixed price for ${row.productTitle} ${row.variantTitle}`}
                              placeholder="Inherited"
                              value={isResetting ? "" : (priceDrafts[row.variantId] ?? "")}
                              onChange={(e) =>
                                setPriceDrafts((prev) => ({ ...prev, [row.variantId]: e.target.value }))
                              }
                              className={`${inputCls} w-28 tabular-nums`}
                            />
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 text-right">
                            {canEdit && row.fixed ? (
                              isResetting ? (
                                <Button type="button" variant="secondary" size="sm" onClick={() => undoReset(row.variantId)}>
                                  <Undo2 className="size-3" aria-hidden />
                                  Undo
                                </Button>
                              ) : (
                                <Button type="button" variant="secondary" size="sm" onClick={() => markReset(row.variantId)}>
                                  <RotateCcw className="size-3" aria-hidden />
                                  Reset to default
                                </Button>
                              )
                            ) : (
                              <span className="text-muted">—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            <div className="flex items-center justify-between gap-2 border-t border-line pt-3">
              <span className="text-xs text-muted">
                {priceChanges.dirty
                  ? `${priceChanges.toSet.length} override(s) to save, ${priceChanges.toRemove.length} reset(s) pending`
                  : "No unsaved price changes."}
              </span>
              <div className="flex items-center gap-2">
                {priceChanges.dirty && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      const resetInputs: Record<string, string> = {};
                      for (const [vid, row] of fixedPrices) resetInputs[vid] = minorToInput(row.priceMinor, marketCurrency);
                      setPriceDrafts(resetInputs);
                      setPendingResets(new Set());
                    }}
                  >
                    Discard
                  </Button>
                )}
                <Button type="button" variant="default" size="sm" disabled={!canEdit || !priceChanges.dirty || saving} onClick={() => void savePrices()}>
                  {saving ? "Saving…" : "Save price overrides"}
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>
    </ModalDialog>
  );
}
