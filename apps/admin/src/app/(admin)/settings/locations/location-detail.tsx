"use client";


import Link from "next/link";
import { useRef, useState } from "react";
import { Field, SaveNotice, SelectInput, TextInput, saveSettings, useSettingsForm } from "../../../../components/settings-kit.tsx";

import { NoticeBanner, Pill, SectionCard } from "../../../../components/settings-screen.tsx";
import { SaveBar } from "../../../../components/save-bar.tsx";
import { Button } from "../../../../components/ui/button.tsx";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "../../../../components/ui/dialog.tsx";
import { Switch } from "../../../../components/ui/switch.tsx";
import { BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { useSettingsWrite } from "../../../../components/use-settings-write.ts";
import type { Option } from "../../../../lib/general-form.ts";
import type { SettingsRetry } from "../../../../lib/settings-write.ts";
import { AddressFields } from "./address-fields.tsx";
import { addressFields, locationChanges, locationValues, type LocationValues } from "./location-values.ts";

export type LocationRecord = {
  id: string;
  name: string;
  address: Partial<Record<(typeof addressFields)[number], string | null>>;
  isDefault: boolean;
  active: boolean;
  fulfillsOnlineOrders: boolean;
  /** What the shop holds at this location (the engine's single read carries it). A location that holds stock moves it to another when it is deactivated. */
  stock?: { onHand: number };
};

/** The form keeps the address flat, one key per field, so the save bar can tell which field changed. */
type Values = { phone: string; name: string; fulfillsOnlineOrders: boolean } & LocationValues["address"];
const nested = (v: Values): LocationValues => ({
  name: v.name, fulfillsOnlineOrders: v.fulfillsOnlineOrders,
  address: Object.fromEntries(addressFields.map((key) => [key, v[key]])) as LocationValues["address"],
});
const flatten = (v: LocationValues): Values => ({ phone: "", name: v.name, fulfillsOnlineOrders: v.fulfillsOnlineOrders, ...v.address });

export function LocationDetailForm({ location, countries, defaultName }: { location: LocationRecord; countries: Option[]; defaultName?: string | undefined }) {
  const opened = flatten(locationValues(location));
  const form = useSettingsForm<Values>(opened, (current, changed) => {
    const patch = locationChanges(nested(current), nested(opened));
    if (changed.includes("phone") && current.phone.trim()) patch.address = { ...patch.address, phone: current.phone.trim() };
    return saveSettings(`/locations/${location.id}`, "PATCH", patch);
  });
  const v = form.values;
  const err = form.fieldErrors;
  const addressError = err.address ?? err["address.countryCode"];

  return (
    <div className="space-y-4">
      <SaveBar alwaysVisible dirty={form.dirty} saving={form.busy} onSave={form.submit} onDiscard={form.discard} action="cm.location.update" />
      <SaveNotice outcome={form.outcome} onReload={form.reload} />

      <SectionCard title="Details">
        <Field id="location-name" label="Location name" error={err.name}>
          <TextInput id="location-name" value={v.name} onChange={(x) => form.set("name", x)} error={err.name} />
        </Field>
        <AddressFields expanded idPrefix="location-address" address={nested(v).address} countries={countries} error={(key) => (key === "countryCode" ? err["address.countryCode"] ?? null : err[`address.${key}`] ?? null)}
          onChange={(key, value) => form.set(key, value)} />
        <Field id="location-phone" label="Phone" help="Leave blank to keep the current number." error={err["address.phone"]}>
          <input type="tel" id="location-phone" value={v.phone} className="w-full rounded-md border border-line-strong bg-surface px-3 py-2 text-sm" onChange={e => form.set("phone", e.target.value)} />
        </Field>
        {addressError ? <p role="alert" className="text-xs text-danger">{addressError}</p> : null}
      </SectionCard>
      <SectionCard title="Fulfillment">
        <div className="flex items-start justify-between gap-3">
          <label htmlFor="location-fulfills" className="min-w-0 cursor-pointer">
            <span className="block text-sm font-medium text-fg">Fulfills online orders</span>
            <span className="block text-[13px] text-muted">Stock here can be sold online.</span>
          </label>
          <Switch id="location-fulfills" checked={v.fulfillsOnlineOrders} onCheckedChange={(on) => form.set("fulfillsOnlineOrders", on)} />
        </div>
        <div className="flex items-center justify-between gap-3 border-t border-line pt-3 text-sm">
          <div>
            <p className="font-medium">Default location</p>
            <p className="text-[13px] text-muted">Used when no other location is chosen.</p>
          </div>
          {location.isDefault || defaultName
            ? <Pill tone="success">{location.isDefault ? "This is the default" : `${defaultName} is the default`}</Pill>
            : <span>No</span>}
        </div>
        {location.isDefault && <p className="text-xs text-muted">To deactivate this location, first make another active location the default.</p>}
      </SectionCard>


    </div>
  );
}

/**
 * Only active, non-default locations can be deactivated.
 * The page reloads after each change, so this stays mounted for every location: the answer to Make default or Activate shows here, and the
 * "Location deactivated." answer stays in its dialog until the user chooses Done.
 */
export function LocationActions({ location, targets = [] }: { location: Pick<LocationRecord, "id" | "name" | "active" | "isDefault" | "stock">; targets?: { id: string; name: string }[] }) {
  const { id, name, active, isDefault } = location;
  const onHand = location.stock?.onHand ?? 0;
  const status = useSettingsWrite();
  const retry = useRef<SettingsRetry["current"]>(null);
  const [open, setOpen] = useState(false);
  // A location that holds stock moves it to the one chosen here (the engine's locationDeactivate refuses a location that holds stock when no destination is sent).
  const hasStock = onHand > 0;
  const [destination, setDestination] = useState("");
  const { run, busy, notice } = useSettingsWrite(retry);
  const finished = notice?.kind === "ok" || notice?.kind === "pending";
  return (
    <div className="flex flex-wrap items-center justify-end gap-1.5">
      <NoticeBanner notice={status.notice} />
      {active && !isDefault && (
        <>
          <button type="button" className={BUTTON_SECONDARY} data-archway-action="cm.location.set_default" disabled={status.busy}
            onClick={() => void status.run(`/locations/${id}/make-default`, { method: "POST", body: {} }, `${name} is now your default location.`)}>Make default</button>
          <button type="button" className={BUTTON_SECONDARY} disabled={status.busy} onClick={() => setOpen(true)}>Deactivate</button>
        </>
      )}
      {!active && (
        <Button type="button" variant="secondary" data-archway-action="cm.location.activate" disabled={status.busy}
          onClick={() => void status.run(`/locations/${id}/activate`, { method: "POST", body: {} }, "Location activated.")}>Activate location</Button>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent aria-describedby={undefined} showClose={false} className="max-w-[520px]">
          <DialogHeader><DialogTitle>Deactivate {name}?</DialogTitle></DialogHeader>
          <div className="space-y-3">
            {notice && <NoticeBanner notice={notice} />}
            {!finished && <p className="text-sm text-muted">{hasStock ? "Choose where to move the stock before deactivating." : "This location will stop fulfilling orders."}</p>}
            {!finished && hasStock && (targets.length > 0 ? (
              <Field id="deactivate-destination" label="Move stock to">
                <SelectInput id="deactivate-destination" value={destination} onChange={setDestination} options={[{ value: "", label: "Choose an active location" }, ...targets.map((t) => ({ value: t.id, label: t.name }))]} />
              </Field>
            ) : <p className="text-sm text-danger">This location holds stock and no other location is active to take it. Activate another location first.</p>)}
            {!finished && hasStock && <p className="flex justify-between px-4 py-3 text-[13px] text-muted">Units in stock <span className="text-fg">{onHand.toLocaleString("en-US")}</span></p>}
          </div>
          <DialogFooter className="flex-wrap">
            {finished ? (
              // A link, not router.push: the page's save bar guards every link click, so Done asks before it drops edits that are not saved.
              <Button asChild><Link href="/settings/locations">Done</Link></Button>
            ) : (
              <>
                <Button type="button" variant="secondary" disabled={busy} onClick={() => setOpen(false)}>Cancel</Button>
                <Button type="button" variant="default" data-archway-action="cm.location.deactivate" disabled={busy || (hasStock && !targets.some(t => t.id === destination))}
                  onClick={() => void run(`/locations/${id}/deactivate`, { method: "POST", body: hasStock ? { destinationLocationId: destination } : {} }, "Location deactivated.")}>Deactivate</Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
