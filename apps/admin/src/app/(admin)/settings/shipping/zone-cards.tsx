"use client";

import { Plus } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Button } from "../../../../components/ui/button.tsx";
import { StatusBadge } from "../../../../components/ui.tsx";
import type { ShippingRateView, ShippingZoneView } from "../../../../lib/engine-types.ts";
import { ConfirmDelete, RateDialog, RowMenu, ZoneDialog } from "./shipping-dialogs.tsx";
import type { ExistingZoneSummary } from "./shipping-validation.ts";
import { countriesLine, rateCondition, ratePrice } from "./shipping-text.ts";

/** One rate row: its name, condition and price, with Edit and Delete in the "..." menu. */
export function RateRow({ rate, currency, zoneId, price }: { price?: ReactNode; rate: ShippingRateView; currency: string; zoneId: string | null }) {
  const [dialog, setDialog] = useState<"edit" | "delete" | null>(null);
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 px-4 py-2 sm:grid sm:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_7rem]">
      <div className="grid min-w-0 flex-1 gap-1 sm:contents">
        <p className="break-words text-sm text-fg">{rate.name}{!rate.active && <span className="ml-2"><StatusBadge label="Inactive" tone="neutral" /></span>}</p>
        <p className="break-words text-sm text-fg">{rateCondition(rate, currency)}</p>
      </div>
      <div className="flex shrink-0 items-center justify-end gap-1">
        {price ?? <span className="text-sm font-medium text-fg">{ratePrice(rate, currency)}</span>}
        <RowMenu label={`Actions for ${rate.name}`} items={[{ label: "Edit rate", onSelect: () => setDialog("edit") }, { label: "Delete rate", destructive: true, onSelect: () => setDialog("delete") }]} />
      </div>
      {dialog === "edit" && <RateDialog open onOpenChange={(o) => !o && setDialog(null)} currency={currency} zoneId={zoneId} rate={rate} />}
      {dialog === "delete" && (
        <ConfirmDelete open onOpenChange={(o) => !o && setDialog(null)} title="Delete rate" action="cm.shipping_rate.delete"
          message={`Delete the rate ${rate.name}? Customers will no longer see it at checkout.`} path={`/shipping/rates/${rate.id}?expectedVersion=${rate.version}`} />
      )}
    </li>
  );
}

/** A zone card: name, countries, its rates and "Add rate". Edit and Delete are in the "..." menu. */
export function ZoneCard({
  zone,
  currency,
  names,
  price,
  existingZones = [],
}: {
  zone: ShippingZoneView;
  currency: string;
  price?: (rate: ShippingRateView) => ReactNode;
  names: Readonly<Record<string, string>>;
  existingZones?: readonly ExistingZoneSummary[] | undefined;
}) {
  const [dialog, setDialog] = useState<"edit" | "delete" | "rate" | null>(null);
  const countries = countriesLine(zone.countries, names);
  const close = (open: boolean) => { if (!open) setDialog(null); };
  return (
    <section aria-label={zone.name} className="rounded-[var(--radius-lg)] border border-line bg-surface">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-2.5">
        <div className="min-w-0">
          <p className="break-words text-sm font-medium text-fg">{zone.name}{!zone.active && <span className="ml-2"><StatusBadge label="Inactive" tone="neutral" /></span>}</p>
          {countries !== zone.name && <p className="break-words text-xs text-muted">{countries}</p>}
        </div>
        <div className="flex flex-wrap gap-1">
          <Button variant="secondary" onClick={() => setDialog("rate")}>Add rate</Button>
          <Button variant="secondary" onClick={() => setDialog("edit")}>Edit zone</Button>
        <RowMenu label={`Actions for ${zone.name}`} items={[{ label: "Delete zone", destructive: true, onSelect: () => setDialog("delete") }]} />
        </div>
      </div>
      {zone.rates.length > 0 ? (
        <><div className="hidden grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_7rem] gap-3 px-4 py-2 text-xs text-dim sm:grid"><span>Rate</span><span>Condition</span><span className="pr-9 text-right">Price</span></div>
        <ul className="divide-y divide-line border-t border-line">
          {zone.rates.map((rate) => <RateRow price={price?.(rate)} key={rate.id} rate={rate} currency={currency} zoneId={zone.id} />)}
        </ul></>
      ) : <p className="px-4 py-2.5 text-xs text-muted">No rates in this zone yet.</p>}

      {dialog === "edit" && <ZoneDialog open onOpenChange={close} zone={zone} existingZones={existingZones} />}
      {dialog === "rate" && <RateDialog open onOpenChange={close} currency={currency} zoneId={zone.id} />}
      {dialog === "delete" && (
        <ConfirmDelete open onOpenChange={close} title="Delete shipping zone" action="cm.shipping_zone.delete"
          message={`Delete ${zone.name}? Its ${zone.rates.length} ${zone.rates.length === 1 ? "rate goes" : "rates go"} with it.`} path={`/shipping/zones/${zone.id}?expectedVersion=${zone.version}`} />
      )}
    </section>
  );
}

/** The dialog creates the zone on submission. */
export function CreateZoneButton({ existingZones = [] }: { existingZones?: readonly ExistingZoneSummary[] | undefined }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant="secondary" className="min-h-9" onClick={() => setOpen(true)}><Plus aria-hidden className="size-4" />Create zone</Button>
      {open && <ZoneDialog open onOpenChange={setOpen} existingZones={existingZones} />}
    </>
  );
}

/** "Add pickup option": a pickup rate belongs to no zone. */
export function AddPickupButton({ currency }: { currency: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant="secondary" className="min-h-9" onClick={() => setOpen(true)}>Add pickup option</Button>
      {open && <RateDialog open onOpenChange={setOpen} currency={currency} zoneId={null} />}
    </>
  );
}
