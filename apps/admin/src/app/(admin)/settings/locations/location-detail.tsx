"use client";

import { MoreHorizontal } from "lucide-react";
import Link from "next/link";
import { useRef, useState } from "react";
import { Field, SaveNotice, SelectInput, TextInput, saveSettings, useSettingsForm } from "../../../../components/settings-kit.tsx";
import { EditDialog, SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { NoticeBanner, SectionCard } from "../../../../components/settings-screen.tsx";
import { SaveBar } from "../../../../components/save-bar.tsx";
import { Button } from "../../../../components/ui/button.tsx";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "../../../../components/ui/dialog.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../../components/ui/dropdown-menu.tsx";
import { Switch } from "../../../../components/ui/switch.tsx";
import { BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { useSettingsWrite } from "../../../../components/use-settings-write.ts";
import type { Option } from "../../../../lib/general-form.ts";
import type { SettingsRetry } from "../../../../lib/settings-write.ts";
import { AddressFields } from "./address-fields.tsx";
import { addressFields, addressLine, locationChanges, locationValues, type LocationValues } from "./location-values.ts";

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
type Values = { name: string; fulfillsOnlineOrders: boolean } & LocationValues["address"];
const nested = (v: Values): LocationValues => ({
  name: v.name, fulfillsOnlineOrders: v.fulfillsOnlineOrders,
  address: Object.fromEntries(addressFields.map((key) => [key, v[key]])) as LocationValues["address"],
});
const flatten = (v: LocationValues): Values => ({ name: v.name, fulfillsOnlineOrders: v.fulfillsOnlineOrders, ...v.address });

export function LocationDetailForm({ location, countries }: { location: LocationRecord; countries: Option[] }) {
  const opened = flatten(locationValues(location));
  const form = useSettingsForm<Values>(opened, (current) =>
    saveSettings(`/locations/${location.id}`, "PATCH", locationChanges(nested(current), nested(opened))));
  const v = form.values;
  const err = form.fieldErrors;
  const [editing, setEditing] = useState<Values | null>(null);
  const countryName = countries.find((c) => c.value === v.countryCode && c.value !== "")?.label ?? "";
  const cancel = () => {
    if (editing) for (const key of addressFields) form.set(key, editing[key]);
    setEditing(null);
  };
  const addressError = err.address ?? err["address.countryCode"];

  return (
    <div className="space-y-4">
      <SaveBar dirty={form.dirty} saving={form.busy} onSave={form.submit} onDiscard={form.discard} action="cm.location.update" />
      <SaveNotice outcome={form.outcome} onReload={form.reload} />

      <SectionCard>
        <Field id="location-name" label="Name" error={err.name}>
          <TextInput id="location-name" value={v.name} onChange={(x) => form.set("name", x)} error={err.name} />
        </Field>
        <SummaryList>
          <SummaryRow label="Address" value={addressLine(v, countryName) || "No address"} onClick={() => setEditing(v)} />
        </SummaryList>
        {addressError ? <p role="alert" className="text-xs text-danger">{addressError}</p> : null}
        <div className="flex items-start justify-between gap-3">
          <label htmlFor="location-fulfills" className="min-w-0 cursor-pointer">
            <span className="block text-sm font-medium text-fg">Fulfill online orders from this location</span>
            <span className="block text-xs text-muted">Use inventory at this location to fulfill online orders</span>
          </label>
          <Switch id="location-fulfills" checked={v.fulfillsOnlineOrders} onCheckedChange={(on) => form.set("fulfillsOnlineOrders", on)} />
        </div>
      </SectionCard>

      <EditDialog open={editing !== null} title="Edit address" onCancel={cancel} onDone={() => setEditing(null)} wide>
        <AddressFields idPrefix="location-address" address={nested(v).address} countries={countries} error={(key) => (key === "countryCode" ? err["address.countryCode"] ?? null : err[`address.${key}`] ?? null)}
          onChange={(key, value) => form.set(key, value)} />
      </EditDialog>
    </div>
  );
}

/**
 * The page's status actions. An active location that is not the default: "More actions" with Make default and Deactivate location.
 * An inactive location: Activate location. The default location has none (the engine refuses to deactivate it; another location is made default instead).
 * The page reloads after each change, so this stays mounted for every location: the answer to Make default or Activate shows here, and the
 * "Location deactivated." answer stays in its dialog until the user chooses Done.
 */
export function LocationActions({ location, targets = [], targetsUnavailable = false }: {
  location: Pick<LocationRecord, "id" | "name" | "active" | "isDefault" | "stock">;
  targets?: { id: string; name: string }[];
  targetsUnavailable?: boolean;
}) {
  const { id, name, active, isDefault } = location;
  const onHand = location.stock?.onHand ?? 0;
  const status = useSettingsWrite();
  const retry = useRef<SettingsRetry["current"]>(null);
  const [open, setOpen] = useState(false);
  // A location that holds stock moves it to the one chosen here (the engine's locationDeactivate refuses a location that holds stock when no destination is sent).
  const hasStock = onHand > 0;
  const [preselected] = useState(targets[0]?.id);
  // The destination that the open dialog showed or the person picked. null: none yet. "": it left the list, so only the person can pick again.
  const [chosen, setChosen] = useState<string | null>(null);
  const listed = (targetId: string | null | undefined) => targets.find((t) => t.id === targetId)?.id;
  // Send only a destination that is in the list on screen. A refresh can keep this component mounted while its list fails or changes.
  const destination = (chosen === null ? listed(preselected) ?? targets[0]?.id : listed(chosen)) ?? "";
  // A failed read says nothing about the chosen destination, so only a good list can take the choice away.
  if (!targetsUnavailable && (chosen === null ? open && hasStock && destination !== "" : chosen !== destination)) setChosen(destination);
  const { run, busy, notice } = useSettingsWrite(retry);
  const finished = notice?.kind === "ok" || notice?.kind === "pending";
  return (
    <div className="flex flex-wrap items-center justify-end gap-1.5">
      <NoticeBanner notice={status.notice} />
      {active && !isDefault && (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <button type="button" className={BUTTON_SECONDARY}>More actions <MoreHorizontal className="size-3.5" aria-hidden /></button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem data-archway-action="cm.location.set_default" disabled={status.busy}
              onSelect={() => void status.run(`/locations/${id}/make-default`, { method: "POST", body: {} }, `${name} is now your default location.`)}>Make default</DropdownMenuItem>
            <DropdownMenuItem destructive onSelect={() => setOpen(true)}>Deactivate location</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {!active && (
        <Button type="button" variant="secondary" data-archway-action="cm.location.activate" disabled={status.busy}
          onClick={() => void status.run(`/locations/${id}/activate`, { method: "POST", body: {} }, "Location activated.")}>Activate location</Button>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent aria-describedby={undefined}>
          <DialogHeader><DialogTitle>Deactivate location</DialogTitle></DialogHeader>
          <div className="space-y-3 p-4">
            {notice && <NoticeBanner notice={notice} />}
            {!finished && <p className="text-sm">Deactivate {name}? This location will stop fulfilling orders.</p>}
            {!finished && hasStock && (targets.length > 0 ? (
              <Field id="deactivate-destination" label={`Move its ${onHand.toLocaleString("en-US")} units on hand to`}
                error={destination ? undefined : "The location chosen before became unavailable."}>
                <SelectInput id="deactivate-destination" value={destination} onChange={setChosen}
                  options={[...(destination ? [] : [{ value: "", label: "Select a location" }]), ...targets.map((t) => ({ value: t.id, label: t.name }))]} />
              </Field>
            ) : (
              <p className="text-sm text-danger">
                {targetsUnavailable
                  ? "Could not load transfer destinations. Check for unsaved edits before refreshing this page."
                  : "This location holds stock and no other location is active to take it. Activate another location first."}
              </p>
            ))}
          </div>
          <DialogFooter className="flex-wrap">
            {finished ? (
              // A link, not router.push: the page's save bar guards every link click, so Done asks before it drops edits that are not saved.
              <Button asChild><Link href="/settings/locations">Done</Link></Button>
            ) : (
              <>
                <Button type="button" variant="secondary" disabled={busy} onClick={() => setOpen(false)}>Cancel</Button>
                <Button type="button" variant="destructive" data-archway-action="cm.location.deactivate" disabled={busy || (hasStock && !destination)}
                  onClick={() => void run(`/locations/${id}/deactivate`, { method: "POST", body: hasStock ? { destinationLocationId: destination } : {} }, "Location deactivated.")}>Deactivate</Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
