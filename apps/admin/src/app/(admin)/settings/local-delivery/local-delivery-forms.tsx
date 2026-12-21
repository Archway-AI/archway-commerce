"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { unknownOutcomeMessage } from "../../../../lib/settings-write.ts";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { Field, dangerButton, inputClass, primaryButton, secondaryButton } from "../../../../components/fulfillment-ui.tsx";
import { Card, StatusBadge } from "../../../../components/ui.tsx";
import { formatMoney, inputToMinor } from "../../../../lib/format.ts";
import type { LocalDeliveryView, LocalDeliveryZone } from "../../../../lib/fulfillment-types.ts";
import { NativeSelect } from "../../../../components/ui/native-select.tsx";

const message = (res: Awaited<ReturnType<typeof callAdminApi>>) => (res.data as { userErrors?: { message: string }[] } | null)?.userErrors?.[0]?.message ?? res.error ?? "That did not work.";

/** One location: the switch, the delivery instructions and the point for radius zones, then its zones. */
export function LocalDeliveryLocation({ view, currency }: { view: LocalDeliveryView; currency: string }) {
  const router = useRouter();
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [enabled, setEnabled] = useState(view.settings.enabled);
  const [instructions, setInstructions] = useState(view.settings.instructions);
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
      setFeedback({ kind: "error", message: "Latitude and longitude must be numbers." });
      return;
    }
    void call("settings", `/locations/${view.locationId}/local-delivery`, "PUT", { enabled, instructions, latitude, longitude }, "Local delivery settings saved.");
  }

  return (
    <Card
      title={view.locationName}
      description="Orders delivered from this location."
      actions={<StatusBadge label={view.settings.enabled ? "Local delivery on" : "Local delivery off"} tone={view.settings.enabled ? "success" : "neutral"} />}
    >
      <div className="space-y-5" data-testid="local-delivery-location">
        <GovernedFeedback feedback={feedback} />
        <form onSubmit={save} className="space-y-3" aria-label={`Local delivery settings for ${view.locationName}`}>
          <label className="flex items-center gap-2 text-sm font-medium text-fg">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Offer local delivery from this location
          </label>
          <Field id={`ins-${view.locationId}`} label="Delivery instructions" hint="shown on the packing slip">
            <textarea id={`ins-${view.locationId}`} className={inputClass} rows={2} value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder="Ring the bell twice. Leave with the front desk." />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field id={`lat-${view.locationId}`} label="Latitude" hint="for radius zones">
              <input id={`lat-${view.locationId}`} inputMode="decimal" className={`${inputClass} tabular-nums`} value={lat} onChange={(e) => setLat(e.target.value)} placeholder="43.6426" />
            </Field>
            <Field id={`lng-${view.locationId}`} label="Longitude" hint="for radius zones">
              <input id={`lng-${view.locationId}`} inputMode="decimal" className={`${inputClass} tabular-nums`} value={lng} onChange={(e) => setLng(e.target.value)} placeholder="-79.3871" />
            </Field>
          </div>
          <div className="flex gap-2">
            <button type="submit" className={primaryButton} disabled={!dirty || busy !== null}>
              {busy === "settings" ? "Saving…" : "Save"}
            </button>
            {dirty && (
              <button type="button" className={secondaryButton} onClick={() => { setEnabled(view.settings.enabled); setInstructions(view.settings.instructions); setLat(view.settings.latitude?.toString() ?? ""); setLng(view.settings.longitude?.toString() ?? ""); }}>
                Discard
              </button>
            )}
          </div>
        </form>

        <div className="border-t border-line pt-4">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">Delivery zones ({view.zones.length})</h3>
          {view.zones.length === 0 ? (
            <p className="text-sm text-muted">No zones yet. Add one below.</p>
          ) : (
            <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
              <table className="w-full border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-line text-xs text-muted">
                    <th className="pb-2 pr-4">Zone</th>
                    <th className="min-w-40 pb-2 pr-4">Covers</th>
                    <th className="pb-2 pr-4 text-right">Price</th>
                    <th className="pb-2 pr-4 text-right">Minimum order</th>
                    <th className="pb-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {view.zones.map((z) => (
                    <ZoneRow key={z.id} zone={z} currency={currency} busy={busy} onDelete={() => call(`del-${z.id}`, `/local-delivery/zones/${z.id}?expectedVersion=${z.version}`, "DELETE", undefined, `Zone ${z.name} deleted.`)} onToggle={() => call(`tog-${z.id}`, `/local-delivery/zones/${z.id}`, "PATCH", { expectedVersion: z.version, active: !z.active }, `Zone ${z.name} ${z.active ? "paused" : "resumed"}.`)} />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <NewZoneForm locationId={view.locationId} currency={currency} call={call} busy={busy} />
      </div>
    </Card>
  );
}

function ZoneRow({ zone: z, currency, busy, onDelete, onToggle }: { zone: LocalDeliveryZone; currency: string; busy: string | null; onDelete: () => void; onToggle: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const covers = z.kind === "radius" ? `Within ${z.radiusKm} km (${z.country})` : `${z.postcodes.length} ${z.postcodes.length === 1 ? "postcode" : "postcodes"} (${z.country}): ${z.postcodes.slice(0, 4).join(", ")}${z.postcodes.length > 4 ? "…" : ""}`;
  return (
    <tr>
      <td className="py-2.5 pr-4">
        <span className="font-medium text-fg">{z.name}</span> {!z.active && <StatusBadge label="Paused" tone="neutral" />}
      </td>
      <td className="py-2.5 pr-4 text-xs text-muted">{covers}</td>
      <td className="whitespace-nowrap py-2.5 pr-4 text-right tabular-nums">{Number(z.priceMinor) === 0 ? "Free" : formatMoney(z.priceMinor, currency)}</td>
      <td className="whitespace-nowrap py-2.5 pr-4 text-right tabular-nums">{z.minOrderMinor ? formatMoney(z.minOrderMinor, currency) : "None"}</td>
      <td className="py-2.5 text-right">
        <span className="inline-flex gap-2">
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
        </span>
      </td>
    </tr>
  );
}

function NewZoneForm({ locationId, currency, call, busy }: { locationId: string; currency: string; call: (name: string, path: string, method: string, body: unknown, success: string, after?: () => void) => Promise<void>; busy: string | null }) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"postcodes" | "radius">("postcodes");
  const [country, setCountry] = useState("CA");
  const [postcodes, setPostcodes] = useState("");
  const [radius, setRadius] = useState("");
  const [price, setPrice] = useState("5.00");
  const [min, setMin] = useState("");
  const [error, setError] = useState<string | null>(null);

  function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const priceMinor = inputToMinor(price, currency);
    const minOrderMinor = min.trim() === "" ? null : inputToMinor(min, currency);
    const list = postcodes.split(/[\n,]+/).map((p) => p.trim()).filter(Boolean);
    if (!name.trim()) return setError("Give the zone a name.");
    if (!price.trim() || !Number.isSafeInteger(priceMinor) || priceMinor < 0) return setError("Enter the delivery price, for example 5.00. Use 0 for free delivery.");
    if (minOrderMinor !== null && (!Number.isSafeInteger(minOrderMinor) || minOrderMinor < 0)) return setError("The minimum order must be an amount, or left empty.");
    if (kind === "postcodes" && list.length === 0) return setError("Add at least one postcode. End a postcode with * to cover everything that starts with it.");
    if (kind === "radius" && !(Number(radius) > 0)) return setError("Enter the radius in kilometres.");
    void call(
      "zone",
      `/locations/${locationId}/local-delivery/zones`,
      "POST",
      { name: name.trim(), kind, country: country.trim().toUpperCase(), ...(kind === "postcodes" ? { postcodes: list } : { radiusKm: Number(radius) }), priceMinor, minOrderMinor },
      `Zone ${name.trim()} added.`,
      () => { setName(""); setPostcodes(""); setRadius(""); setMin(""); },
    );
  }

  return (
    <form onSubmit={submit} className="space-y-3 border-t border-line pt-4" aria-label="Add a delivery zone">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">Add a zone</h3>
      {error && <div role="alert" className="banner banner-err">{error}</div>}
      <div className="grid gap-3 sm:grid-cols-3">
        <Field id={`zn-${locationId}`} label="Zone name">
          <input id={`zn-${locationId}`} className={inputClass} value={name} onChange={(e) => setName(e.target.value)} placeholder="Downtown" />
        </Field>
        <Field id={`zk-${locationId}`} label="Defined by">
          <NativeSelect id={`zk-${locationId}`} className={inputClass} value={kind} onChange={(e) => setKind(e.target.value as "postcodes" | "radius")}>
            <option value="postcodes">A list of postcodes</option>
            <option value="radius">A radius around the location</option>
          </NativeSelect>
        </Field>
        <Field id={`zc-${locationId}`} label="Country code">
          <input id={`zc-${locationId}`} className={`${inputClass} uppercase`} maxLength={2} value={country} onChange={(e) => setCountry(e.target.value)} />
        </Field>
      </div>
      {kind === "postcodes" ? (
        <Field id={`zp-${locationId}`} label="Postcodes" hint="one per line or comma separated; M5V* covers every code starting with M5V">
          <textarea id={`zp-${locationId}`} className={`${inputClass} font-mono`} rows={3} value={postcodes} onChange={(e) => setPostcodes(e.target.value)} placeholder={"M5V*\nM5J 1A1"} />
        </Field>
      ) : (
        <Field id={`zr-${locationId}`} label="Radius (km)">
          <input id={`zr-${locationId}`} inputMode="decimal" className={`${inputClass} w-40`} value={radius} onChange={(e) => setRadius(e.target.value)} placeholder="5" />
        </Field>
      )}
      <div className="grid gap-3 sm:grid-cols-3">
        <Field id={`zpr-${locationId}`} label={`Price (${currency})`}>
          <input id={`zpr-${locationId}`} inputMode="decimal" className={inputClass} value={price} onChange={(e) => setPrice(e.target.value)} />
        </Field>
        <Field id={`zm-${locationId}`} label="Minimum order" hint="optional">
          <input id={`zm-${locationId}`} inputMode="decimal" className={inputClass} value={min} onChange={(e) => setMin(e.target.value)} placeholder="20.00" />
        </Field>
      </div>
      <button type="submit" className={primaryButton} disabled={busy !== null}>
        {busy === "zone" ? "Adding…" : "Add zone"}
      </button>
    </form>
  );
}
