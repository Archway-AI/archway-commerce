"use client";

import { useState } from "react";
import { SaveBar } from "../../../../components/save-bar.tsx";
import { SaveNotice, useHeldVersions, usePartSave, useSettingsForm } from "../../../../components/settings-kit.tsx";
import type { ShippingZoneView } from "../../../../lib/engine-types.ts";
import { formatShippingRate, minorToInput, minorUnits, moneyProblem } from "../../../../lib/format.ts";
import { ZoneCard } from "./zone-cards.tsx";

export function ProfileRates({ zones, currency, names }: {
  zones: ShippingZoneView[]; currency: string; names: Readonly<Record<string, string>>;
}) {
  const rates = zones.flatMap(zone => zone.rates);
  const { held, onVersion } = useHeldVersions(Object.fromEntries(rates.map(rate => [rate.id, rate.version])));
  const [editing, setEditing] = useState<string | null>(null);
  const save = usePartSave();
  const form = useSettingsForm<Record<string, string>>(
    Object.fromEntries(rates.map(rate => [rate.id, minorToInput(rate.amountMinor, currency)])),
    async (values, changed) => {
      const steps = [];
      for (const rate of rates) {
        if (!changed.includes(rate.id)) continue;
        const value = values[rate.id]!.trim();
        const message = moneyProblem(value, currency);
        if (message) return { kind: "error", message: `${rate.name}: ${message}`, fields: { [rate.id]: message } };
        const amountMinor = minorUnits(value, currency);
        if (String(amountMinor) === rate.amountMinor) continue;
        steps.push({
          label: rate.name, keys: [rate.id], path: `/shipping/rates/${rate.id}`,
          body: { amountMinor, expectedVersion: held[rate.id] },
          version: (next: number) => onVersion(rate.id, next),
        });
      }
      return save(steps);
    },
  );
  return <>
    <SaveBar alwaysVisible dirty={form.dirty} saving={form.busy} disabled={form.outcome?.kind === "conflict"}
      onSave={form.submit} onDiscard={form.discard} action="cm.shipping_rate.update" />
    <SaveNotice outcome={form.outcome} onReload={form.reload} />
    {zones.map(zone => <ZoneCard key={zone.id} zone={zone} currency={currency} names={names} existingZones={zones}
      price={rate => {
        const value = form.values[rate.id] ?? "";
        const minor = minorUnits(value.trim(), currency);
        return <input aria-label={`Price for ${rate.name} in ${zone.name} (${currency})`} inputMode="decimal"
          className="w-[5rem] rounded bg-transparent text-right text-sm text-fg hover:bg-hover focus:bg-hover"
          disabled={form.busy} aria-invalid={!!form.fieldErrors[rate.id]}
          value={editing === rate.id || minor === null ? value : formatShippingRate(minor, currency)}
          onFocus={() => setEditing(rate.id)} onBlur={() => setEditing(null)}
          onChange={event => form.set(rate.id, event.target.value)} />;
      }} />)}
  </>;
}
