"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { Field, inputClass, NoticeBanner } from "../../../../../../components/settings-screen.tsx";
import { Button } from "../../../../../../components/ui/button.tsx";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "../../../../../../components/ui/dialog.tsx";
import { useSettingsWrite } from "../../../../../../components/use-settings-write.ts";
import type { SettingsRetry } from "../../../../../../lib/settings-write.ts";
import { validateZoneInput, type ExistingZoneSummary } from "../../shipping-validation.ts";

/** Creates a shipping zone bound to a custom shipping profile (`profileId`). */
export function CreateProfileZoneButton({
  profileId,
  existingZones = [],
}: {
  profileId: string;
  existingZones?: readonly ExistingZoneSummary[] | undefined;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant="secondary" className="min-h-9" onClick={() => setOpen(true)}>
        Create zone
      </Button>
      {open && <ProfileZoneDialog open onOpenChange={setOpen} profileId={profileId} existingZones={existingZones} />}
    </>
  );
}

function ProfileZoneDialog({
  open,
  onOpenChange,
  profileId,
  existingZones,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  profileId: string;
  existingZones: readonly ExistingZoneSummary[];
}) {
  const retry = useRef<SettingsRetry["current"]>(null);
  const { run, busy, notice } = useSettingsWrite(retry);
  const id = useId();
  const [name, setName] = useState("");
  const [countries, setCountries] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const pending = notice?.kind === "pending";

  function submit() {
    const check = validateZoneInput({
      name,
      rawCountries: countries,
      active: true,
      existingZones,
    });
    if (!check.ok) return setProblem(check.error);
    setProblem(null);
    void run("/shipping/zones", {
      method: "POST",
      body: { name: check.name, countries: check.countries, active: true, profileId },
    }).then((r) => {
      if (r.kind === "ok") onOpenChange(false);
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>Create shipping zone</DialogTitle>
        </DialogHeader>
        <form onSubmit={(e: FormEvent) => { e.preventDefault(); if (!busy && !pending) submit(); }}>
          <div className="space-y-3 p-4">
            {notice && <NoticeBanner notice={notice} />}
            {!pending && (
              <>
                <Field label="Zone name" htmlFor={`${id}-name`}>
                  <input
                    id={`${id}-name`}
                    className={inputClass}
                    value={name}
                    maxLength={255}
                    placeholder="North America"
                    onChange={(e) => setName(e.target.value)}
                  />
                </Field>
                <Field
                  label="Countries"
                  htmlFor={`${id}-countries`}
                  hint="Two-letter country codes separated by commas, such as US, CA. Use * for the rest of the world."
                >
                  <input
                    id={`${id}-countries`}
                    className={`${inputClass} font-mono uppercase`}
                    value={countries}
                    placeholder="US, CA"
                    onChange={(e) => setCountries(e.target.value)}
                  />
                </Field>
                {problem ? <p role="alert" className="text-xs text-danger">{problem}</p> : null}
              </>
            )}
          </div>
          <DialogFooter className="flex-wrap">
            {pending ? (
              <Button type="button" onClick={() => onOpenChange(false)}>Done</Button>
            ) : (
              <>
                <Button type="button" variant="secondary" disabled={busy} onClick={() => onOpenChange(false)}>Cancel</Button>
                <Button type="submit" data-archway-action="cm.shipping_zone.create" disabled={busy}>
                  {busy ? "Saving…" : "Create zone"}
                </Button>
              </>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
