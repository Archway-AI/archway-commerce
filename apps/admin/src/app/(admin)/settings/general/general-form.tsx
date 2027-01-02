"use client";

import Link from "next/link";
import { useState } from "react";
import { CheckboxRow, Field, RadioGroup, SaveNotice, SelectInput, TextInput, saveVersioned, useHeldVersions, useSettingsForm, type SaveOutcome } from "../../../../components/settings-kit.tsx";
import { EditDialog, SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { SectionCard } from "../../../../components/settings-screen.tsx";
import { SaveBar } from "../../../../components/save-bar.tsx";
import { orderIdPreview, UNIT_SYSTEM_LABELS, WEIGHT_UNIT_LABELS } from "../../../../lib/settings-form.ts";
import { openedValues, requestBody, shopKeys, type Option, type Values as ShopValues } from "../../../../lib/general-form.ts";
import type { CheckoutSettingsResponse, ShopDetailsResponse } from "../../../../lib/settings-types.ts";

/** General displays order processing options and saves them through PATCH /checkout-settings. */
type OrderProcessing = Pick<CheckoutSettingsResponse, "autoFulfill" | "autoArchive">;
type Values = ShopValues & OrderProcessing;
const PROCESSING_KEYS = ["autoFulfill", "autoArchive"] as const satisfies readonly (keyof OrderProcessing)[];
const isProcessing = (k: keyof Values): k is keyof OrderProcessing => (PROCESSING_KEYS as readonly string[]).includes(k);

const CONTACT_KEYS = ["name", "contactEmail", "phone"] as const satisfies readonly (keyof Values)[];
const ADDRESS_KEYS = ["countryCode", "company", "address1", "address2", "city", "provinceCode", "zip"] as const satisfies readonly (keyof Values)[];
/** `before` holds the keys that had an unsaved edit when the dialog opened, with that edit. */
type Editor = { keys: readonly (keyof Values)[]; before: Partial<Values> } | null;

type GeneralOutcome = SaveOutcome & { storeDetailsSaved?: true };
type Versions = { shop: number; checkout: number | null };

/**
 * Saves the shop's own fields, then order processing. When the second is refused after the first was saved, the answer names what was saved, so
 * the save bar keeps only what is still unsaved. Each write that is done reports the version the engine answered with (`saveVersioned`).
 */
async function saveGeneral(current: Values, changed: (keyof Values)[], versions: Versions, onVersion: (which: keyof Versions, version: number) => void): Promise<GeneralOutcome> {
  const shopChanged = shopKeys(changed.filter((k) => !isProcessing(k)) as (keyof ShopValues)[]);
  const processing = changed.filter(isProcessing);
  let outcome: SaveOutcome = { kind: "saved" };
  if (shopChanged.length) {
    outcome = await saveVersioned("/shop", "PATCH", requestBody(current, shopChanged, versions.shop), "shop", onVersion);
    if (outcome.kind !== "saved" && outcome.kind !== "approval") return outcome;
  }
  if (processing.length && versions.checkout !== null) {
    const body = { ...Object.fromEntries(processing.map((k) => [k, current[k]])), expectedVersion: versions.checkout };
    const result = await saveVersioned("/checkout-settings", "PATCH", body, "checkout", onVersion);
    if (shopChanged.length && outcome.kind === "saved" && result.kind !== "saved") {
      return result.kind === "error" ? { ...result, applied: shopChanged } : { ...result, storeDetailsSaved: true };
    }
    if (result.kind !== "saved") return result;
  }
  return outcome;
}

export function addressLine(v: Pick<Values, "company" | "address1" | "address2" | "city" | "provinceCode" | "zip">, country: string): string {
  return [v.company, v.address1, v.address2, [v.city, v.provinceCode, v.zip].filter(Boolean).join(" "), country].map((p) => p.trim()).filter(Boolean).join(", ");
}

export function GeneralForm({ shop, checkout, zones, countries }: { shop: ShopDetailsResponse; checkout: CheckoutSettingsResponse | null; zones: Option[]; countries: Option[] }) {
  const opened: Values = { ...openedValues(shop), autoFulfill: checkout?.autoFulfill ?? "NONE", autoArchive: checkout?.autoArchive ?? false };
  const { held, onVersion } = useHeldVersions<Versions>({ shop: shop.version, checkout: checkout?.version ?? null });
  const form = useSettingsForm<Values>(opened, (current, changed) => saveGeneral(current, changed, held, onVersion));
  const outcome: GeneralOutcome | null = form.outcome;
  const v = form.values;
  const err = form.fieldErrors;
  const [editor, setEditor] = useState<Editor>(null);
  const open = (keys: readonly (keyof Values)[]) => setEditor({ keys, before: Object.fromEntries(keys.filter((k) => form.changed.includes(k)).map((k) => [k, v[k]])) as Partial<Values> });
  // Cancel puts back what the person had typed before the dialog opened. A key with no unsaved edit goes back to what the form holds as saved now, not
  // to the value it showed at open: a refresh may have landed meanwhile with another tab's change, and putting the old value back would be an edit.
  const cancel = () => {
    if (editor) for (const k of editor.keys) form.set(k, (k in editor.before ? editor.before[k] : form.base[k]) as Values[typeof k]);
    setEditor(null);
  };
  const editing = (keys: readonly (keyof Values)[]) => editor?.keys === keys;
  const countryName = countries.find((c) => c.value === v.countryCode && c.value !== "")?.label ?? "";
  const address = addressLine(v, countryName);
  const contactError = err.name ?? err.contactEmail;
  const addressError = err.address ?? err["address.countryCode"];

  return (
    <div className="space-y-4">
      <SaveBar dirty={form.dirty} saving={form.busy} onSave={form.submit} onDiscard={form.discard} action="cm.shop.update" />
      {!form.busy && outcome?.storeDetailsSaved && (
        <p role="status" className="banner banner-warn">
          Your store details were saved. {outcome.kind === "approval" ? "Order processing still needs approval." : "Review the conflict in order processing."}
        </p>
      )}
      {outcome?.kind === "error" && outcome.applied?.length ? (
        <div role="alert" className="banner banner-warn space-y-1">
          <p className="font-medium">Your store details were saved.</p>
          <p className="font-medium">Order processing</p>
          <p>{outcome.message}</p>
          {form.dirty && <p>Discard resets this form. It cannot undo changes already saved by the store.</p>}
        </div>
      ) : <SaveNotice outcome={form.outcome} onReload={form.reload} />}
      <fieldset aria-label="General settings" className="min-w-0 space-y-4">
        <SectionCard title="Store contact details" description="Customers see your store name in emails and at checkout.">
          <SummaryList>
            <SummaryRow label={v.name || "Store name"} value={[v.contactEmail, v.phone].filter(Boolean).join(" · ") || "No email or phone"} onClick={() => open(CONTACT_KEYS)} />
            <SummaryRow label="Store address" value={address || "No address"} onClick={() => open(ADDRESS_KEYS)} />
          </SummaryList>
          {contactError || addressError ? <p role="alert" className="text-xs text-danger">{contactError ?? addressError}</p> : null}
        </SectionCard>

        <EditDialog open={editing(CONTACT_KEYS)} title="Edit profile" onCancel={cancel} onDone={() => setEditor(null)}>
          <Field id="shop-name" label="Store name" error={err.name}>
            <TextInput id="shop-name" value={v.name} onChange={(x) => form.set("name", x)} error={err.name} />
          </Field>
          <Field id="shop-contact-email" label="Store email" help="We use this address to contact you about your store." error={err.contactEmail}>
            <TextInput id="shop-contact-email" type="email" value={v.contactEmail} onChange={(x) => form.set("contactEmail", x)} error={err.contactEmail} />
          </Field>
          <Field id="shop-phone" label="Store phone">
            <TextInput id="shop-phone" type="tel" value={v.phone} onChange={(x) => form.set("phone", x)} />
          </Field>
        </EditDialog>

        <EditDialog open={editing(ADDRESS_KEYS)} title="Edit address" description="This address appears on your invoices and in the emails you send." onCancel={cancel} onDone={() => setEditor(null)} wide>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="shop-company" label="Legal business name">
              <TextInput id="shop-company" value={v.company} onChange={(x) => form.set("company", x)} />
            </Field>
            <Field id="shop-country" label="Country/region" error={err["address.countryCode"] ?? err.address}>
              <SelectInput id="shop-country" value={v.countryCode} onChange={(x) => form.set("countryCode", x)} options={countries} />
            </Field>
            <Field id="shop-address1" label="Address">
              <TextInput id="shop-address1" value={v.address1} onChange={(x) => form.set("address1", x)} />
            </Field>
            <Field id="shop-address2" label="Apartment, suite, etc.">
              <TextInput id="shop-address2" value={v.address2} onChange={(x) => form.set("address2", x)} />
            </Field>
            <Field id="shop-city" label="City">
              <TextInput id="shop-city" value={v.city} onChange={(x) => form.set("city", x)} />
            </Field>
            <Field id="shop-province" label="State/province">
              <TextInput id="shop-province" value={v.provinceCode} onChange={(x) => form.set("provinceCode", x)} />
            </Field>
            <Field id="shop-zip" label="Postal code">
              <TextInput id="shop-zip" value={v.zip} onChange={(x) => form.set("zip", x)} />
            </Field>
          </div>
        </EditDialog>

        <SectionCard title="Store defaults">
          <SummaryList>
            <SummaryRow label="Currency display" value={<>Your store sells in {shop.currencyCode}. How prices are written is set in <Link href="/markets" className="font-medium text-fg underline underline-offset-4">Markets</Link>.</>} aside={shop.currencyCode} />
          </SummaryList>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="shop-unit-system" label="Unit system">
              <SelectInput id="shop-unit-system" value={v.unitSystem} onChange={(x) => form.set("unitSystem", x as Values["unitSystem"])} options={Object.entries(UNIT_SYSTEM_LABELS).map(([value, label]) => ({ value, label }))} />
            </Field>
            <Field id="shop-weight-unit" label="Default weight unit">
              <SelectInput id="shop-weight-unit" value={v.weightUnit} onChange={(x) => form.set("weightUnit", x as Values["weightUnit"])} options={Object.entries(WEIGHT_UNIT_LABELS).map(([value, label]) => ({ value, label }))} />
            </Field>
          </div>
          <Field id="shop-timezone" label="Time zone" help="Sets the time for when orders and analytics are recorded" error={err.ianaTimezone}>
            <SelectInput id="shop-timezone" value={v.ianaTimezone} onChange={(x) => form.set("ianaTimezone", x)} options={zones} />
          </Field>
        </SectionCard>

        <SectionCard title="Order ID format" description="Shown on the order page, customer pages, and customer order notifications to identify order">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="shop-order-prefix" label="Prefix" error={err.orderNumberFormatPrefix}>
              <TextInput id="shop-order-prefix" value={v.orderNumberFormatPrefix} onChange={(x) => form.set("orderNumberFormatPrefix", x)} error={err.orderNumberFormatPrefix} />
            </Field>
            <Field id="shop-order-suffix" label="Suffix" error={err.orderNumberFormatSuffix}>
              <TextInput id="shop-order-suffix" value={v.orderNumberFormatSuffix} onChange={(x) => form.set("orderNumberFormatSuffix", x)} error={err.orderNumberFormatSuffix} />
            </Field>
          </div>
          <p className="text-xs text-muted">
            Your order ID will appear as {[1001, 1002, 1003].map((n) => orderIdPreview(v.orderNumberFormatPrefix, v.orderNumberFormatSuffix, n)).join(", ")}, ...
          </p>
        </SectionCard>

        {checkout ? (
          <SectionCard title="Order processing" info="What happens to an order once it is paid, and once it is fulfilled and paid.">
            <RadioGroup
              name="auto-fulfill"
              legend="After an order has been paid"
              value={v.autoFulfill}
              onChange={(x) => form.set("autoFulfill", x)}
              options={[
                { value: "ALL", label: "Automatically fulfill the order's line items", help: "Stock leaves your location as soon as the order is paid. Customers get no shipping email for these fulfillments." },
                { value: "GIFT_CARDS", label: "Automatically fulfill only the gift cards of the order" },
                { value: "NONE", label: "Don't fulfill any of the order's line items automatically" },
              ]}
            />
            <fieldset className="space-y-2.5">
              <legend className="mb-1 text-xs font-medium text-fg">After an order has been fulfilled and paid, or when all items have been refunded</legend>
              <CheckboxRow id="auto-archive" checked={v.autoArchive} onChange={(x) => form.set("autoArchive", x)} label="Automatically archive the order" help="The order will be removed from your list of open orders." />
            </fieldset>
          </SectionCard>
        ) : (
          <div role="alert" className="banner banner-err">We could not load the order processing settings.</div>
        )}
      </fieldset>
    </div>
  );
}
