"use client";

import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import { useId, useRef, useState } from "react";
import { Field, inputClass, NoticeBanner } from "../../../../components/settings-screen.tsx";
import { Button } from "../../../../components/ui/button.tsx";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "../../../../components/ui/dialog.tsx";
import { useSettingsWrite } from "../../../../components/use-settings-write.ts";
import { countryOptions } from "../../../../lib/general-form.ts";
import { fieldError, type SettingsRetry } from "../../../../lib/settings-write.ts";
import { AddressFields } from "./address-fields.tsx";
import { locationValues } from "./location-values.ts";
import { locationCreatePayload } from "./locations-filter.ts";

/** The Add location dialog creates a record immediately. Each location has its own page for edits. */
export function LocationEditor({ defaultCountry = "" }: { defaultCountry?: string } = {}) {
  const [open, setOpen] = useState(false);
  const retry = useRef<SettingsRetry["current"]>(null);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button type="button" variant="secondary" className="min-h-11">Add location</Button></DialogTrigger>
      {open && <AddLocationForm retry={retry} defaultCountry={defaultCountry} close={() => setOpen(false)} />}
    </Dialog>
  );
}

function AddLocationForm({ retry, defaultCountry, close }: { retry: SettingsRetry; defaultCountry: string; close: () => void }) {
  const [values, setValues] = useState(() => {
    const initial = locationValues();
    if (defaultCountry) initial.address.countryCode = defaultCountry;
    return initial;
  });
  const [countries] = useState(() => countryOptions(defaultCountry));
  const { run, busy, notice, errors } = useSettingsWrite(retry);
  const prefix = useId();
  const finished = notice?.kind === "ok" || notice?.kind === "pending";
  const body = locationCreatePayload(values);

  return (
    <DialogContent aria-describedby={undefined} className="max-w-2xl">
      <DialogHeader><DialogTitle>Add location</DialogTitle></DialogHeader>
      <form noValidate onSubmit={(event) => {
        event.preventDefault();
        if (busy || finished) return;
        void run("/locations", { method: "POST", body }, "Location added.");
      }}>
        <div className="space-y-3">
          {notice && <NoticeBanner notice={notice} />}
          {!finished && (
            <fieldset disabled={busy} className="space-y-3">
              <Field label="Location name" htmlFor={`${prefix}-name`} error={fieldError(errors, "name")}>
                <input className={inputClass} id={`${prefix}-name`} value={values.name} required maxLength={255} onChange={(e) => setValues({ ...values, name: e.target.value })} />
              </Field>
              <AddressFields
                idPrefix={prefix}
                address={values.address}
                countries={countries}
                error={(key) => fieldError(errors, key) ?? (key === "countryCode" ? fieldError(errors, "address") : null)}
                onChange={(key, value) => setValues({ ...values, address: { ...values.address, [key]: value } })}
              />
              <label className="flex min-h-11 items-center gap-2 text-sm">
                <SharedCheckbox checked={values.fulfillsOnlineOrders} onCheckedChange={selectedValue => setValues({ ...values, fulfillsOnlineOrders: selectedValue === true })} />
                Fulfill online orders from this location
              </label>
            </fieldset>
          )}
        </div>
        <DialogFooter className="flex-wrap">
          {finished ? <Button type="button" onClick={close}>Done</Button> : (
            <>
              <Button type="button" variant="secondary" disabled={busy} onClick={close}>Cancel</Button>
              <Button type="submit" data-archway-action="cm.location.create" disabled={busy || !Object.keys(body).length}>Save</Button>
            </>
          )}
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
