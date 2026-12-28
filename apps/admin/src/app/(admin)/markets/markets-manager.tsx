"use client";

import { Checkbox as SharedCheckbox, Disclosure } from "@archwayai/ui/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { Globe, Search } from "lucide-react";
import { PlainBadge } from "../../../components/badges.tsx";
import { Dialog, DialogHeader, DialogContent, DialogFooter, DialogTitle } from "../../../components/ui/dialog.tsx";
import { ModalDialog } from "../../../components/modal-dialog.tsx";
import { TitleSlot } from "@/components/frame-page.tsx";
import { LeaveGuard, SaveBar, requestLeave } from "@/components/save-bar.tsx";
import { callAdminApi } from "@/components/governed-notice.tsx";
import { Button } from "../../../components/ui/button.tsx";
import {
  buildMarketPayload, marketChanges,
  marketCountries,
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
import { MetricStrip, SelectField } from "@archwayai/ui/ui";

type DialogState =
  | { kind: "closed" }
  | { kind: "create" }
  | { kind: "edit"; market: MarketRecord }
  | { kind: "delete"; market: MarketRecord };

const inputCls =
  "w-full rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2.5 py-1.5 text-sm text-fg placeholder:text-muted focus:border-fg focus:outline-none";

export function MarketsManager({
  selected, count, coverageKnown = true,
  initialMarkets,
  zones,
  exchangeRates,
  shopCurrency,
  canEdit,
}: {
  selected?: MarketRecord | undefined; count?: number | null; coverageKnown?: boolean;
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
  const [dialog, setDialog] = useState<DialogState>(selected ? { kind: "edit", market: selected } : { kind: "closed" });
  const [dirty, setDirty] = useState(false);
  const [reviewingDefaults, setReviewingDefaults] = useState(false);
  const [resetSnapshot, setResetSnapshot] = useState<{
    name: string;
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
  const [countrySearch, setCountrySearch] = useState("");
  const choices = marketCountries(countrySearch, countries);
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
    const activeMarkets = markets.filter(m => m.enabled);
    const covered = activeMarkets.filter(m => m.regions.length > 0 &&
      marketDeliveryImpact(m.regions.map(r => r.countryCode), zones).uncoveredCountries.length === 0).length;
    return {
      active: activeMarkets.length,
      countries: new Set(activeMarkets.flatMap(m => m.regions.map(r => r.countryCode.toUpperCase()))).size,
      currencies: new Set(activeMarkets.map(m => m.currencySettings.baseCurrency.toUpperCase())).size,
      covered,
    };
  }, [markets, zones]);

  const [loaded, setLoaded] = useState<string | null>(null);
  if (selected && loaded !== selected.uuid) {
    setLoaded(selected.uuid);
    openEdit(selected);
  }

  function openCreate() {
    setDirty(false);
    setName("");
    setEnabled(true);
    setCountries([]);
    setCustomCountry("");
    setCountrySearch("");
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
    setDirty(false);
    setName(m.name);
    setEnabled(m.enabled);
    setCountries(m.regions.map((r) => r.countryCode.toUpperCase()));
    setCustomCountry("");
    setCountrySearch("");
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

  function changeCurrency(next: string) {
    setDirty(true);
    setCurrency(next);
    const stored = ratesByCurrency.get(next)?.rate;
    setManualRate(stored ? formatExchangeRate(stored) : "");
  }

  function stageResetToStoreDefaults() {
    setReviewingDefaults(Boolean(selected));
    setDirty(true);
    setResetSnapshot({
      name,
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
    setReviewingDefaults(false);
    if (!resetSnapshot) return;
    setDirty(true);
    if (reviewingDefaults) setName(resetSnapshot.name);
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
    setDirty(true);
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
    setDirty(true);
    setCountries((prev) => (prev.includes(up) ? prev : [...prev, up].sort()));
    setCustomCountry("");
    setCountrySearch("");
  }

  async function submitForm(e: React.FormEvent) {
    e.preventDefault();
    if (saving || (selected && !dirty)) return;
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

    const body = isEdit ? marketChanges(built.body, dialog.market, ratesByCurrency.get(currency)?.rate) : built.body;
    if (isEdit && Object.keys(body).length === 1) {
      setFormError("No changes to save.");
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      const path = isEdit ? `/markets/${encodeURIComponent(dialog.market.uuid)}` : "/markets";
      const res = await callAdminApi<{ market?: MarketRecord; error?: string; userErrors?: { message: string }[]; requestId?: string }>(
        path, { method: isEdit ? "PATCH" : "POST", body });
      const json = res.data;
      if (res.status === 202) {
        setDirty(false);
        setDialog({ kind: "closed" });
        setBanner({ tone: "info", text: `Market change sent for approval.${json?.requestId ? ` Request ${json.requestId}.` : ""}` });
        router.refresh();
        return;
      }
      if (!res.ok || !json || json.userErrors?.length) {
        const msg = json?.userErrors?.[0]?.message ?? json?.error ?? "Could not save market.";
        setFormError(msg);
        return;
      }
      setDirty(false);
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
    if (dialog.kind !== "delete" || dialog.market.primary || saving) return;
    const target = dialog.market;
    setSaving(true);
    setFormError(null);
    try {
      const res = await callAdminApi<{ error?: string; userErrors?: { message: string }[] }>(
        `/markets/${encodeURIComponent(target.uuid)}?expectedVersion=${target.version}`, { method: "DELETE" });
      const json = res.data;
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

  function closeCreate() {
    if (saving) return;
    requestLeave(() => {
      setDirty(false);
      setDialog({ kind: "closed" });
    });
  }

  const adjustmentFields = (
    <div className="grid gap-3">
      <div>
        <label htmlFor="market-adj-type" className="block text-[13px] font-medium text-fg">
          Price change from default
        </label>
        <SelectField className="mt-1" id="market-adj-type"
          value={adjustmentType}
          onValueChange={v => { setDirty(true); setAdjustmentType(v as "PERCENTAGE_INCREASE" | "PERCENTAGE_DECREASE") }}
        options={[{ value: "PERCENTAGE_INCREASE", label: "Percentage increase (+)" }, { value: "PERCENTAGE_DECREASE", label: "Percentage decrease (−)" }]} />
      </div>
      <div>
        <label htmlFor="market-adj-pct" className="block text-[13px] font-medium text-fg">
          Price adjustment (0 to {adjustmentType === "PERCENTAGE_DECREASE" ? 90 : 1000}%)
        </label>
        <input
          id="market-adj-pct"
          type="number"
          min={0}
          max={adjustmentType === "PERCENTAGE_DECREASE" ? 90 : 1000}
          required step="0.5"
          value={adjustmentPercent}
          onChange={(e) => setAdjustmentPercent(e.target.value)}
          className={`mt-1 ${inputCls}`}
        />
      </div>
    </div>
  );

  const form = (
        <form id="market-form" onChange={() => setDirty(true)} onSubmit={submitForm} className={selected ? "space-y-3" : "flex min-h-0 flex-col"}>
          <div className={selected ? "contents" : "min-h-0 space-y-3 overflow-y-auto px-1 pb-4"}>
          {formError && (
            <div role="alert" className="banner banner-err" data-testid="market-form-error">
              {formError}
            </div>
          )}

          <section className={selected ? "space-y-3 rounded-lg border border-line p-4" : "space-y-3"}>
          {selected && <h2 className="text-sm font-medium">Market</h2>}
          <div className="grid gap-3">
            <div>
              <label htmlFor="market-name" className="block text-[13px] font-medium text-fg">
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

          </div>

            <div>
              <label htmlFor="market-status" className="block text-[13px] font-medium text-fg">
                Status
              </label>
              <SelectField className="mt-1" id="market-status"
                value={enabled ? "ACTIVE" : "DRAFT"}
                onValueChange={v => { setDirty(true); setEnabled(v === "ACTIVE") }}
              options={[{ value: "ACTIVE", label: "Active (available in checkout)" }, { value: "DRAFT", label: "Draft (hidden from shoppers)" }]} />
            </div>
          <Disclosure summary={selected ? "Countries · " + (countries.join(", ") || "None") : "Countries and regions"} key={selected?.uuid ?? "create"} open openOnError>
          <fieldset className="py-2">
            <legend className="sr-only">Countries and regions</legend>
            <p className="mb-2 text-xs text-muted">
              Each country belongs to one market. Shoppers checking out from these countries receive this market&apos;s currency and pricing.
            </p>
            <input type="search" aria-label="Search countries" placeholder="Search countries"
              className="w-full rounded-md border border-line px-2 text-sm" value={countrySearch}
              onChange={event => {
                event.stopPropagation();
                setCountrySearch(event.target.value);
              }} />
            <div className="max-h-40 divide-y divide-line overflow-y-auto">
              {!choices.length && <p role="status" className="py-2 text-xs text-muted">No matching countries.</p>}
              {choices.map((c) => {
                const ownerMarket = claimedByOther.get(c.code);
                const checked = countries.includes(c.code);
                return (
                  <label
                    key={c.code}
                    className={`flex items-center gap-2 px-2 py-2 text-sm ${ownerMarket ? "cursor-not-allowed text-muted" : "cursor-pointer hover:bg-hover"}`}
                    title={ownerMarket ? `Already assigned to ${ownerMarket}` : c.name}
                  >
                    <SharedCheckbox
                      checked={checked}
                      disabled={Boolean(ownerMarket)}
                      onCheckedChange={() => toggleCountry(c.code)}
                    />
                    <span>{c.name} ({c.code})</span>
                    {ownerMarket && <span className="ml-auto text-xs">{ownerMarket}</span>}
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
          </Disclosure>
          <div className="grid gap-3">
            <div>
              <label htmlFor="market-currency" className="block text-[13px] font-medium text-fg">
                Checkout currency
              </label>
              <SelectField className="mt-1" id="market-currency"
                value={currency}
                disabled={dialog.kind === "edit" && dialog.market.primary}
                onValueChange={changeCurrency}
              options={[...COMMON_CURRENCIES.map(o => ({ value: o.code, label: o.label }))]} />
              {dialog.kind === "edit" && dialog.market.primary && (
                <p className="mt-1 text-xs text-muted">Primary market always uses the store currency ({shopCurrency}).</p>
              )}
            </div>

            {!selected && adjustmentFields}
            <div>
              <label htmlFor="market-locale" className="block text-[13px] font-medium text-fg">
                {selected ? "Default language" : "Language or locale"}
              </label>
              <SelectField className="mt-1" id="market-locale"
                value={defaultLocale}
                onValueChange={v => { setDirty(true); setDefaultLocale(v) }}
              options={[...LOCALE_OPTIONS.map(o => ({ value: o.code, label: o.label }))]} />
            </div>
          </div>
          </section>
          <section className={selected ? "space-y-3 rounded-lg border border-line p-4" : "space-y-3"}>
          {selected && <h2 className="text-sm font-medium">Prices</h2>}
          <div className="grid gap-3">
            <div>
              <label htmlFor="market-tax" className="block text-[13px] font-medium text-fg">
                {selected ? "Tax" : "Tax pricing strategy"}
              </label>
              <SelectField className="mt-1" id="market-tax"
                value={taxInclusive ? "INCLUDES_TAXES_IN_PRICE" : "ADD_TAXES_AT_CHECKOUT"}
                onValueChange={v => { setDirty(true); setTaxInclusive(v === "INCLUDES_TAXES_IN_PRICE") }}
              options={[{ value: "ADD_TAXES_AT_CHECKOUT", label: "Tax added at checkout" }, { value: "INCLUDES_TAXES_IN_PRICE", label: "Prices include tax" }]} />
            </div>
          </div>

            {selected && adjustmentFields}
            <div>
              <label htmlFor="market-rounding" className="block text-[13px] font-medium text-fg">
                Rounding
              </label>
              <SelectField className="mt-1" id="market-rounding"
                value={rounding}
                onValueChange={v => { setDirty(true); setRounding(v) }}
              options={[...ROUNDING_OPTIONS.map(o => ({ value: o.value, label: o.label }))]} />
            </div>
            {currency.toUpperCase() !== shopCurrency.toUpperCase() && (
              <div>
                <label htmlFor="market-rate" className="block text-[13px] font-medium text-fg">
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
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-md)] border border-line bg-surface px-3 py-2 text-xs">
            <div className="flex items-center gap-2">
              <PlainBadge
                label={hasCustomPricingOverrides ? "Customized overrides" : "Inherited store defaults"}
                tone={hasCustomPricingOverrides ? "info" : "neutral"}
              />
              <span className="text-muted">
                {resetSnapshot
                  ? `Use defaults is staged in this form. Checkout currency changes from ${resetSnapshot.currency} to ${currency}. Save to apply or undo.`
                  : hasCustomPricingOverrides
                    ? "Currency, tax inclusion, rounding, or price adjustment differs from store defaults."
                    : `Using store base currency (${shopCurrency}) and standard pricing.`}
              </span>
            </div>
            {!(dialog.kind === "edit" && dialog.market.primary) && (
              resetSnapshot ? (
                <Button type="button" variant="secondary" size="sm" onClick={undoResetToStoreDefaults} data-testid="undo-market-reset-btn">
                  Undo reset
                </Button>
              ) : hasCustomPricingOverrides ? (
                <Button type="button" variant="secondary" size="sm" onClick={stageResetToStoreDefaults} data-testid="reset-market-defaults-btn">
                  Use defaults
                </Button>
              ) : null
            )}
          </div>

          <div className="rounded-[var(--radius-md)] border border-line bg-surface p-3 text-xs" data-testid="market-impact-preview">
            <h3 className="text-sm font-medium text-fg">When applied</h3>
            <dl className="my-2 grid grid-cols-[auto_1fr] gap-2 text-[13px]">
              <dt className="text-muted">{selected ? "Countries after saving" : "Countries"}</dt>
              <dd className="text-right">{countries.map(countryLabel).join(", ") || "None"}</dd>
              <dt className="text-muted">Price adjustment</dt>
              <dd className="text-right">{adjustmentPercent === "" ? "—" : `${Number(adjustmentPercent) > 0 ? adjustmentType === "PERCENTAGE_DECREASE" ? "−" : "+" : ""}${adjustmentPercent}%`}</dd>
            </dl>
            <p>Market pricing applies to {count == null ? "an unknown number of" : count} included products. Fixed prices can override these rules.</p>
            {enabled && <p>As soon as you save, shoppers in this market pay the new prices at checkout.</p>}
            {selected && <p>Previously · {selected.regions.map(r => countryLabel(r.countryCode)).join(", ") || "None"}</p>}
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

          </section>
          </div>
          {!selected && <DialogFooter className="shrink-0">
            <Button type="button" variant="secondary" onClick={closeCreate} disabled={saving}>
              Cancel
            </Button>
            <Button type="submit" variant="default" disabled={saving} data-testid="save-market-btn">
              {saving ? "Saving…" : dialog.kind === "edit" ? "Save market" : "Create market"}
            </Button>
          </DialogFooter>}
        </form>
  );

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

      {!selected && <>
      <MetricStrip label="Loaded markets" data-testid="markets-summary" items={[
        { label: "Active markets", value: metrics.active },
        { label: "Countries", value: metrics.countries },
        { label: "Checkout currencies", value: metrics.currencies },
        { label: "Markets with shipping rates", value: coverageKnown ? `${metrics.covered} of ${metrics.active}` : null },
      ]} />
      <section className="min-w-0 max-w-full">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
          <div className="flex flex-1 flex-wrap items-center gap-2">
            <SelectField className="w-auto max-w-full [&_button]:h-8! [&_button]:text-[13px]! [&_button]:font-medium!" aria-label="Filter by status"
              value={statusFilter}
              onValueChange={v => setStatusFilter(v as "all" | "ACTIVE" | "DRAFT")}
              options={[{ value: "all", label: "All statuses" }, { value: "ACTIVE", label: "Active" }, { value: "DRAFT", label: "Draft" }]} />

            <SelectField className="w-auto max-w-full [&_button]:h-8! [&_button]:text-[13px]! [&_button]:font-medium!" aria-label="Filter by currency"
              value={currencyFilter}
              onValueChange={v => setCurrencyFilter(v)}
              options={[{ value: "all", label: "All currencies" }, ...currenciesPresent.map(o => ({ value: o, label: o }))]} />
            <div className="relative ml-auto">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted" aria-hidden />
              <input
                type="search"
                aria-label="Search markets"
                placeholder="Search markets, countries, or currencies"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="h-8 w-full sm:w-80 rounded-[var(--radius-sm)] border border-line-strong bg-surface pl-8 pr-2.5 text-xs text-fg placeholder:text-muted focus:border-fg focus:outline-none"
              />
            </div>

          </div>

          {canEdit && (
            <TitleSlot><Button type="button" variant="default" size="sm" onClick={openCreate} data-testid="create-market-btn">
              Create market
            </Button></TitleSlot>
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
          <div className="relative min-w-0 max-w-full overflow-x-auto rounded-lg border border-line">
            <table className="commerce-row-status w-full border-collapse text-left text-sm max-sm:block max-sm:[&_thead]:sr-only max-sm:[&_tbody]:block max-sm:[&_tbody_tr]:grid max-sm:[&_tbody_tr]:grid-cols-2 max-sm:[&_td]:min-w-0 max-sm:[&_td]:wrap-anywhere max-sm:[&_td]:py-2 max-sm:[&_td:nth-child(4)]:col-span-2" data-testid="markets-table">
              <thead className="[&_th]:font-normal">
                <tr className="border-b border-line bg-surface text-xs font-medium text-muted">
                  <th className="min-w-[170px] px-3 py-2">Market</th>
                  <th className=" px-3 py-2">Countries</th>
                  <th className=" px-3 py-2">Currency</th>
                  <th className="min-w-48 px-3 py-2">Shipping</th>
                  <th className="w-[92px] whitespace-nowrap px-3 py-2">Status</th>
                  {canEdit && <th className="w-[1%] whitespace-nowrap px-3 py-2 text-right"><span className="sr-only">Actions</span></th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {filtered.map((m) => {
                  const codes = m.regions.map((r) => r.countryCode.toUpperCase());
                  const rate = ratesByCurrency.get(m.currencySettings.baseCurrency.toUpperCase()) ?? null;
                  const checkout = marketCheckoutImpact(m, shopCurrency, rate);
                  const delivery = marketDeliveryImpact(codes, zones);
                  return (
                    <tr key={m.uuid} className="hover:bg-hover/40">
                      <td className="min-w-[170px] px-3 py-3">
                        <div className="flex items-center gap-1.5 font-medium text-fg">
                          <span>{m.name}</span>
                        </div>
                        <p className="text-[13px] text-muted">{m.primary ? "Primary" : m.priceInclusions.taxPricingStrategy === "INCLUDES_TAXES_IN_PRICE" ? "Prices include tax" : "Tax added at checkout"}</p>
                      </td>
                      <td className="px-3 py-3">{codes.join(", ") || "—"}</td>
                      <td className="px-3 py-3" title={checkout.currencySummary}>{m.currencySettings.baseCurrency}
                        {m.currencySettings.baseCurrency !== shopCurrency && !rate && <span className="block text-xs text-muted">Exchange rate needed</span>}
                      </td>
                      <td className="px-3 py-3">
                        {coverageKnown ? <PlainBadge label={!codes.length ? "No regions" : !delivery.uncoveredCountries.length ? "Rates set" : !delivery.coveredCountries.length ? "No shipping rates" : "Some rates missing"} tone={m.enabled ? delivery.tone : "neutral"} /> : "—"}
                        {coverageKnown && delivery.uncoveredCountries.length > 0 && <Link href="/settings/shipping" className="block text-[13px] font-medium text-fg underline">
                          {delivery.uncoveredCountries.join(", ")} · Configure shipping zones
                        </Link>}
                      </td>
                      <td className="w-[92px] px-3 py-3 whitespace-nowrap">
                        <PlainBadge label={m.enabled ? "Active" : "Draft"} tone={m.enabled ? "success" : "neutral"} />
                      </td>
                      {canEdit && (
                        <td className="px-3 py-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              onClick={() => router.push(`/markets?market=${encodeURIComponent(m.uuid)}&view=catalog`)}
                              aria-label={`Manage catalog and fixed prices for ${m.name}`}
                            >
                              Catalog
                            </Button>
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              onClick={() => router.push(`/markets?market=${encodeURIComponent(m.uuid)}&view=edit`)}
                              aria-label={`Edit ${m.name}`}
                            >
                              Edit
                            </Button>
                            {(
                              <Button disabled={m.primary}
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => {
                                  setFormError(null);
                                  setDialog({ kind: "delete", market: m });
                                }}
                                aria-label={`Delete ${m.name}`}
                              >
                                Delete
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

      </>}
      {selected ? dialog.kind === "edit" ? <>
        <SaveBar alwaysVisible dirty={dirty} saving={saving} action="cm.market.update"
          secondary={!dirty && <Button size="sm" variant="secondary" disabled>Discard</Button>}
          onDiscard={() => openEdit(selected)} onSave={() => (document.getElementById("market-form") as HTMLFormElement).requestSubmit()} />
        {form}
      </> : <Link href="/markets" className="underline">All markets</Link> : <Dialog open={dialog.kind === "create"} onOpenChange={open => { if (!open) closeCreate(); }}>
        <DialogContent className="flex max-h-[85dvh] max-w-xl flex-col overflow-hidden [--aui-dialog-pad:1.25rem]">
        <DialogHeader><DialogTitle>Create market</DialogTitle><p className="text-sm text-muted">Choose who can shop in this market and how prices appear at checkout.</p></DialogHeader>
        <LeaveGuard dirty={dialog.kind === "create" && dirty} description="Discard this market? Your unsaved changes will be lost." />
        {form}
        </DialogContent>
      </Dialog>}

      {selected && resetSnapshot && <ModalDialog open={reviewingDefaults} onClose={undoResetToStoreDefaults} title={`Edit ${selected.name}`}>
        <p className="mb-3 text-sm text-muted">Use defaults is staged in this form. Save to apply or undo.</p>
        <div className="grid gap-3 text-[13px] font-medium">
          <label>Market name
            <input className={`mt-1.5 font-normal ${inputCls}`} value={name} onChange={e => setName(e.target.value)} />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <div><label htmlFor="defaults-currency">Currency</label>
              <SelectField id="defaults-currency" className="mt-1.5" value={currency} onValueChange={changeCurrency}
                options={COMMON_CURRENCIES.map(o => ({ value: o.code, label: o.label }))} />
            </div>
            <div><label htmlFor="defaults-rounding">Price rounding</label>
              <SelectField id="defaults-rounding" className="mt-1.5" value={rounding} onValueChange={setRounding}
                options={ROUNDING_OPTIONS.map(o => ({ value: o.value, label: o.label }))} />
            </div>
          </div>
          <div><label htmlFor="defaults-tax">Tax pricing strategy</label>
            <SelectField id="defaults-tax" className="mt-1.5" value={taxInclusive ? "included" : "added"} onValueChange={v => setTaxInclusive(v === "included")}
              options={[{ value: "included", label: "Prices include tax" }, { value: "added", label: "Tax added at checkout" }]} />
          </div>
        </div>
        <section className="my-4 rounded-md border border-line p-4 text-sm">
          <h3 className="mb-2 font-medium">Checkout effect</h3>
          <dl className="grid grid-cols-[auto_1fr] gap-2 [&_dd]:text-right [&_dt]:text-[13px] [&_dt]:text-muted">
            <dt>Country</dt><dd>{countries.map(countryLabel).join(", ") || "No countries"}</dd>
            <dt>Currency after saving</dt><dd>{currency}</dd>
            <dt>Pricing</dt><dd>{effectiveRateText}</dd>
          </dl>
          <p className="mt-2 text-[13px] text-muted">{draftDeliveryImpact.summary}</p>
        </section>
        <DialogFooter>
          <Button type="button" variant="secondary" onClick={undoResetToStoreDefaults}>Cancel</Button>
          <Button type="button" variant="secondary" onClick={undoResetToStoreDefaults}>Undo reset</Button>
          <Button type="button" disabled={saving} onClick={() => { setReviewingDefaults(false); (document.getElementById("market-form") as HTMLFormElement | null)?.requestSubmit(); }}>Save</Button>
        </DialogFooter>
      </ModalDialog>}
      <ModalDialog
        open={dialog.kind === "delete"}
        onClose={() => setDialog({ kind: "closed" })}
        title={dialog.kind === "delete" ? `Delete ${dialog.market.name}?` : "Delete market"}
      >
        <div className="space-y-3">
          {formError && (
            <div role="alert" className="banner banner-err">
              {formError}
            </div>
          )}
          <p className="text-sm text-muted">
            {dialog.kind === "delete" && dialog.market.regions.length > 0 && <>{dialog.market.regions.map(r => countryLabel(r.countryCode)).join(", ")} will stop using this market’s checkout currency and prices. </>}
            Deleting this market removes its country assignments and custom pricing rules. Shoppers from its countries will
            fall back to the store&apos;s primary market currency ({shopCurrency}).
          </p>
          {dialog.kind === "delete" && <dl className="grid grid-cols-[auto_1fr] gap-2 py-2 text-sm [&_dd]:text-right [&_dt]:text-muted">
            <dt>Country</dt><dd>{dialog.market.regions.map(r => countryLabel(r.countryCode)).join(", ") || "None"}</dd>
            <dt>Checkout currency</dt><dd>{dialog.market.currencySettings.baseCurrency}</dd>
            <dt>Shipping</dt><dd>{coverageKnown ? marketDeliveryImpact(dialog.market.regions.map(r => r.countryCode), zones).summary : "Not known"}</dd>
          </dl>}
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setDialog({ kind: "closed" })}>
              Cancel
            </Button>
            <Button type="button" variant="destructive" disabled={saving} onClick={confirmDelete} data-testid="confirm-delete-market-btn">
              {saving ? "Deleting…" : "Delete market"}
            </Button>
          </DialogFooter>
        </div>
      </ModalDialog>
    </div>
  );
}
