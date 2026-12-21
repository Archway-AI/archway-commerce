"use client";

import { useState } from "react";
import { Button } from "../../../../components/ui/button.tsx";
import { StatusBadge } from "../../../../components/ui.tsx";
import type { ShippingRateView, ShippingZoneView } from "../../../../lib/engine-types.ts";
import { ConfirmDelete, RateDialog, RowMenu, ZoneDialog } from "./shipping-dialogs.tsx";
import type { ExistingZoneSummary } from "./shipping-validation.ts";
import { countriesLine, rateCondition, ratePrice } from "./shipping-text.ts";

/** One rate row: its name, condition and price, with Edit and Delete in the "..." menu. */
export function RateRow({ rate, currency, zoneId }: { rate: ShippingRateView; currency: string; zoneId: string | null }) {
  const [dialog, setDialog] = useState<"edit" | "delete" | null>(null);
  return (
    <li className="flex items-center justify-between gap-3 px-3 py-2">
      <div className="min-w-0">
        <p className="break-words text-sm text-fg">{rate.name}{!rate.active && <span className="ml-2"><StatusBadge label="Inactive" tone="neutral" /></span>}</p>
        <p className="break-words text-xs text-muted">{rateCondition(rate, currency)}</p>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <span className="text-sm font-medium text-fg">{ratePrice(rate, currency)}</span>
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
  existingZones = [],
}: {
  zone: ShippingZoneView;
  currency: string;
  names: Readonly<Record<string, string>>;
  existingZones?: readonly ExistingZoneSummary[] | undefined;
}) {
  const [dialog, setDialog] = useState<"edit" | "delete" | "rate" | null>(null);
  const close = (open: boolean) => { if (!open) setDialog(null); };
  return (
    <div className="rounded-[var(--radius-md)] border border-line">
      <div className="flex items-start justify-between gap-3 px-3 py-2.5">
        <div className="min-w-0">
          <p className="break-words text-sm font-medium text-fg">{zone.name}{!zone.active && <span className="ml-2"><StatusBadge label="Inactive" tone="neutral" /></span>}</p>
          <p className="break-words text-xs text-muted">{countriesLine(zone.countries, names)}</p>
        </div>
        <RowMenu label={`Actions for ${zone.name}`} items={[{ label: "Edit zone", onSelect: () => setDialog("edit") }, { label: "Delete zone", destructive: true, onSelect: () => setDialog("delete") }]} />
      </div>
      {zone.rates.length > 0 ? (
        <ul className="divide-y divide-line border-t border-line">
          {zone.rates.map((rate) => <RateRow key={rate.id} rate={rate} currency={currency} zoneId={zone.id} />)}
        </ul>
      ) : <p className="border-t border-line px-3 py-2.5 text-xs text-muted">No rates in this zone yet.</p>}
      <div className="border-t border-line px-3 py-2"><Button type="button" variant="ghost" className="min-h-9" onClick={() => setDialog("rate")}>Add rate</Button></div>
      {dialog === "edit" && <ZoneDialog open onOpenChange={close} zone={zone} existingZones={existingZones} />}
      {dialog === "rate" && <RateDialog open onOpenChange={close} currency={currency} zoneId={zone.id} />}
      {dialog === "delete" && (
        <ConfirmDelete open onOpenChange={close} title="Delete shipping zone" action="cm.shipping_zone.delete"
          message={`Delete ${zone.name}? Its ${zone.rates.length} ${zone.rates.length === 1 ? "rate goes" : "rates go"} with it.`} path={`/shipping/zones/${zone.id}?expectedVersion=${zone.version}`} />
      )}
    </div>
  );
}

/** The dialog creates the zone on submission. */
export function CreateZoneButton({ existingZones = [] }: { existingZones?: readonly ExistingZoneSummary[] | undefined }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant="secondary" className="min-h-9" onClick={() => setOpen(true)}>Create zone</Button>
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
