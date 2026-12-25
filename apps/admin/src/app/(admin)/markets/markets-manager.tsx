"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { Globe, Layers, Pencil, Plus, RotateCcw, Search, Trash2, Truck, Undo2 } from "lucide-react";
import { PlainBadge } from "../../../components/badges.tsx";
import { ModalDialog } from "../../../components/modal-dialog.tsx";
import { MarketCatalogDialog } from "./market-catalog-dialog.tsx";
import { Button } from "../../../components/ui/button.tsx";
import {
  buildMarketPayload,
  COMMON_COUNTRIES,
  COMMON_CURRENCIES,
  countryLabel,
  formatExchangeRate,
  LOCALE_OPTIONS,
  marketCheckoutImpact,
  marketDeliveryImpact,
  ROUNDING_OPTIONS,
  type ExchangeRateRecord,
  type MarketRecord,
  type MarketZoneLike,
} from "../../../lib/markets.ts";
import { NativeSelect } from "../../../components/ui/native-select.tsx";

type DialogState =
  | { kind: "closed" }
  | { kind: "create" }
  | { kind: "edit"; market: MarketRecord }
  | { kind: "delete"; market: MarketRecord };

const inputCls =
  "w-full rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2.5 py-1.5 text-sm text-fg placeholder:text-muted focus:border-fg focus:outline-none";

export function MarketsManager({
  initialMarkets,
  zones,
  exchangeRates,
  shopCurrency,
  canEdit,
}: {
  initialMarkets: MarketRecord[];
  zones: MarketZoneLike[];
  exchangeRates: ExchangeRateRecord[];
  shopCurrency: string;
  canEdit: boolean;
}) {
  const router = useRouter();
  const [markets, setMarkets] = useState<MarketRecord[]>(initialMarkets);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | "ACTIVE" | "DRAFT">("all");
  const [currencyFilter, setCurrencyFilter] = useState<string>("all");
  const [dialog, setDialog] = useState<DialogState>({ kind: "closed" });
  const [catalogMarket, setCatalogMarket] = useState<MarketRecord | null>(null);
  const [resetSnapshot, setResetSnapshot] = useState<{
    currency: string;
    manualRate: string;
    taxInclusive: boolean;
    adjustmentType: "PERCENTAGE_INCREASE" | "PERCENTAGE_DECREASE";
    adjustmentPercent: string;
    rounding: string;
  } | null>(null);
  const [banner, setBanner] = useState<{ tone: "ok" | "err" | "info"; text: string } | null>(null);

  // Form fields for create/edit
  const [name, setName] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [countries, setCountries] = useState<string[]>([]);
  const [customCountry, setCustomCountry] = useState("");
  const [currency, setCurrency] = useState(shopCurrency);
  const [manualRate, setManualRate] = useState("");
  const [taxInclusive, setTaxInclusive] = useState(false);
  const [adjustmentType, setAdjustmentType] = useState<"PERCENTAGE_INCREASE" | "PERCENTAGE_DECREASE">("PERCENTAGE_INCREASE");
  const [adjustmentPercent, setAdjustmentPercent] = useState("0");
  const [rounding, setRounding] = useState("none");
  const [defaultLocale, setDefaultLocale] = useState("EN");
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const ratesByCurrency = useMemo(() => {
    const map = new Map<string, ExchangeRateRecord>();
    for (const r of exchangeRates) {
      if (r.baseCurrency.toUpperCase() === shopCurrency.toUpperCase() && !map.has(r.quoteCurrency.toUpperCase())) {
        map.set(r.quoteCurrency.toUpperCase(), r);
      }
    }
    return map;
  }, [exchangeRates, shopCurrency]);

  const currenciesPresent = useMemo(() => {
    const set = new Set(markets.map((m) => m.currencySettings.baseCurrency.toUpperCase()));
    return [...set].sort();
  }, [markets]);

  const claimedByOther = useMemo(() => {
    const editingId = dialog.kind === "edit" ? dialog.market.uuid : null;
    const map = new Map<string, string>();
    for (const m of markets) {
      if (m.uuid === editingId) continue;
      for (const r of m.regions) map.set(r.countryCode.toUpperCase(), m.name);
    }
    return map;
  }, [markets, dialog]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return markets.filter((m) => {
      if (statusFilter !== "all" && m.status !== statusFilter) return false;
      if (currencyFilter !== "all" && m.currencySettings.baseCurrency.toUpperCase() !== currencyFilter) return false;
      if (!q) return true;
      const countryText = m.regions.map((r) => `${r.countryCode} ${countryLabel(r.countryCode)}`).join(" ");
      return `${m.name} ${m.handle} ${m.currencySettings.baseCurrency} ${countryText}`.toLowerCase().includes(q);
    });
  }, [markets, query, statusFilter, currencyFilter]);

  const metrics = useMemo(() => {
    const active = markets.filter((m) => m.enabled).length;
    const allCountries = [...new Set(markets.flatMap((m) => m.regions.map((r) => r.countryCode.toUpperCase())))];
    const delivery = marketDeliveryImpact(allCountries, zones);
    return {
      total: markets.length,
      active,
      countries: allCountries.length,
      currencies: currenciesPresent.length,
      covered: delivery.coveredCountries.length,
    };
  }, [markets, zones, currenciesPresent]);

  function openCreate() {
    setName("");
    setEnabled(true);
    setCountries([]);
    setCustomCountry("");
    setCurrency(shopCurrency);
    setManualRate("");
    setTaxInclusive(false);
    setAdjustmentType("PERCENTAGE_INCREASE");
    setAdjustmentPercent("0");
    setRounding("none");
    setDefaultLocale("EN");
    setResetSnapshot(null);
    setFormError(null);
    setDialog({ kind: "create" });
  }

  function openEdit(m: MarketRecord) {
    setName(m.name);
    setEnabled(m.enabled);
    setCountries(m.regions.map((r) => r.countryCode.toUpperCase()));
    setCustomCountry("");
    setCurrency(m.currencySettings.baseCurrency.toUpperCase());
    const storedRate = ratesByCurrency.get(m.currencySettings.baseCurrency.toUpperCase())?.rate;
    setManualRate(storedRate ? formatExchangeRate(storedRate) : "");
    setTaxInclusive(m.priceInclusions.taxPricingStrategy === "INCLUDES_TAXES_IN_PRICE");
    setAdjustmentType(m.priceAdjustment.type);
    setAdjustmentPercent(String(m.priceAdjustment.value));
    setRounding(m.rounding.toLowerCase());
    setDefaultLocale(m.webPresence.defaultLocale.toUpperCase());
    setResetSnapshot(null);
    setFormError(null);
    setDialog({ kind: "edit", market: m });
  }

  const hasCustomPricingOverrides =
    currency.toUpperCase() !== shopCurrency.toUpperCase() ||
    taxInclusive ||
    Number(adjustmentPercent || "0") !== 0 ||
    rounding !== "none";

  function stageResetToStoreDefaults() {
    setResetSnapshot({
      currency,
      manualRate,
      taxInclusive,
      adjustmentType,
      adjustmentPercent,
      rounding,
    });
    setCurrency(shopCurrency);
    setManualRate("");
    setTaxInclusive(false);
    setAdjustmentType("PERCENTAGE_INCREASE");
    setAdjustmentPercent("0");
    setRounding("none");
  }

  function undoResetToStoreDefaults() {
    if (!resetSnapshot) return;
    setCurrency(resetSnapshot.currency);
    setManualRate(resetSnapshot.manualRate);
    setTaxInclusive(resetSnapshot.taxInclusive);
    setAdjustmentType(resetSnapshot.adjustmentType);
    setAdjustmentPercent(resetSnapshot.adjustmentPercent);
    setRounding(resetSnapshot.rounding);
    setResetSnapshot(null);
  }

  function toggleCountry(code: string) {
    const up = code.toUpperCase();
    setCountries((prev) => (prev.includes(up) ? prev.filter((c) => c !== up) : [...prev, up].sort()));
  }

  function addCustomCountry() {
    const up = customCountry.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(up)) {
      setFormError("Enter a 2-letter ISO country code such as BR or KR.");
      return;
    }
    if (claimedByOther.has(up)) {
      setFormError(`${up} is already assigned to ${claimedByOther.get(up)}.`);
      return;
    }
    setFormError(null);
    setCountries((prev) => (prev.includes(up) ? prev : [...prev, up].sort()));
    setCustomCountry("");
  }

  async function submitForm(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;
    const isEdit = dialog.kind === "edit";
    const built = buildMarketPayload({
      mode: isEdit ? "edit" : "create",
      ...(isEdit ? { expectedVersion: dialog.market.version } : {}),
      name,
      enabled,
      countries,
      currency,
      shopCurrency,
      hasStoredRate: ratesByCurrency.has(currency.toUpperCase()),
      manualRate,
      taxInclusive,
      adjustmentType,
      adjustmentPercent,
      rounding,
      defaultLocale,
    });
    if (!built.ok) {
      setFormError(built.error);
      return;
    }

    setSaving(true);
    setFormError(null);
    try {
      const path = isEdit ? `/api/admin/markets/${encodeURIComponent(dialog.market.uuid)}` : "/api/admin/markets";
      const res = await fetch(path, {
        method: isEdit ? "PATCH" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(built.body),
      });
      const json = (await res.json().catch(() => null)) as {
        market?: MarketRecord;
        error?: string;
        userErrors?: { message: string }[];
        requestId?: string;
      } | null;

      if (res.status === 202) {
        setDialog({ kind: "closed" });
        setBanner({ tone: "info", text: `Market change sent for approval.${json?.requestId ? ` Request ${json.requestId}.` : ""}` });
        router.refresh();
        return;
      }
      if (!res.ok) {
        const msg = json?.userErrors?.[0]?.message ?? json?.error ?? "Could not save market.";
        setFormError(msg);
        return;
      }
      if (json?.market) {
        setMarkets((prev) =>
          isEdit
            ? prev.map((item) => (item.uuid === json.market!.uuid ? json.market! : item))
            : [...prev, json.market!],
        );
      }
      setDialog({ kind: "closed" });
      setBanner({
        tone: "ok",
        text: isEdit ? `Saved changes to ${name.trim()}.` : `Created market ${name.trim()}.`,
      });
      router.refresh();
    } catch {
      setFormError("Could not reach the Commerce engine. Try again.");
    } finally {
      setSaving(false);
    }
  }

  async function confirmDelete() {
    if (dialog.kind !== "delete" || saving) return;
    const target = dialog.market;
    setSaving(true);
    setFormError(null);
    try {
      const res = await fetch(
        `/api/admin/markets/${encodeURIComponent(target.uuid)}?expectedVersion=${target.version}`,
        { method: "DELETE" },
      );
      const json = (await res.json().catch(() => null)) as { error?: string; userErrors?: { message: string }[] } | null;
      if (res.status === 202) {
        setDialog({ kind: "closed" });
        setBanner({ tone: "info", text: `Delete request for ${target.name} sent for approval.` });
        router.refresh();
        return;
      }
      if (!res.ok) {
        setFormError(json?.userErrors?.[0]?.message ?? json?.error ?? "Could not delete market.");
        return;
      }
      setMarkets((prev) => prev.filter((item) => item.uuid !== target.uuid));
      setDialog({ kind: "closed" });
      setBanner({ tone: "ok", text: `Deleted market ${target.name}.` });
      router.refresh();
    } catch {
      setFormError("Could not reach the Commerce engine. Try again.");
    } finally {
      setSaving(false);
    }
  }

  const draftDeliveryImpact = useMemo(() => marketDeliveryImpact(countries, zones), [countries, zones]);
  const storedRateForDraft = ratesByCurrency.get(currency.toUpperCase()) ?? null;
  const effectiveRateText = currency.toUpperCase() === shopCurrency.toUpperCase()
    ? `${currency} (store base currency)`
    : manualRate.trim()
      ? `${currency} at manual rate 1 ${shopCurrency} = ${formatExchangeRate(manualRate.trim())} ${currency}`
      : storedRateForDraft
        ? `${currency} at stored rate 1 ${shopCurrency} = ${formatExchangeRate(storedRateForDraft.rate)} ${currency}`
        : `${currency} (enter an exchange rate to enable checkout conversion)`;

  return (
    <div className="space-y-4">
      {banner && (
        <div
          role={banner.tone === "err" ? "alert" : "status"}
          aria-live="polite"
          data-testid="markets-banner"
          className={
            banner.tone === "err" ? "banner banner-err" : banner.tone === "ok" ? "banner banner-ok" : "banner banner-info"
          }
        >
          {banner.text}
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-4" data-testid="markets-summary">
        <div className="rounded-[var(--radius-lg)] border border-line bg-surface p-3">
          <div className="text-xs text-muted">Active markets</div>
          <div className="mt-1 text-lg font-semibold tabular-nums text-fg">
            {metrics.active} <span className="text-xs font-normal text-muted">of {metrics.total}</span>
          </div>
        </div>
        <div className="rounded-[var(--radius-lg)] border border-line bg-surface p-3">
          <div className="text-xs text-muted">Countries assigned</div>
          <div className="mt-1 text-lg font-semibold tabular-nums text-fg">{metrics.countries}</div>
        </div>
        <div className="rounded-[var(--radius-lg)] border border-line bg-surface p-3">
          <div className="text-xs text-muted">Checkout currencies</div>
          <div className="mt-1 text-lg font-semibold tabular-nums text-fg">{metrics.currencies}</div>
        </div>
        <div className="rounded-[var(--radius-lg)] border border-line bg-surface p-3">
          <div className="text-xs text-muted">Shipping zone coverage</div>
          <div className="mt-1 text-lg font-semibold tabular-nums text-fg">
            {metrics.covered} <span className="text-xs font-normal text-muted">of {metrics.countries} countries</span>
          </div>
        </div>
      </div>

      <section className="min-w-0 max-w-full rounded-[var(--radius-lg)] border border-line bg-surface">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line p-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted" aria-hidden />
              <input
                type="search"
                aria-label="Search markets"
                placeholder="Search markets, countries, or currencies"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="h-8 w-72 sm:w-80 rounded-[var(--radius-sm)] border border-line-strong bg-surface pl-8 pr-2.5 text-xs text-fg placeholder:text-muted focus:border-fg focus:outline-none"
              />
            </div>

            <NativeSelect
              aria-label="Filter by status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as "all" | "ACTIVE" | "DRAFT")}
              className="h-8 rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2 text-xs text-fg focus:border-fg focus:outline-none"
            >
              <option value="all">All statuses</option>
              <option value="ACTIVE">Active</option>
              <option value="DRAFT">Draft</option>
            </NativeSelect>

            <NativeSelect
              aria-label="Filter by currency"
              value={currencyFilter}
              onChange={(e) => setCurrencyFilter(e.target.value)}
              className="h-8 rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2 text-xs text-fg focus:border-fg focus:outline-none"
            >
              <option value="all">All currencies</option>
              {currenciesPresent.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </NativeSelect>
          </div>

          {canEdit && (
            <Button type="button" variant="default" size="sm" onClick={openCreate} data-testid="create-market-btn">
              <Plus className="size-3.5" aria-hidden />
              Create market
            </Button>
          )}
        </div>

        {filtered.length === 0 ? (
          <div className="p-8 text-center">
            <Globe className="mx-auto size-8 text-muted" aria-hidden />
            <p className="mt-2 text-sm font-medium text-fg">
              {markets.length === 0 ? "No markets configured yet" : "No markets match your filters"}
            </p>
            <p className="mt-1 text-xs text-muted">
              {markets.length === 0
                ? "Create a market to assign countries, presentment currency, tax inclusion, and pricing rules."
                : "Clear your search or filters to view all markets."}
            </p>
            {markets.length > 0 && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="mt-3"
                onClick={() => {
                  setQuery("");
                  setStatusFilter("all");
                  setCurrencyFilter("all");
                }}
              >
                Clear filters
              </Button>
            )}
          </div>
        ) : (
          <div className="min-w-0 max-w-full overflow-x-auto">
            <table className="w-full min-w-4xl border-collapse text-left text-sm" data-testid="markets-table">
              <thead>
                <tr className="border-b border-line bg-surface-subtle text-xs font-medium text-muted">
                  <th className="min-w-[170px] px-3 py-2">Market</th>
                  <th className="w-[92px] whitespace-nowrap px-3 py-2">Status</th>
                  <th className="min-w-[200px] max-w-[280px] px-3 py-2">Countries / regions</th>
                  <th className="min-w-[230px] px-3 py-2">Checkout pricing &amp; currency</th>
                  <th className="min-w-[210px] max-w-[280px] px-3 py-2">Delivery impact</th>
                  {canEdit && <th className="w-[1%] whitespace-nowrap px-3 py-2 text-right">Actions</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {filtered.map((m) => {
                  const codes = m.regions.map((r) => r.countryCode.toUpperCase());
                  const rate = ratesByCurrency.get(m.currencySettings.baseCurrency.toUpperCase()) ?? null;
                  const checkout = marketCheckoutImpact(m, shopCurrency, rate);
                  const delivery = marketDeliveryImpact(codes, zones);
                  return (
                    <tr key={m.uuid} className="align-top hover:bg-hover/40">
                      <td className="min-w-[170px] px-3 py-3">
                        <div className="flex items-center gap-1.5 font-medium text-fg">
                          <span>{m.name}</span>
                          {m.primary && <PlainBadge label="Primary" tone="info" />}
                        </div>
                        <div className="mt-0.5 text-xs text-muted">
                          Handle: {m.handle} · Default language: {m.webPresence.defaultLocale}
                        </div>
                      </td>
                      <td className="w-[92px] px-3 py-3 whitespace-nowrap">
                        <PlainBadge label={m.enabled ? "Active" : "Draft"} tone={m.enabled ? "success" : "neutral"} />
                      </td>
                      <td className="min-w-[200px] max-w-[280px] px-3 py-3">
                        {codes.length === 0 ? (
                          <span className="text-xs text-muted">No countries assigned</span>
                        ) : (
                          <div className="flex flex-wrap gap-1">
                            {codes.slice(0, 6).map((code) => (
                              <span
                                key={code}
                                className="inline-flex items-center rounded-[var(--radius-sm)] border border-line bg-surface-subtle px-1.5 py-0.5 text-xs text-fg"
                                title={countryLabel(code)}
                              >
                                {countryLabel(code)} ({code})
                              </span>
                            ))}
                            {codes.length > 6 && (
                              <span className="inline-flex items-center px-1 py-0.5 text-xs text-muted" title={codes.slice(6).map((c) => `${countryLabel(c)} (${c})`).join(", ")}>
                                +{codes.length - 6} more
                              </span>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="min-w-[230px] px-3 py-3">
                        <div className="whitespace-nowrap text-xs font-medium tabular-nums text-fg">{checkout.currencySummary}</div>
                        <div className="mt-0.5 text-xs text-muted">{checkout.taxSummary}</div>
                        <div className="mt-0.5 text-xs text-muted">{checkout.pricingSummary}</div>
                      </td>
                      <td className="min-w-[210px] max-w-[280px] px-3 py-3">
                        <div className="flex items-center gap-1.5">
                          <PlainBadge
                            label={delivery.uncoveredCountries.length === 0 && codes.length > 0 ? "Deliverable" : codes.length === 0 ? "No regions" : "Action needed"}
                            tone={delivery.tone}
                          />
                        </div>
                        <p
                          className="mt-1 text-xs leading-relaxed text-muted"
                          title={delivery.uncoveredCountries.length > 5 ? `Missing shipping zone for: ${delivery.uncoveredCountries.join(", ")}` : undefined}
                        >
                          {delivery.summary}
                        </p>
                        {delivery.uncoveredCountries.length > 0 && (
                          <Link
                            href="/settings/shipping"
                            className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-fg underline underline-offset-2"
                          >
                            <Truck className="size-3" aria-hidden />
                            Configure shipping zones
                          </Link>
                        )}
                      </td>
                      {canEdit && (
                        <td className="px-3 py-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              onClick={() => setCatalogMarket(m)}
                              aria-label={`Manage catalog and fixed prices for ${m.name}`}
                            >
                              <Layers className="size-3.5" aria-hidden />
                              {m.primary ? "Catalog" : "Catalog & prices"}
                            </Button>
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              onClick={() => openEdit(m)}
                              aria-label={`Edit ${m.name}`}
                            >
                              <Pencil className="size-3.5" aria-hidden />
                              Edit
                            </Button>
                            {!m.primary && (
                              <Button
                                type="button"
                                variant="destructive-outline"
                                size="sm"
                                onClick={() => {
                                  setFormError(null);
                                  setDialog({ kind: "delete", market: m });
                                }}
                                aria-label={`Delete ${m.name}`}
                              >
                                <Trash2 className="size-3.5" aria-hidden />
                              </Button>
                            )}
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <ModalDialog
        open={dialog.kind === "create" || dialog.kind === "edit"}
        onClose={() => setDialog({ kind: "closed" })}
        title={dialog.kind === "edit" ? `Edit market: ${dialog.market.name}` : "Create market"}
        size="wide"
      >
        <form onSubmit={submitForm} className="space-y-4">
          {formError && (
            <div role="alert" className="banner banner-err" data-testid="market-form-error">
              {formError}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-md)] border border-line bg-surface-subtle px-3 py-2 text-xs">
            <div className="flex items-center gap-2">
              <PlainBadge
                label={hasCustomPricingOverrides ? "Customized overrides" : "Inherited store defaults"}
                tone={hasCustomPricingOverrides ? "info" : "neutral"}
              />
              <span className="text-muted">
                {resetSnapshot
                  ? "Reset to store defaults is staged in this form. Save market to apply or undo."
                  : hasCustomPricingOverrides
                    ? "Currency, tax inclusion, rounding, or price adjustment differs from store defaults."
                    : `Using store base currency (${shopCurrency}) and standard pricing.`}
              </span>
            </div>
            {!(dialog.kind === "edit" && dialog.market.primary) && (
              resetSnapshot ? (
                <Button type="button" variant="secondary" size="sm" onClick={undoResetToStoreDefaults} data-testid="undo-market-reset-btn">
                  <Undo2 className="size-3.5" aria-hidden />
                  Undo reset
                </Button>
              ) : hasCustomPricingOverrides ? (
                <Button type="button" variant="secondary" size="sm" onClick={stageResetToStoreDefaults} data-testid="reset-market-defaults-btn">
                  <RotateCcw className="size-3.5" aria-hidden />
                  Reset to store defaults
                </Button>
              ) : null
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="market-name" className="block text-xs font-medium text-fg">
                Market name
              </label>
              <input
                id="market-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. European Union"
                className={`mt-1 ${inputCls}`}
              />
            </div>

            <div>
              <label htmlFor="market-status" className="block text-xs font-medium text-fg">
                Status
              </label>
              <NativeSelect
                id="market-status"
                value={enabled ? "ACTIVE" : "DRAFT"}
                onChange={(e) => setEnabled(e.target.value === "ACTIVE")}
                className={`mt-1 ${inputCls}`}
              >
                <option value="ACTIVE">Active (available in checkout)</option>
                <option value="DRAFT">Draft (hidden from shoppers)</option>
              </NativeSelect>
            </div>
          </div>

          <fieldset className="rounded-[var(--radius-md)] border border-line p-3">
            <legend className="px-1 text-xs font-semibold text-fg">Countries and regions</legend>
            <p className="mb-2 text-xs text-muted">
              Each country belongs to one market. Shoppers checking out from these countries receive this market&apos;s currency and pricing.
            </p>
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
              {COMMON_COUNTRIES.map((c) => {
                const ownerMarket = claimedByOther.get(c.code);
                const checked = countries.includes(c.code);
                return (
                  <label
                    key={c.code}
                    className={`flex items-center gap-2 rounded-[var(--radius-sm)] border px-2 py-1 text-xs ${
                      ownerMarket
                        ? "cursor-not-allowed border-line bg-surface-subtle text-muted opacity-60"
                        : checked
                          ? "border-fg bg-surface-strong text-fg"
                          : "border-line bg-surface text-fg hover:bg-hover"
                    }`}
                    title={ownerMarket ? `Already assigned to ${ownerMarket}` : c.name}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={Boolean(ownerMarket)}
                      onChange={() => toggleCountry(c.code)}
                    />
                    <span className="truncate">{c.name} ({c.code})</span>
                  </label>
                );
              })}
            </div>
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <input
                type="text"
                maxLength={2}
                aria-label="Add ISO country code"
                placeholder="ISO code (e.g. BR)"
                value={customCountry}
                onChange={(e) => setCustomCountry(e.target.value.toUpperCase())}
                className="h-8 w-36 rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2 text-xs text-fg"
              />
              <Button type="button" variant="secondary" size="sm" onClick={addCustomCountry}>
                Add country code
              </Button>
              {countries.length > 0 && (
                <span className="text-xs text-muted">
                  Selected ({countries.length}): {countries.join(", ")}
                </span>
              )}
            </div>
          </fieldset>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="market-currency" className="block text-xs font-medium text-fg">
                Checkout currency
              </label>
              <NativeSelect
                id="market-currency"
                value={currency}
                disabled={dialog.kind === "edit" && dialog.market.primary}
                onChange={(e) => {
                  const next = e.target.value;
                  setCurrency(next);
                  const stored = ratesByCurrency.get(next)?.rate;
                  setManualRate(stored ? formatExchangeRate(stored) : "");
                }}
                className={`mt-1 ${inputCls}`}
              >
                {COMMON_CURRENCIES.map((c) => (
                  <option key={c.code} value={c.code}>{c.label}</option>
                ))}
              </NativeSelect>
              {dialog.kind === "edit" && dialog.market.primary && (
                <p className="mt-1 text-xs text-muted">Primary market always uses the store currency ({shopCurrency}).</p>
              )}
            </div>

            {currency.toUpperCase() !== shopCurrency.toUpperCase() && (
              <div>
                <label htmlFor="market-rate" className="block text-xs font-medium text-fg">
                  Exchange rate (1 {shopCurrency} = ? {currency})
                </label>
                <input
                  id="market-rate"
                  type="text"
                  inputMode="decimal"
                  value={manualRate}
                  onChange={(e) => setManualRate(e.target.value)}
                  placeholder={storedRateForDraft ? formatExchangeRate(storedRateForDraft.rate) : "e.g. 0.92"}
                  className={`mt-1 tabular-nums ${inputCls}`}
                />
                <p className="mt-1 text-xs text-muted tabular-nums">
                  {storedRateForDraft
                    ? `Current stored rate: ${formatExchangeRate(storedRateForDraft.rate)} (${storedRateForDraft.source}). Enter a new number to override.`
                    : `No stored ${shopCurrency} → ${currency} rate yet; provide a manual rate to save.`}
                </p>
              </div>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <label htmlFor="market-tax" className="block text-xs font-medium text-fg">
                Tax pricing strategy
              </label>
              <NativeSelect
                id="market-tax"
                value={taxInclusive ? "INCLUDES_TAXES_IN_PRICE" : "ADD_TAXES_AT_CHECKOUT"}
                onChange={(e) => setTaxInclusive(e.target.value === "INCLUDES_TAXES_IN_PRICE")}
                className={`mt-1 ${inputCls}`}
              >
                <option value="ADD_TAXES_AT_CHECKOUT">Add taxes at checkout</option>
                <option value="INCLUDES_TAXES_IN_PRICE">Include taxes in prices</option>
              </NativeSelect>
            </div>

            <div>
              <label htmlFor="market-rounding" className="block text-xs font-medium text-fg">
                Price rounding
              </label>
              <NativeSelect
                id="market-rounding"
                value={rounding}
                onChange={(e) => setRounding(e.target.value)}
                className={`mt-1 ${inputCls}`}
              >
                {ROUNDING_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </NativeSelect>
            </div>

            <div>
              <label htmlFor="market-locale" className="block text-xs font-medium text-fg">
                Default language
              </label>
              <NativeSelect
                id="market-locale"
                value={defaultLocale}
                onChange={(e) => setDefaultLocale(e.target.value)}
                className={`mt-1 ${inputCls}`}
              >
                {LOCALE_OPTIONS.map((l) => (
                  <option key={l.code} value={l.code}>{l.label}</option>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="market-adj-type" className="block text-xs font-medium text-fg">
                Price adjustment direction
              </label>
              <NativeSelect
                id="market-adj-type"
                value={adjustmentType}
                onChange={(e) => setAdjustmentType(e.target.value as "PERCENTAGE_INCREASE" | "PERCENTAGE_DECREASE")}
                className={`mt-1 ${inputCls}`}
              >
                <option value="PERCENTAGE_INCREASE">Percentage increase (+)</option>
                <option value="PERCENTAGE_DECREASE">Percentage decrease (−)</option>
              </NativeSelect>
            </div>
            <div>
              <label htmlFor="market-adj-pct" className="block text-xs font-medium text-fg">
                Price adjustment (%)
              </label>
              <input
                id="market-adj-pct"
                type="number"
                min={0}
                max={adjustmentType === "PERCENTAGE_DECREASE" ? 90 : 1000}
                step="0.5"
                value={adjustmentPercent}
                onChange={(e) => setAdjustmentPercent(e.target.value)}
                className={`mt-1 ${inputCls}`}
              />
            </div>
          </div>

          <div className="rounded-[var(--radius-md)] border border-line bg-surface-subtle p-3 text-xs" data-testid="market-impact-preview">
            <div className="font-semibold text-fg">Checkout &amp; delivery impact preview</div>
            <ul className="mt-1.5 space-y-1 text-muted">
              <li>
                <strong className="text-fg">Checkout:</strong> Prices display in {effectiveRateText};{" "}
                {taxInclusive ? "taxes are included in item prices" : "taxes are calculated and added at checkout"}.
              </li>
              <li>
                <strong className="text-fg">Delivery:</strong> {draftDeliveryImpact.summary}.
              </li>
            </ul>
          </div>

          <div className="flex items-center justify-end gap-2 border-t border-line pt-3">
            <Button type="button" variant="secondary" onClick={() => setDialog({ kind: "closed" })}>
              Cancel
            </Button>
            <Button type="submit" variant="default" disabled={saving} data-testid="save-market-btn">
              {saving ? "Saving…" : dialog.kind === "edit" ? "Save market" : "Create market"}
            </Button>
          </div>
        </form>
      </ModalDialog>

      <MarketCatalogDialog
        key={catalogMarket?.uuid ?? "closed"}
        market={catalogMarket}
        shopCurrency={shopCurrency}
        canEdit={canEdit}
        onClose={() => setCatalogMarket(null)}
      />

      <ModalDialog
        open={dialog.kind === "delete"}
        onClose={() => setDialog({ kind: "closed" })}
        title={dialog.kind === "delete" ? `Delete ${dialog.market.name}?` : "Delete market"}
      >
        <div className="space-y-4">
          {formError && (
            <div role="alert" className="banner banner-err">
              {formError}
            </div>
          )}
          <p className="text-sm text-muted">
            Deleting this market removes its country assignments and custom pricing rules. Shoppers from its countries will
            fall back to the store&apos;s primary market currency ({shopCurrency}).
          </p>
          <div className="flex items-center justify-end gap-2 border-t border-line pt-3">
            <Button type="button" variant="secondary" onClick={() => setDialog({ kind: "closed" })}>
              Cancel
            </Button>
            <Button type="button" variant="destructive" disabled={saving} onClick={confirmDelete} data-testid="confirm-delete-market-btn">
              {saving ? "Deleting…" : "Delete market"}
            </Button>
          </div>
        </div>
      </ModalDialog>
    </div>
  );
}
