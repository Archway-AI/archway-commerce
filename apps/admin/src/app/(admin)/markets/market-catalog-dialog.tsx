"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { RotateCcw, Search, Undo2 } from "lucide-react";
import { PlainBadge } from "../../../components/badges.tsx";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../components/governed-notice.tsx";
import { ModalDialog } from "../../../components/modal-dialog.tsx";
import { Button } from "../../../components/ui/button.tsx";
import { formatMoney, minorToInput, supportedCurrencyCode } from "../../../lib/format.ts";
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

function validMinor(value: unknown): value is number | string {
  return (typeof value === "string" ? /^\d+$/.test(value) : typeof value === "number" && value >= 0)
    && Number.isSafeInteger(Number(value));
}

function priceInputs(response: MarketPricesResponse | null, market: MarketRecord, shopCurrency: string) {
  const currency = supportedCurrencyCode(response?.currency);
  if (!response || !Array.isArray(response.prices) || !currency ||
    currency !== supportedCurrencyCode(market.currencySettings.baseCurrency) ||
    !supportedCurrencyCode(shopCurrency) || supportedCurrencyCode(response.shopCurrency) !== supportedCurrencyCode(shopCurrency) ||
    (response.marketId !== market.id && response.marketId !== market.uuid)) {
    throw Error("Prices unavailable");
  }
  const byVariant = new Map<string, MarketFixedPriceRow>();
  const inputs: Record<string, string> = {};
  for (const row of response.prices) {
    if (!row.variantId || byVariant.has(row.variantId) || !validMinor(row.priceMinor)) throw Error("Price unavailable");
    byVariant.set(row.variantId, row);
    inputs[row.variantId] = minorToInput(row.priceMinor, currency);
  }
  return { byVariant, inputs };
}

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
  const [failedRead, setFailedRead] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [refreshNeeded, setRefreshNeeded] = useState(false);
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
        if (!cat || !Array.isArray(cat.excludedProductIds) || !cat.excludedProductIds.every(id => typeof id === "string" && id) ||
          (cat.marketId !== market.id && cat.marketId !== market.uuid) || !Array.isArray(prods?.products)) {
          throw Error("Market catalog unavailable");
        }
        const { byVariant, inputs } = market.primary ? { byVariant: new Map<string, MarketFixedPriceRow>(), inputs: {} } : priceInputs(pr, market, shopCurrency);
        const excl = new Set(cat.excludedProductIds);
        setSavedExcluded(excl);
        setDraftExcluded(new Set(excl));
        setProducts(prods.products);
        setFixedPrices(byVariant);
        setPriceDrafts(inputs);
        setPendingResets(new Set());
      })
      .catch(() => {
        if (!cancelled) setFailedRead(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [market, shopCurrency, attempt]);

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

  const allVariants = useMemo(() => {
    const list: {
      variantId: string;
      variantGid: string | null;
      productTitle: string;
      variantTitle: string;
      sku: string | null;
      shopPriceMinor: string | null;
      fixed: MarketFixedPriceRow | null;
    }[] = [];
    for (const p of products) {
      for (const v of p.variants ?? []) {
        const fixed = fixedPrices.get(v.id) ?? null;
        const variantGid = fixed?.variantGid ?? v.gid ?? (typeof v.legacyId === "number" ? `gid://shopify/ProductVariant/${v.legacyId}` : null);
        list.push({
          variantId: v.id,
          variantGid,
          productTitle: p.title,
          variantTitle: v.title ?? "Default",
          sku: v.sku ?? null,
          shopPriceMinor: validMinor(v.priceMinor) ? String(v.priceMinor) : null,
          fixed,
        });
      }
    }
    for (const fixed of fixedPrices.values()) {
      if (list.some((item) => item.variantId === fixed.variantId)) continue;
      list.push({
        variantId: fixed.variantId,
        variantGid: fixed.variantGid,
        productTitle: fixed.productTitle,
        variantTitle: fixed.variantTitle,
        sku: fixed.sku,
        shopPriceMinor: validMinor(fixed.shopPriceMinor) ? fixed.shopPriceMinor : null,
        fixed,
      });
    }
    return list;
  }, [products, fixedPrices]);

  const variantRows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!needle) return allVariants;
    return allVariants.filter(row =>
      `${row.productTitle} ${row.variantTitle} ${row.sku ?? ""}`.toLowerCase().includes(needle));
  }, [allVariants, search]);

  const priceChanges = useMemo(() => {
    const toSet: { variantId: string; variantGid: string; amount: string }[] = [];
    const toRemove: string[] = [];
    const visible = new Set(variantRows.map(row => row.variantId));
    let hidden = 0;
    for (const row of allVariants) {
      if (!row.variantGid) continue;
      if (pendingResets.has(row.variantId)) {
        if (row.fixed) {
          toRemove.push(row.variantGid);
          if (!visible.has(row.variantId)) hidden++;
        }
        continue;
      }
      const typed = (priceDrafts[row.variantId] ?? "").trim();
      const saved = row.fixed ? minorToInput(row.fixed.priceMinor, marketCurrency) : "";
      if (typed && typed !== saved) {
        if (!visible.has(row.variantId)) hidden++;
        toSet.push({ variantId: row.variantId, variantGid: row.variantGid, amount: typed });
      }
    }
    return { toSet, toRemove, hidden, dirty: toSet.length > 0 || toRemove.length > 0 };
  }, [allVariants, variantRows, priceDrafts, pendingResets, marketCurrency]);

  const blocked = loading || failedRead || saving || refreshNeeded;
  const dirty = catalogDiff.dirty || priceChanges.dirty;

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
    if (!market || !canEdit || !catalogDiff.dirty || blocked) return;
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
    if (!market || !canEdit || !priceChanges.dirty || priceChanges.hidden > 0 || blocked) return;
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

      await readSavedPrices(market);
      router.refresh();
    } finally {
      setSaving(false);
    }
  }

  async function readSavedPrices(current: MarketRecord) {
    try {
      const response = await fetch(`/api/admin/markets/${encodeURIComponent(current.uuid)}/prices`);
      const { byVariant, inputs } = priceInputs(response.ok ? await response.json() : null, current, shopCurrency);
      setFixedPrices(byVariant);
      setPriceDrafts(inputs);
      setPendingResets(new Set());
      setRefreshNeeded(false);
      setFeedback({ kind: "ok", message: "Fixed prices saved." });
    } catch {
      setRefreshNeeded(true);
      setFeedback({ kind: "unknown", message: "The save was accepted. Check the latest prices before making more changes." });
    }
  }

  const excludedCount = products.filter(p => draftExcluded.has(p.id)).length;
  const includedCount = products.length - excludedCount;

  return (
    <ModalDialog
      open={Boolean(market)}
      onClose={() => {
        if (!saving && (!dirty || window.confirm("Close and discard the local catalog and price changes?"))) onClose();
      }}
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
              Products{!loading && !failedRead && <> ({includedCount} included · {excludedCount} excluded on this page)</>}
            </button>
            {!market?.primary && (
              <button
                type="button"
                onClick={() => setTab("prices")}
                className={`rounded px-3 py-1 font-medium ${tab === "prices" ? "bg-primary text-on-primary" : "text-muted hover:text-fg"}`}
              >
                Fixed prices{!loading && !failedRead && !refreshNeeded && <> ({fixedPrices.size} customized)</>}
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
        ) : failedRead ? (
          <div role="alert" className="space-y-2 text-sm">
            <p>Could not verify the market catalog and prices. Editing is unavailable.</p>
            <Button type="button" variant="secondary" onClick={() => {
              setFailedRead(false);
              setLoading(true);
              setAttempt(value => value + 1);
            }}>Try again</Button>
          </div>
        ) : refreshNeeded ? (
          <Button type="button" variant="secondary" disabled={saving} onClick={async () => {
            if (!market || saving) return;
            setSaving(true);
            try { await readSavedPrices(market); } finally { setSaving(false); }
          }}>Check latest prices</Button>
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
                          <Button type="button" variant="secondary" size="sm" disabled={saving} onClick={() => toggleProduct(p.id)}>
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
                  <Button type="button" variant="secondary" size="sm" disabled={saving} onClick={() => setDraftExcluded(new Set(savedExcluded))}>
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
            {priceChanges.hidden > 0 && (
              <div role="status" className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span>Search hides {priceChanges.hidden} unsaved price {priceChanges.hidden === 1 ? "change" : "changes"}. Review before saving.</span>
                <Button type="button" variant="secondary" onClick={() => setSearch("")}>Show all variants</Button>
              </div>
            )}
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
                            {row.shopPriceMinor === null ? "Unavailable" : formatMoney(row.shopPriceMinor, shopCurrency)}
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
                              disabled={!canEdit || saving || !row.variantGid || isResetting}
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
                                <Button type="button" variant="secondary" size="sm" disabled={saving} onClick={() => undoReset(row.variantId)}>
                                  <Undo2 className="size-3" aria-hidden />
                                  Undo
                                </Button>
                              ) : (
                                <Button type="button" variant="secondary" size="sm" disabled={saving} onClick={() => markReset(row.variantId)}>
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
                    disabled={saving || priceChanges.hidden > 0}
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
                <Button type="button" variant="default" size="sm" disabled={!canEdit || !priceChanges.dirty || saving || priceChanges.hidden > 0} onClick={() => void savePrices()}>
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
