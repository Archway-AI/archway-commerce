"use client";

import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import { ShippingEditor } from "./shipping-editor.tsx";

import { MoreHorizontal } from "lucide-react";
import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Field, inputClass, NoticeBanner } from "../../../../components/settings-screen.tsx";
import { Button } from "../../../../components/ui/button.tsx";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "../../../../components/ui/dialog.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../../components/ui/dropdown-menu.tsx";
import { useSettingsWrite } from "../../../../components/use-settings-write.ts";
import type { ShippingRateView, ShippingZoneView } from "../../../../lib/engine-types.ts";
import { moneyProblem, minorUnits, minorToInput, formatMoney } from "../../../../lib/format.ts";
import type { SettingsRetry } from "../../../../lib/settings-write.ts";
import { validateRateInput, validateZoneInput, type ExistingZoneSummary } from "./shipping-validation.ts";
import { SettingsSelect } from "../../../../components/settings-select.tsx";

/** The "..." button of a row, with its actions. */
export function RowMenu({ label, items }: { label: string; items: readonly { label: string; destructive?: boolean; onSelect: () => void }[] }) {
  // modal={false}: a dialog opened from a modal menu can leave the page unclickable.
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button type="button" aria-label={label} className="inline-flex size-9 shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg">
          <MoreHorizontal className="size-4" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {items.map((item) => <DropdownMenuItem key={item.label} destructive={item.destructive ?? false} onSelect={item.onSelect}>{item.label}</DropdownMenuItem>)}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A dialog that runs one governed write and closes when it is done. A write that needs approval keeps the dialog open with the notice. */
function WriteDialog({ panel, open, onOpenChange, title, action, submitLabel, busyLabel, children, onSubmit, notice, busy, danger }: {
  panel?: boolean; open: boolean; onOpenChange: (open: boolean) => void; title: string; action: string; submitLabel: string; busyLabel?: string;
  children: ReactNode; onSubmit: () => void; notice: Parameters<typeof NoticeBanner>[0]["notice"]; busy: boolean; danger?: boolean;
}) {
  const pending = notice?.kind === "pending";
  if (panel) {
    return open ? <ShippingEditor title={title} action={action} submitLabel={busy ? (busyLabel ?? "Saving…") : submitLabel}
      busy={busy} pending={pending} onSubmit={onSubmit} onOpenChange={onOpenChange}
      notice={notice && <NoticeBanner notice={notice} />}>
      {children}
    </ShippingEditor> : null;
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
        <form onSubmit={(e: FormEvent) => { e.preventDefault(); if (!busy && !pending) onSubmit(); }}>
          <div className="space-y-3">
            {notice && <NoticeBanner notice={notice} />}
            {!pending && children}
          </div>
          <DialogFooter className="flex-wrap">
            {pending ? <Button type="button" onClick={() => onOpenChange(false)}>Done</Button> : (
              <>
                <Button type="button" variant="secondary" disabled={busy} onClick={() => onOpenChange(false)}>Cancel</Button>
                <Button type="submit" variant={danger ? "destructive" : "default"} data-archway-action={action} disabled={busy}>{busy ? (busyLabel ?? "Saving…") : submitLabel}</Button>
              </>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Deletes a zone or a rate after a confirmation. The engine wants the version the page read. */
export function ConfirmDelete({ open, onOpenChange, title, message, path, action }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: string; message: string; path: string; action: string;
}) {
  const retry = useRef<SettingsRetry["current"]>(null);
  const { run, busy, notice } = useSettingsWrite(retry);
  return (
    <WriteDialog open={open} onOpenChange={onOpenChange} title={title} action={action} submitLabel="Delete" busyLabel="Deleting…" busy={busy} notice={notice} danger
      onSubmit={() => void run(path, { method: "DELETE" }).then((r) => { if (r.kind === "ok") onOpenChange(false); })}>
      <p className="text-sm">{message}</p>
    </WriteDialog>
  );
}

/** Create or edit a shipping zone: its name and the countries it covers. */
export function ZoneDialog({
  open,
  onOpenChange,
  zone,
  existingZones = [],
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  zone?: ShippingZoneView | undefined;
  existingZones?: readonly ExistingZoneSummary[] | undefined;
}) {
  const retry = useRef<SettingsRetry["current"]>(null);
  const { run, busy, notice } = useSettingsWrite(retry);
  const id = useId();
  const [name, setName] = useState(zone?.name ?? "");
  const [countries, setCountries] = useState(zone?.countries.join(", ") ?? "");
  const [active, setActive] = useState(zone?.active ?? true);
  const [problem, setProblem] = useState<string | null>(null);

  function submit() {
    const check = validateZoneInput({
      name,
      rawCountries: countries,
      active: zone ? active : true,
      existingZones,
      editingZoneId: zone?.id,
    });
    if (!check.ok) return setProblem(check.error);
    setProblem(null);
    const body = zone
      ? { name: check.name, countries: check.countries, active, expectedVersion: zone.version }
      : { name: check.name, countries: check.countries, active: true };
    void run(zone ? `/shipping/zones/${zone.id}` : "/shipping/zones", { method: zone ? "PATCH" : "POST", body }).then((r) => { if (r.kind === "ok") onOpenChange(false); });
  }

  return (
    <WriteDialog open={open} onOpenChange={onOpenChange} title={zone ? "Edit shipping zone" : "Create shipping zone"} action={zone ? "cm.shipping_zone.update" : "cm.shipping_zone.create"}
      submitLabel={zone ? "Save zone" : "Create zone"} busy={busy} notice={notice} onSubmit={submit}>
      <Field label="Zone name" htmlFor={`${id}-name`} >
        <input id={`${id}-name`} className={inputClass} value={name} maxLength={255} placeholder="North America" onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="Countries" htmlFor={`${id}-countries`} hint="Two-letter country codes separated by commas, such as US, CA. Use * for the rest of the world.">
        <input id={`${id}-countries`} className={`${inputClass} font-mono uppercase`} value={countries} placeholder="US, CA" onChange={(e) => setCountries(e.target.value)} />
      </Field>
      {zone ? (
        <label className="flex min-h-11 items-center gap-2 text-sm">
          <SharedCheckbox checked={active} onCheckedChange={selectedValue => setActive(selectedValue === true)} /> Offer this zone at checkout
        </label>
      ) : null}
      {problem ? <p role="alert" className="text-xs text-danger">{problem}</p> : null}
    </WriteDialog>
  );
}

type Kind = "flat" | "weight" | "price";
const KIND_LABELS: Record<Kind, string> = { flat: "Flat rate", weight: "Based on item weight", price: "Based on order price" };

/**
 * Create or edit a shipping rate. A zone rate is flat, or applies within a weight or order price range; either can be free over an order total.
 * A pickup rate (no zone) only has a name and a price.
 */
const TRANSIT_PRESETS = [
  { key: "custom", label: "Custom (no transit preset)", suffix: "" },
  { key: "economy", label: "Economy (5 to 8 business days)", suffix: "5 to 8 business days" },
  { key: "standard", label: "Standard (3 to 4 business days)", suffix: "3 to 4 business days" },
  { key: "express", label: "Express (1 to 2 business days)", suffix: "1 to 2 business days" },
] as const;

export function RateDialog({ open, onOpenChange, currency, zoneId, rate }: {
  open: boolean; onOpenChange: (open: boolean) => void; currency: string; zoneId: string | null; rate?: ShippingRateView | undefined;
}) {
  const retry = useRef<SettingsRetry["current"]>(null);
  const { run, busy, notice } = useSettingsWrite(retry);
  const id = useId();
  const pickup = zoneId === null;
  const [name, setName] = useState(rate?.name ?? (pickup ? "Pickup in store" : "Standard"));
  const [transit, setTransit] = useState<string>("custom");
  const [price, setPrice] = useState(rate ? minorToInput(rate.amountMinor, currency) : pickup ? minorToInput(0, currency) : "");
  const [kind, setKind] = useState<Kind>(rate && rate.kind !== "pickup" ? rate.kind : "flat");
  const [minWeight, setMinWeight] = useState(rate?.minWeightGrams?.toString() ?? "");
  const [maxWeight, setMaxWeight] = useState(rate?.maxWeightGrams?.toString() ?? "");
  const [minTotal, setMinTotal] = useState(minorToInput(rate?.minSubtotalMinor, currency));
  const [maxTotal, setMaxTotal] = useState(minorToInput(rate?.maxSubtotalMinor, currency));
  const [freeOver, setFreeOver] = useState(minorToInput(rate?.freeOverMinor, currency));
  const [active, setActive] = useState(rate?.active ?? true);
  const [sampleOrder, setSampleOrder] = useState("75");
  const [sampleWeight, setSampleWeight] = useState("500");
  const [problem, setProblem] = useState<string | null>(null);

  const money = (text: string) => (minorUnits(text.trim(), currency));
  const whole = (text: string) => (text.trim() === "" ? null : Number(text));

  const transitPreset = TRANSIT_PRESETS.find((t) => t.key === transit);
  const previewPriceMinor = money(price) ?? 0;
  const previewFreeOverMinor = money(freeOver);
  const previewOrderMinor = money(sampleOrder) ?? 0;
  const previewWeightGrams = whole(sampleWeight) ?? 0;
  const previewMinW = whole(minWeight);
  const previewMaxW = whole(maxWeight);
  const previewMinP = money(minTotal);
  const previewMaxP = money(maxTotal);
  const qualifiesWeight = kind !== "weight" || ((previewMinW === null || previewWeightGrams >= previewMinW) && (previewMaxW === null || previewWeightGrams <= previewMaxW));
  const qualifiesPrice = kind !== "price" || ((previewMinP === null || previewOrderMinor >= previewMinP) && (previewMaxP === null || previewOrderMinor <= previewMaxP));
  const qualifies = pickup || (qualifiesWeight && qualifiesPrice);
  const waivedByFreeOver = previewFreeOverMinor !== null && previewOrderMinor >= previewFreeOverMinor;
  const effectiveMinor = waivedByFreeOver ? 0 : previewPriceMinor;

  const rateError = moneyProblem(price, currency) ?? moneyProblem(freeOver, currency, true)
      ?? (kind === "price" ? moneyProblem(minTotal, currency, true) ?? moneyProblem(maxTotal, currency, true) : null);
  const previewError = rateError ?? moneyProblem(sampleOrder, currency);

  function submit() {
    if (rateError) return setProblem(rateError);
    const amountMinor = money(price);
    const freeOverMinor = money(freeOver);
    const minSubtotalMinor = money(minTotal);
    const maxSubtotalMinor = money(maxTotal);
    const minWeightGrams = whole(minWeight);
    const maxWeightGrams = whole(maxWeight);
    const check = validateRateInput({
      name,
      kind,
      pickup,
      amountMinor,
      freeOverMinor,
      minWeightGrams,
      maxWeightGrams,
      minSubtotalMinor,
      maxSubtotalMinor,
    });
    if (!check.ok) return setProblem(check.error);
    setProblem(null);
    const body: Record<string, unknown> = { name: name.trim(), amountMinor, freeOverMinor };
    if (!pickup) {
      Object.assign(body, {
        kind,
        minWeightGrams: kind === "weight" ? minWeightGrams : null,
        maxWeightGrams: kind === "weight" ? maxWeightGrams : null,
        minSubtotalMinor: kind === "price" ? minSubtotalMinor : null,
        maxSubtotalMinor: kind === "price" ? maxSubtotalMinor : null,
      });
    }
    if (rate) Object.assign(body, { active, expectedVersion: rate.version });
    const path = rate ? `/shipping/rates/${rate.id}` : pickup ? "/shipping/pickup-rates" : `/shipping/zones/${zoneId}/rates`;
    void run(path, { method: rate ? "PATCH" : "POST", body }).then((r) => { if (r.kind === "ok") onOpenChange(false); });
  }

  const num = (label: string, value: string, set: (v: string) => void, suffix: string, key: string) => (
    <Field label={`${label} (${suffix})`} htmlFor={`${id}-${key}`}>
      <input id={`${id}-${key}`} type="number" min="0" step={suffix === "grams" ? "1" : "0.01"} className={`${inputClass} tabular-nums`} value={value} onChange={(e) => set(e.target.value)} />
    </Field>
  );

  return (
    <WriteDialog panel={pickup} open={open} onOpenChange={onOpenChange} title={rate ? (pickup ? `Pickup at ${rate.name}` : "Edit rate") : (pickup ? "Add pickup option" : "Add rate")}
      action={rate ? "cm.shipping_rate.update" : "cm.shipping_rate.create"} submitLabel={rate ? pickup ? "Save" : "Save rate" : pickup ? "Add pickup option" : "Add rate"} busy={busy} notice={notice} onSubmit={submit}>
      {pickup && rate && <>
        <label className="flex items-center gap-2 text-sm">
          <SharedCheckbox checked={active} onCheckedChange={value => setActive(value === true)} /> Offer pickup here
        </label>
        <p className="text-xs text-muted">This pickup option applies to the whole store.</p>
      </>}
      <Field label="Rate name" htmlFor={`${id}-name`} >
        <input id={`${id}-name`} className={inputClass} value={name} maxLength={255} onChange={(e) => setName(e.target.value)} />
      </Field>
      {!pickup && (
        <Field label="Transit time estimate" htmlFor={`${id}-transit`} hint="Choosing a preset updates the rate display name shown at checkout.">
          <SettingsSelect
            id={`${id}-transit`}
            value={transit}
            onValueChange={(selected) => {
              const next = selected;
              setTransit(next);
              const preset = TRANSIT_PRESETS.find((t) => t.key === next);
              if (preset && preset.suffix) {
                const stripped = name.replace(/\s*\([^)]*business days\)\s*$/i, "").trim() || "Standard";
                setName(`${stripped} (${preset.suffix})`);
              }
            }}
          >
            {TRANSIT_PRESETS.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
          </SettingsSelect>
        </Field>
      )}
      <div className="grid gap-3">
        {num("Price", price, setPrice, currency, "price")}
        {num("Free over order total", freeOver, setFreeOver, currency, "free")}
      </div>
      {!pickup && (
        <>
          <Field label="Conditions" htmlFor={`${id}-kind`}>
            <SettingsSelect id={`${id}-kind`} value={kind} onValueChange={(selected) => setKind(selected as Kind)}>
              {(Object.keys(KIND_LABELS) as Kind[]).map((k) => <option key={k} value={k}>{KIND_LABELS[k]}</option>)}
            </SettingsSelect>
          </Field>
          {kind === "weight" && <div className="grid gap-3 sm:grid-cols-2">{num("Minimum weight", minWeight, setMinWeight, "grams", "minw")}{num("Maximum weight", maxWeight, setMaxWeight, "grams", "maxw")}</div>}
          {kind === "price" && <div className="grid gap-3 sm:grid-cols-2">{num("Minimum order price", minTotal, setMinTotal, currency, "mint")}{num("Maximum order price", maxTotal, setMaxTotal, currency, "maxt")}</div>}
        </>
      )}
      <div className="rounded-[var(--radius-md)] border border-line bg-bg p-3 text-xs" data-testid="shipping-rate-preview">
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="font-semibold text-fg">Checkout preview</span>
          <span className="text-muted">Live estimate</span>
        </div>
        <div className="mb-2 grid grid-cols-2 gap-2">
          <label className="text-muted">
            Sample order ({currency})
            <input type="number" min="0" step="0.01" value={sampleOrder} onChange={(e) => setSampleOrder(e.target.value)} className="mt-0.5 w-full rounded border border-line-strong bg-surface px-2 py-1 text-xs tabular-nums text-fg" />
          </label>
          {kind === "weight" && (
            <label className="text-muted">
              Sample weight (g)
              <input type="number" min="0" step="1" value={sampleWeight} onChange={(e) => setSampleWeight(e.target.value)} className="mt-0.5 w-full rounded border border-line-strong bg-surface px-2 py-1 text-xs tabular-nums text-fg" />
            </label>
          )}
        </div>
        {previewError ? <p className="text-muted">{previewError}</p> : qualifies ? (
          <div className="flex items-center justify-between rounded border border-line bg-surface px-2.5 py-2">
            <div>
              <p className="font-medium text-fg">{name.trim() || "Shipping rate"}</p>
              {transitPreset?.suffix && <p className="text-[11px] text-muted">{transitPreset.suffix}</p>}
            </div>
            <span className="font-semibold tabular-nums text-fg">
              {effectiveMinor === 0 ? "Free" : formatMoney(effectiveMinor, currency)}
            </span>
          </div>
        ) : (
          <p className="text-muted">This rate would not appear for the sample order above because it falls outside the configured {kind} limits.</p>
        )}
      </div>
      {rate && !pickup ? (
        <label className="flex min-h-11 items-center gap-2 text-sm">
          <SharedCheckbox checked={active} onCheckedChange={selectedValue => setActive(selectedValue === true)} /> Offer this rate at checkout
        </label>
      ) : null}
      {problem ? <p role="alert" className="text-xs text-danger">{problem}</p> : null}
    </WriteDialog>
  );
}
