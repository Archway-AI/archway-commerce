"use client";

import { useRef, useState } from "react";
import { Button, Dialog, DialogContent, DialogTitle, DialogDescription, DialogFooter } from "@archwayai/ui/ui";
import { SettingsMore } from "../settings-menu.tsx";
import { TriangleAlert } from "lucide-react";
import Link from "next/link";

import { CheckboxRow, Field, RadioGroup, SaveNotice, SelectInput, TextInput, usePartSave, useHeldVersions, useSettingsForm } from "../../../../components/settings-kit.tsx";

import { SectionCard } from "../../../../components/settings-screen.tsx";
import { TitleSlot } from "../../../../components/frame-page.tsx";
import { LeaveGuard, SaveBar } from "../../../../components/save-bar.tsx";
import { orderIdPreview, UNIT_SYSTEM_LABELS, WEIGHT_UNIT_LABELS } from "../../../../lib/settings-form.ts";
import { openedValues, requestBody, shopKeys, type Option, type Values as ShopValues } from "../../../../lib/general-form.ts";
import type { CheckoutSettingsResponse, ShopDetailsResponse } from "../../../../lib/settings-types.ts";

/** General displays order processing options and saves them through PATCH /checkout-settings. */
type OrderProcessing = Pick<CheckoutSettingsResponse, "autoFulfill" | "autoArchive">;
type Values = ShopValues & OrderProcessing;
const PROCESSING_KEYS = ["autoFulfill", "autoArchive"] as const satisfies readonly (keyof OrderProcessing)[];
const isProcessing = (k: keyof Values): k is keyof OrderProcessing => (PROCESSING_KEYS as readonly string[]).includes(k);

type Versions = { shop: number; checkout: number | null };

export function addressLine(v: Pick<Values, "company" | "address1" | "address2" | "city" | "provinceCode" | "zip">, country: string): string {
  return [v.company, v.address1, v.address2, [v.city, v.provinceCode, v.zip].filter(Boolean).join(" "), country].map((p) => p.trim()).filter(Boolean).join(", ");
}

export function GeneralForm({ shop, checkout, zones, countries }: { shop: ShopDetailsResponse; checkout: CheckoutSettingsResponse | null; zones: Option[]; countries: Option[] }) {
  const opened: Values = { ...openedValues(shop), autoFulfill: checkout?.autoFulfill ?? "NONE", autoArchive: checkout?.autoArchive ?? false };
  const { held, onVersion } = useHeldVersions<Versions>({ shop: shop.version, checkout: checkout?.version ?? null });
  const save = usePartSave();
  const [ownerOnly, setOwnerOnly] = useState(false);
  const form = useSettingsForm<Values>(opened, async (current, changed) => {
    const details = shopKeys(changed.filter(k => !isProcessing(k)) as (keyof ShopValues)[]);
    const processing = changed.filter(isProcessing);
    const outcome = await save([
      { label: "Store details", keys: details, path: "/shop", body: requestBody(current, details, held.shop),
        version: next => onVersion("shop", next) },
      { label: "Order processing", keys: processing, path: "/checkout-settings",
        body: { ...Object.fromEntries(processing.map(k => [k, current[k]])), expectedVersion: held.checkout },
        version: next => onVersion("checkout", next) },
    ]);
    if (outcome.kind === "error" && outcome.code === "owner_required") setOwnerOnly(true);
    return outcome;
  });
  const opener = useRef<HTMLButtonElement>(null);
  const [editing, setEditing] = useState<"profile" | "address" | null>(null);
  const [draft, setDraft] = useState<Partial<Values>>({});
  function edit(key: keyof Values, value: string) {
    if (editing) setDraft(old => ({ ...old, [key]: value }));
    else form.set(key, value);
  }
  function close(done = false) {
    if (done) for (const key of Object.keys(draft) as (keyof Values)[]) form.set(key, draft[key]!);
    setDraft({});
    setEditing(null);
  }
  const v = { ...form.values, ...draft };
  const err = form.fieldErrors;
  const profile = (
    <>
        <Field id="shop-name" label="Store name" help="Customers see it in emails and at checkout." error={err.name}>
          <TextInput id="shop-name" value={v.name} onChange={(x) => edit("name", x)} error={err.name} />
        </Field>
        <div className={editing === "profile" ? "grid gap-3" : "grid gap-3 sm:grid-cols-2"}>
        <Field id="shop-contact-email" label="Store email" error={err.contactEmail}>
          <TextInput id="shop-contact-email" type="email" value={v.contactEmail} onChange={(x) => edit("contactEmail", x)} error={err.contactEmail} />
        </Field>
        <Field id="shop-phone" label="Store phone">
          <TextInput id="shop-phone" type="tel" value={v.phone} onChange={(x) => edit("phone", x)} />
        </Field>
        </div>
    </>
  );
  const address = (
        <div className={editing === "address" ? "grid gap-3" : "grid gap-4 sm:grid-cols-2"}>
          <Field id="shop-company" label="Legal business name">
            <TextInput id="shop-company" value={v.company} onChange={(x) => edit("company", x)} />
          </Field>
          <Field id="shop-country" label="Country or region" error={err["address.countryCode"] ?? err.address}>
            <SelectInput id="shop-country" value={v.countryCode} onChange={(x) => edit("countryCode", x)} options={countries} />
          </Field>
          <div className="col-span-full">
            <Field id="shop-address1" label="Address">
              <TextInput id="shop-address1" value={v.address1} onChange={(x) => edit("address1", x)} />
            </Field>
          </div>
          <div className="col-span-full grid grid-cols-2 gap-3 empty:hidden">
          {(editing === "address" || form.base.address2 || v.address2 || err["address.address2"]) && (
              <Field id="shop-address2" label="Apartment, suite, etc." error={err["address.address2"]}>
                <TextInput id="shop-address2" value={v.address2} onChange={(x) => edit("address2", x)} />
              </Field>
          )}
          {(editing === "address" || form.base.provinceCode || v.provinceCode || err["address.provinceCode"]) && (
            <Field id="shop-province" label="State/province" error={err["address.provinceCode"]}>
              <TextInput id="shop-province" value={v.provinceCode} onChange={(x) => edit("provinceCode", x)} />
            </Field>
          )}
          </div>
          <div className="col-span-full grid grid-cols-2 gap-3">
            <Field id="shop-city" label="City">
              <TextInput id="shop-city" value={v.city} onChange={(x) => edit("city", x)} />
            </Field>
            <Field id="shop-zip" label="Postal code">
              <TextInput id="shop-zip" value={v.zip} onChange={(x) => edit("zip", x)} />
            </Field>
          </div>
        </div>
  );

  return (
    <div className="space-y-5">
      {ownerOnly ? <>
        <LeaveGuard dirty={form.dirty || Object.keys(draft).length > 0} />
        <TitleSlot><Button variant="secondary" disabled>Save</Button></TitleSlot>
      </> : <SaveBar alwaysVisible guard={Object.keys(draft).length > 0}
        disabled={!!editing} dirty={form.dirty} saving={form.busy}
        onSave={form.submit} onDiscard={form.discard} action="cm.shop.update" />}
      {ownerOnly ? (
        <div role="alert" className="flex items-start gap-2.5 rounded-lg border border-line bg-surface-subtle px-4 py-3 text-sm">
          <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <strong className="font-medium">Only the owner can change these settings</strong>
            <span className="text-[13px] text-muted">You can still view General and open the settings in the menu.</span>
            {form.outcome?.parts && form.outcome.parts.length > 1 && <p>{form.outcome.parts.join(". ")}.</p>}
          </div>
        </div>
      ) : <SaveNotice outcome={form.outcome} onReload={form.reload} />}

      {editing && (
        <Dialog open onOpenChange={open => { if (!open) close(); }}>
          <DialogContent className="max-w-[30rem]" onCloseAutoFocus={event => {
            event.preventDefault();
            opener.current?.focus();
          }}>
            <DialogTitle>{editing === "profile" ? "Edit store profile" : "Edit store address"}</DialogTitle>
            <DialogDescription className="mt-2">
              {editing === "profile" ? "This information appears in emails and at checkout." : "This address is used on invoices and in email."} Save on General to apply changes.
            </DialogDescription>
            <div className="mt-3 space-y-3 [&_input]:min-h-9">{editing === "profile" ? profile : address}</div>
            <DialogFooter>
              <Button size="sm" variant="secondary" onClick={() => close()}>Cancel</Button>
              <Button size="sm" variant="primary" onClick={() => close(true)}>Done</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      <fieldset disabled={ownerOnly} className="min-w-0 space-y-5 [&_input:not([type=radio])]:min-h-9 [&_legend]:text-sm
        disabled:[&_input]:opacity-60 disabled:[&_button]:opacity-60 disabled:[&_label]:cursor-default">
        <SectionCard title="Store contact details">
          {editing !== "profile" && profile}
        </SectionCard>

        <SectionCard title="Store address">
          {editing !== "address" && address}
        </SectionCard>

        <SectionCard title="Store defaults">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="shop-unit-system" label="Unit system">
              <SelectInput id="shop-unit-system" value={v.unitSystem} onChange={(x) => form.set("unitSystem", x as Values["unitSystem"])} options={Object.entries(UNIT_SYSTEM_LABELS).map(([value, label]) => ({ value, label: label.split(" ")[0] ?? label }))} />
            </Field>
            <Field id="shop-weight-unit" label="Default weight unit">
              <SelectInput id="shop-weight-unit" value={v.weightUnit} onChange={(x) => form.set("weightUnit", x as Values["weightUnit"])} options={Object.entries(WEIGHT_UNIT_LABELS).map(([value, label]) => ({ value, label: label.split(" ")[0] ?? label }))} />
            </Field>
          </div>
          <Field id="shop-timezone" label="Time zone" help="Sets when orders and reports are recorded." error={err.ianaTimezone}>
            <SelectInput id="shop-timezone" value={v.ianaTimezone} onChange={(x) => form.set("ianaTimezone", x)} options={zones} />
          </Field>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="shop-order-prefix" label="Order number prefix" error={err.orderNumberFormatPrefix}>
              <TextInput id="shop-order-prefix" value={v.orderNumberFormatPrefix} onChange={(x) => form.set("orderNumberFormatPrefix", x)} error={err.orderNumberFormatPrefix} />
            </Field>
            <Field id="shop-order-suffix" label="Suffix" error={err.orderNumberFormatSuffix}>
              <TextInput id="shop-order-suffix" value={v.orderNumberFormatSuffix} onChange={(x) => form.set("orderNumberFormatSuffix", x)} error={err.orderNumberFormatSuffix} />
            </Field>
          </div>
          <p className="text-xs text-muted">
            Your order ID will appear as {[1001, 1002, 1003].map((n) => orderIdPreview(v.orderNumberFormatPrefix, v.orderNumberFormatSuffix, n)).join(", ")}, …
          </p>
          <p className="flex justify-between text-[13px] text-muted">Currency is set in each market <Link className="font-medium text-fg underline" href="/markets">Markets</Link></p>
        </SectionCard>

        {checkout ? (
          <SectionCard title="Order processing">
            <RadioGroup
              name="auto-fulfill"
              legend="After an order is paid"
              value={v.autoFulfill}
              onChange={(x) => form.set("autoFulfill", x)}
              options={[
                { value: "ALL", label: "Fulfill the order", help: "Stock leaves your location as soon as the order is paid. Customers get no shipping email for these fulfillments." },
                { value: "GIFT_CARDS", label: "Fulfill only the gift cards" },
                { value: "NONE", label: "Do not fulfill anything" },
              ]}
            />
            <CheckboxRow id="auto-archive" checked={v.autoArchive} onChange={(x) => form.set("autoArchive", x)}
              label="Archive the order when it is fulfilled and paid, or fully refunded" />
          </SectionCard>
        ) : (
          <div role="alert" className="banner banner-err">We could not load the order processing settings.</div>
        )}
      </fieldset>
      <SettingsMore>
        <div className="flex flex-wrap items-center gap-2 py-2 text-sm">
          {!ownerOnly && <>
            <Button size="sm" variant="secondary" disabled={form.busy} onClick={event => { opener.current = event.currentTarget; setEditing("profile"); }}>Edit profile</Button>
            <Button size="sm" variant="secondary" disabled={form.busy} onClick={event => { opener.current = event.currentTarget; setEditing("address"); }}>Edit address</Button>
          </>}
          {ownerOnly && form.dirty && <Button size="sm" variant="secondary" onClick={form.discard}>Discard</Button>}
          <Link className="underline" href="/settings/custom-data/metafields/shop">Metafields</Link>
        </div>
      </SettingsMore>
    </div>
  );
}
