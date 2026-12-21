"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ContextualSaveBar } from "../../../../components/inv-ui/contextual-save-bar.tsx";
import { NoticeBanner } from "../../../../components/inv-ui/notices.tsx";
import { btn, card, input, label } from "../../../../components/inv-ui/styles.ts";
import { useInvWrite } from "../../../../components/inv-ui/use-invwrite.ts";
import { COUNTRIES, type ShopLocation } from "../../../../lib/inv/location-types.ts";
import { NativeSelect } from "../../../../components/ui/native-select.tsx";

type Fields = {
  name: string;
  countryCode: string;
  address1: string;
  address2: string;
  city: string;
  provinceCode: string;
  zip: string;
  phone: string;
  fulfillsOnlineOrders: boolean;
};

function fieldsOf(location: ShopLocation | undefined): Fields {
  const a = location?.address ?? {};
  return {
    name: location?.name ?? "",
    countryCode: a.countryCode ?? "US",
    address1: a.address1 ?? "",
    address2: a.address2 ?? "",
    city: a.city ?? "",
    provinceCode: a.provinceCode ?? "",
    zip: a.zip ?? "",
    phone: a.phone ?? "",
    fulfillsOnlineOrders: location?.fulfillsOnlineOrders ?? true,
  };
}

/** Set the name, address and online fulfillment preference. The save bar appears when the location has unsaved edits. */
export function LocationForm({ mode, location }: { mode: "create" | "edit"; location?: ShopLocation | undefined }) {
  const router = useRouter();
  const { run, busy, notice, setNotice } = useInvWrite();
  const [initial, setInitial] = useState(() => fieldsOf(location));
  const [f, setF] = useState<Fields>(initial);
  const [problem, setProblem] = useState<string | null>(null);
  const dirty = JSON.stringify(f) !== JSON.stringify(initial);
  const set = <K extends keyof Fields>(key: K, value: Fields[K]) => setF((cur) => ({ ...cur, [key]: value }));

  async function save() {
    setProblem(null);
    if (!f.name.trim()) return setProblem("Enter a name for this location.");
    const blank = (v: string) => (v.trim() === "" ? null : v.trim());
    const body = {
      name: f.name.trim(),
      address: { countryCode: f.countryCode, address1: blank(f.address1), address2: blank(f.address2), city: blank(f.city), provinceCode: blank(f.provinceCode), zip: blank(f.zip), phone: blank(f.phone) },
      fulfillsOnlineOrders: f.fulfillsOnlineOrders,
    };
    if (mode === "create") {
      const res = await run<{ location: ShopLocation }>("/locations", { method: "POST", body });
      if (res.kind === "ok") router.push("/settings/locations");
    } else if (location) {
      const res = await run<{ location: ShopLocation }>(`/locations/${location.id}`, { method: "PATCH", body }, "Location saved.");
      if (res.kind === "ok") setInitial(f);
    }
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      className="space-y-4"
    >
      {mode === "edit" && dirty && (
        <ContextualSaveBar
          message="Unsaved changes"
          busy={busy}
          onSave={() => void save()}
          onDiscard={() => {
            setF(initial);
            setProblem(null);
            setNotice(null);
          }}
        />
      )}
      <NoticeBanner notice={notice} />
      {problem && (
        <div role="alert" className="banner banner-err">
          <p className="font-medium">{problem}</p>
        </div>
      )}
      <section className={`${card} space-y-3 p-4`}>
        <h2 className="text-sm font-semibold text-fg">Details</h2>
        <div>
          <label htmlFor="loc-name" className={label}>
            Location name
          </label>
          <input id="loc-name" value={f.name} onChange={(e) => set("name", e.target.value)} className={input} maxLength={255} />
        </div>
        <div>
          <label htmlFor="loc-country" className={label}>
            Country or region
          </label>
          <NativeSelect id="loc-country" value={f.countryCode} onChange={(e) => set("countryCode", e.target.value)} className={input}>
            {COUNTRIES.map((c) => (
              <option key={c.code} value={c.code}>
                {c.name}
              </option>
            ))}
            {!COUNTRIES.some((c) => c.code === f.countryCode) ? <option value={f.countryCode}>{f.countryCode}</option> : null}
          </NativeSelect>
        </div>
        <div>
          <label htmlFor="loc-address1" className={label}>
            Address
          </label>
          <input id="loc-address1" value={f.address1} onChange={(e) => set("address1", e.target.value)} className={input} autoComplete="off" />
        </div>
        <div>
          <label htmlFor="loc-address2" className={label}>
            Apartment, suite, etc.
          </label>
          <input id="loc-address2" value={f.address2} onChange={(e) => set("address2", e.target.value)} className={input} autoComplete="off" />
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <div>
            <label htmlFor="loc-city" className={label}>
              City
            </label>
            <input id="loc-city" value={f.city} onChange={(e) => set("city", e.target.value)} className={input} autoComplete="off" />
          </div>
          <div>
            <label htmlFor="loc-province" className={label}>
              State or province
            </label>
            <input id="loc-province" value={f.provinceCode} onChange={(e) => set("provinceCode", e.target.value)} className={input} autoComplete="off" />
          </div>
          <div>
            <label htmlFor="loc-zip" className={label}>
              Postal code
            </label>
            <input id="loc-zip" value={f.zip} onChange={(e) => set("zip", e.target.value)} className={input} autoComplete="off" />
          </div>
        </div>
        <div>
          <label htmlFor="loc-phone" className={label}>
            Phone
          </label>
          <input id="loc-phone" type="tel" value={f.phone} onChange={(e) => set("phone", e.target.value)} className={input} autoComplete="off" />
        </div>
      </section>

      <section className={`${card} p-4`}>
        <h2 className="text-sm font-semibold text-fg">Fulfilment details</h2>
        <label htmlFor="loc-online" className="mt-3 flex cursor-pointer items-start gap-3">
          <input id="loc-online" type="checkbox" role="switch" checked={f.fulfillsOnlineOrders} onChange={(e) => set("fulfillsOnlineOrders", e.target.checked)} className="mt-0.5 size-4 accent-[var(--color-primary)]" />
          <span>
            <span className="block text-sm font-medium text-fg">Fulfils online orders</span>
            <span className="block text-xs text-muted">Online orders can be shipped from this location, and its stock counts as available on your store.</span>
          </span>
        </label>
      </section>

      {mode === "create" && (
        <div className="flex justify-end gap-2">
          <Link href="/settings/locations" className={btn.secondary}>
            Cancel
          </Link>
          <button type="submit" disabled={busy} className={btn.primary}>
            {busy ? "Saving…" : "Save location"}
          </button>
        </div>
      )}
    </form>
  );
}
