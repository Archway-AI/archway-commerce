"use client";

import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { unknownOutcomeMessage } from "../../../../lib/settings-write.ts";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { Field, dangerButton, inputClass, primaryButton, secondaryButton } from "../../../../components/fulfillment-ui.tsx";
import { Card, StatusBadge } from "../../../../components/ui.tsx";
import { formatMoney, moneyProblem, minorUnits } from "../../../../lib/format.ts";
import type { LocalDeliveryView, LocalDeliveryZone } from "../../../../lib/fulfillment-types.ts";
import { fallbackCountries } from "../../../../lib/customer-form-helpers.ts";
import { pastedPostcodes } from "./zone-input.ts";
import { Disclosure, SelectField, SidePanel } from "@archwayai/ui/ui";
import { LeaveGuard, requestLeave } from "../../../../components/save-bar.tsx";

const message = (res: Awaited<ReturnType<typeof callAdminApi>>) => (res.data as { userErrors?: { message: string }[] } | null)?.userErrors?.[0]?.message ?? res.error ?? "That did not work.";

/** One location: the switch, the delivery instructions and the point for radius zones, then its zones. */
export function LocalDeliveryLocation({ view, currency }: { view: LocalDeliveryView; currency: string }) {
  const router = useRouter();
  const formId = `delivery-${view.locationId}`;
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [enabled, setEnabled] = useState(view.settings.enabled);
  const [instructions, setInstructions] = useState(view.settings.instructions);
  const [coordinatesOpen, setCoordinatesOpen] = useState(false);
  const [lat, setLat] = useState(view.settings.latitude?.toString() ?? "");
  const [lng, setLng] = useState(view.settings.longitude?.toString() ?? "");
  const dirty = enabled !== view.settings.enabled || instructions !== view.settings.instructions || lat !== (view.settings.latitude?.toString() ?? "") || lng !== (view.settings.longitude?.toString() ?? "");

  async function call(name: string, path: string, method: string, body: unknown, success: string, after?: () => void) {
    setFeedback(null);
    setBusy(name);
    try {
      const res = await callAdminApi(path, { method, ...(body !== undefined ? { body } : {}) }).catch(() => null);
      if (!res) setFeedback({ kind: "error", message: unknownOutcomeMessage(false) });
      else if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok) setFeedback({ kind: "error", message: message(res) });
      else {
        setFeedback({ kind: "ok", message: success });
        after?.();
        router.refresh();
      }
    } finally {
      setBusy(null);
    }
  }

  function save(e: FormEvent) {
    e.preventDefault();
    const latitude = lat.trim() === "" ? null : Number(lat);
    const longitude = lng.trim() === "" ? null : Number(lng);
    if ((latitude !== null && !Number.isFinite(latitude)) || (longitude !== null && !Number.isFinite(longitude))) {
      setCoordinatesOpen(true);
      setFeedback({ kind: "error", message: "Latitude and longitude must be numbers." });
      return;
    }
    if ((latitude !== null && Math.abs(latitude) > 90) || (longitude !== null && Math.abs(longitude) > 180)) {
      setCoordinatesOpen(true);
      return setFeedback({ kind: "error", message: "Use latitude from −90 to 90 and longitude from −180 to 180." });
    }
    void call("settings", `/locations/${view.locationId}/local-delivery`, "PUT", { enabled, instructions, latitude, longitude }, "Local delivery settings saved.");
  }

  function close() {
    setEnabled(view.settings.enabled);
    setInstructions(view.settings.instructions);
    setLat(view.settings.latitude?.toString() ?? "");
    setLng(view.settings.longitude?.toString() ?? "");
    setAdding(false);
    setOpen(false);
  }

  return (
    <Card
      title={view.locationName}
      description="Orders delivered from this location."
      actions={<StatusBadge label={view.settings.enabled ? "Local delivery on" : "Local delivery off"} tone={view.settings.enabled ? "success" : "neutral"} />}
    >
      <button className={secondaryButton} type="button" onClick={() => setOpen(true)}>Manage delivery at {view.locationName}</button>
      {!open && <GovernedFeedback feedback={feedback} />}
      {open && <SidePanel title={adding ? "Add local delivery zone" : `Local delivery at ${view.locationName}`}
        onClose={() => { if (!busy) requestLeave(close); }}
        footer={<div className="flex w-full justify-end gap-2">
          <button type="reset" form={formId} className={secondaryButton} disabled={busy !== null}>Cancel</button>
          <button type="submit" form={formId} className={primaryButton} disabled={busy !== null || (!adding && !dirty)}>
            {adding ? busy === "zone" ? "Adding…" : "Add zone" : busy === "settings" ? "Saving…" : "Save"}
          </button>
        </div>}>
      <div className="space-y-5" data-testid="local-delivery-location">

        <GovernedFeedback feedback={feedback} />
        <div hidden={adding} className="space-y-4">
        <form id={adding ? undefined : formId} onReset={e => { e.preventDefault(); close(); }} onSubmit={save} className="space-y-3" aria-label={`Local delivery settings for ${view.locationName}`}>
          <label className="flex items-center gap-2 text-sm font-medium text-fg">
            <SharedCheckbox checked={enabled} onCheckedChange={selectedValue => setEnabled(selectedValue === true)} /> Offer local delivery
          </label>
          <Field id={`ins-${view.locationId}`} label="Instructions">
            <textarea id={`ins-${view.locationId}`} className={`${inputClass} block resize-y`} rows={instructions.includes("\n") ? 3 : 1} value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder="Ring the bell twice. Leave with the front desk." />
          </Field>
        </form>

        <div>
          {view.zones.length === 0 ? (
            <p className="text-sm text-muted">No zones yet.</p>
          ) : (
            <ul className="divide-y divide-line text-sm">
                  {view.zones.map((z) => (
                    <ZoneRow key={z.id} zone={z} currency={currency} busy={busy} onDelete={() => call(`del-${z.id}`, `/local-delivery/zones/${z.id}?expectedVersion=${z.version}`, "DELETE", undefined, `Zone ${z.name} deleted.`)} onToggle={() => call(`tog-${z.id}`, `/local-delivery/zones/${z.id}`, "PATCH", { expectedVersion: z.version, active: !z.active }, `Zone ${z.name} ${z.active ? "paused" : "resumed"}.`)} />
                  ))}
            </ul>
          )}
        </div>

        <button type="button" disabled={busy !== null} className={`${secondaryButton} w-full`} onClick={() => setAdding(true)}>Add zone</button>
        <Disclosure summary="More" className="[&>summary]:justify-center [&>summary>span]:font-medium" open={coordinatesOpen} onToggle={event => setCoordinatesOpen(event.currentTarget.open)} openOnError>
          <div className="space-y-3">
            <p className="text-sm">Radius coordinates</p>
            <Field id={`lat-${view.locationId}`} label="Latitude" hint="−90 to 90 for radius zones">
              <input id={`lat-${view.locationId}`} inputMode="decimal" className={`${inputClass} tabular-nums`} value={lat} onChange={(e) => setLat(e.target.value)} placeholder="43.6426" />
            </Field>
            <Field id={`lng-${view.locationId}`} label="Longitude" hint="−180 to 180 for radius zones">
              <input id={`lng-${view.locationId}`} inputMode="decimal" className={`${inputClass} tabular-nums`} value={lng} onChange={(e) => setLng(e.target.value)} placeholder="-79.3871" />
            </Field>
          </div>
        </Disclosure>
        </div>
        {!adding && <LeaveGuard dirty={dirty} />}
        {adding && <NewZoneForm close={() => setAdding(false)} locationDirty={dirty} locationId={view.locationId} currency={currency} call={call} />}
      </div>
      </SidePanel>}
    </Card>
  );
}

function ZoneRow({ zone: z, currency, busy, onDelete, onToggle }: { zone: LocalDeliveryZone; currency: string; busy: string | null; onDelete: () => void; onToggle: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const covers = z.kind === "radius" ? `Within ${z.radiusKm} km (${z.country})` : `${z.postcodes.length} ${z.postcodes.length === 1 ? "postcode" : "postcodes"} (${z.country}): ${z.postcodes.slice(0, 4).join(", ")}${z.postcodes.length > 4 ? "…" : ""}`;
  return (
    <li className="space-y-2 py-3 [overflow-wrap:anywhere]">
      <button type="button" className="flex w-full items-center justify-between gap-3 px-4 text-left hover:underline"
        aria-expanded={expanded} onClick={() => { setExpanded(!expanded); setConfirming(false); }}>
        <span className="text-muted">{z.name} {!z.active && <StatusBadge label="Paused" tone="neutral" />}</span>
        <span>{Number(z.priceMinor) === 0 ? "Free" : formatMoney(z.priceMinor, currency)}</span>
      </button>
      {expanded && <div className="space-y-2 px-4">
      <p className="text-xs text-muted">{covers}</p>
      <dl className="grid grid-cols-[1fr_auto] gap-1 tabular-nums">
        <dt>Minimum order</dt><dd>{z.minOrderMinor ? formatMoney(z.minOrderMinor, currency) : "None"}</dd>
      </dl>
      <div className="flex flex-wrap gap-2">
          <button type="button" className={secondaryButton} disabled={busy !== null} onClick={onToggle}>
            {z.active ? "Pause" : "Resume"}
          </button>
          {!confirming ? (
            <button type="button" className={dangerButton} onClick={() => setConfirming(true)}>
              Delete
            </button>
          ) : (
            <>
              <button type="button" className={dangerButton} disabled={busy !== null} onClick={onDelete}>
                Yes, delete
              </button>
              <button type="button" className={secondaryButton} onClick={() => setConfirming(false)}>
                Keep
              </button>
            </>
          )}
      </div>
      </div>}
    </li>
  );
}

function NewZoneForm({ close, locationId, currency, call, locationDirty }: { close: () => void; locationDirty: boolean; locationId: string; currency: string; call: (name: string, path: string, method: string, body: unknown, success: string, after?: () => void) => Promise<void> }) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"postcodes" | "radius">("postcodes");
  const [countries] = useState(() => fallbackCountries()
    .filter(({ code }) => new Intl.Locale(`en-${code}`).region === code)
    .map(({ code, name }) => ({ value: code, label: name })));
  const sign = new Intl.NumberFormat("en", { style: "currency", currency }).formatToParts(1).find(part => part.type === "currency")?.value ?? currency;
  const [country, setCountry] = useState("CA");
  const [postcodes, setPostcodes] = useState("");
  const [radius, setRadius] = useState("");
  const [price, setPrice] = useState("5");
  const [min, setMin] = useState("");
  const [error, setError] = useState<string | null>(null);

  const draft = JSON.stringify({ name, kind, country, postcodes, radius, price, min });
  const [saved, setSaved] = useState(draft);
  function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!price.trim()) return setError("Enter the delivery price. Use 0 for free delivery.");
    const problem = moneyProblem(price, currency) ?? moneyProblem(min, currency, true);
    if (problem) return setError(problem);
    const priceMinor = minorUnits(price.trim(), currency);
    const minOrderMinor = minorUnits(min.trim(), currency);
    const list = postcodes.split(/[\n,]+/).map((p) => p.trim()).filter(Boolean);
    if (!name.trim()) return setError("Give the zone a name.");
    if (priceMinor === null) return setError("Enter the delivery price, for example 5.00. Use 0 for free delivery.");
    if (minOrderMinor !== null && (!Number.isSafeInteger(minOrderMinor) || minOrderMinor < 0)) return setError("The minimum order must be an amount, or left empty.");
    if (kind === "postcodes" && list.length === 0) return setError("Add at least one postcode. End a postcode with * to cover everything that starts with it.");
    if (kind === "radius" && !(Number(radius) >= 0.1 && Number(radius) <= 1000)) return setError("Enter the radius in kilometres, from 0.1 to 1,000.");
    void call(
      "zone",
      `/locations/${locationId}/local-delivery/zones`,
      "POST",
      { name: name.trim(), kind, country: country.trim().toUpperCase(), ...(kind === "postcodes" ? { postcodes: list } : { radiusKm: Number(radius) }), priceMinor, minOrderMinor },
      `Zone ${name.trim()} added.`,
      () => { close(); setSaved(JSON.stringify({ name: "", kind, country, postcodes: "", radius: "", price, min: "" })); setName(""); setPostcodes(""); setRadius(""); setMin(""); },
    );
  }

  return (
    <form id={`delivery-${locationId}`} onReset={e => { e.preventDefault(); if (draft === saved) close(); else requestLeave(close); }} onSubmit={submit} onChange={() => setError(null)} className="space-y-4 [&_label]:text-[13px] [&_label]:leading-5" aria-label="Add a delivery zone">
      <LeaveGuard dirty={locationDirty || draft !== saved} />

      {error && <div role="alert" className="banner banner-err">{error}</div>}
      <div className="grid gap-4">
        <Field id={`zn-${locationId}`} label="Zone name">
          <input id={`zn-${locationId}`} className={inputClass} value={name} onChange={(e) => setName(e.target.value)} placeholder="Downtown" />
        </Field>
        <Field id={`zk-${locationId}`} label="Defined by">
          <SelectField id={`zk-${locationId}`} aria-label="Defined by" value={kind}
            onValueChange={value => setKind(value === "radius" ? "radius" : "postcodes")}
            options={[{ value: "postcodes", label: "Postcodes" }, { value: "radius", label: "A radius around the location" }]} />
        </Field>
        <Field id={`zc-${locationId}`} label="Country">
          <SelectField id={`zc-${locationId}`} aria-label="Country" value={country} options={countries} onValueChange={setCountry} />
        </Field>
      </div>
      {kind === "postcodes" ? (
        <Field id={`zp-${locationId}`} label="Postcodes">
          <input id={`zp-${locationId}`} className={inputClass} value={postcodes} onChange={(e) => setPostcodes(e.target.value)}
            onPaste={event => {
              const text = event.clipboardData.getData("text");
              if (!/[\r\n]/.test(text)) return;
              event.preventDefault();
              const input = event.currentTarget;
              input.setRangeText(pastedPostcodes(text), input.selectionStart ?? 0, input.selectionEnd ?? 0, "end");
              setPostcodes(input.value);
              setError(null);
            }} placeholder="M5V*, M5J 1A1" />
        </Field>
      ) : (
        <Field id={`zr-${locationId}`} label="Radius (km)" hint="0.1 to 1,000">
          <input id={`zr-${locationId}`} inputMode="decimal" className={`${inputClass} w-40`} value={radius} onChange={(e) => setRadius(e.target.value)} placeholder="5" />
        </Field>
      )}
      <div className="grid gap-4">
        <Field id={`zpr-${locationId}`} label="Price">
          <div className="flex items-center gap-1 rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 text-sm focus-within:ring-2">
            <span aria-hidden>{sign}</span>
            <input id={`zpr-${locationId}`} inputMode="decimal" className="min-w-0 flex-1 bg-transparent py-1.5 outline-none" value={price} onChange={(e) => setPrice(e.target.value)} />
          </div>
        </Field>
        <Field id={`zm-${locationId}`} label="Minimum order">
          <div className="flex items-center gap-1 rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 text-sm focus-within:ring-2">
            <span aria-hidden>{sign}</span>
            <input id={`zm-${locationId}`} inputMode="decimal" className="min-w-0 flex-1 bg-transparent py-1.5 outline-none" value={min} onChange={(e) => setMin(e.target.value)} placeholder="20.00" />
          </div>
        </Field>
      </div>
    </form>
  );
}
