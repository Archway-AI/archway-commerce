"use client";

import { Disclosure, RadioGroup, Switch } from "@archwayai/ui/ui";
import { TriangleAlert } from "lucide-react";
import { expandDetails } from "../../../../components/expand-details.ts";
import Link from "next/link";
import { CheckboxRow, Field, SaveNotice, SelectInput, TextInput, usePartSave, useHeldVersions, useSettingsForm } from "../../../../components/settings-kit.tsx";
import { Pill, SectionCard, secondaryButton } from "../../../../components/settings-screen.tsx";
import { SaveBar } from "../../../../components/save-bar.tsx";
import { Button } from "../../../../components/ui/button.tsx";
import type { CheckoutSettingsResponse, CustomerAccountSettingsResponse, SettingsPageView } from "../../../../lib/settings-types.ts";

// General displays order processing options (autoFulfill, autoArchive), but checkout settings store them.
// The sign-in checkbox saves to customerAccounts under Customer accounts. Keep the full value
// so the form detects a refresh from DISABLED to OPTIONAL even though both leave the box unchecked.
// A null value means the setting failed to load.
type Accounts = CustomerAccountSettingsResponse["customerAccounts"];
type Values = Omit<CheckoutSettingsResponse, "autoFulfill" | "autoArchive" | "version" | "emailMarketingPreselectCountries"> & {
  emailMarketingPreselectCountries?: string;
  customerAccounts: Accounts | null;
  tippingPresets?: string;
  tippingCustomEnabled?: boolean;
  tippingMaxBps?: string;
  tippingLabel?: string;
};
const fieldOptions = [
  { value: "DONT_INCLUDE", label: "Don't include" },
  { value: "OPTIONAL", label: "Optional" },
  { value: "REQUIRED", label: "Required" },
];
type Versions = { checkout: number; accounts: number | null };

function basisPoints(input: string) {
  const match = /^(\d{1,2})(?:\.(\d{1,2}))?$/.exec(input.trim());
  return match ? Number(match[1] + (match[2] ?? "").padEnd(2, "0")) : 0;
}

export function tipPresetError(text: string) {
  const values = text.split(",").map(basisPoints);
  if (values.length > 4 || new Set(values).size !== values.length || values.some(value => value < 1 || value > 5000)) {
    return "Use up to four different percentages from 0.01 to 50.";
  }
}

const percentage = (bps: string) => bps.padStart(3, "0").replace(/(\d{2})$/, ".$1").replace(/\.?0+$/, "");
const checkoutKey = (key: keyof Values) => key !== "customerAccounts" && !key.startsWith("tipping");

export function tippingPatch(current: Values, changed: (keyof Values)[]) {
  const checkout: Record<string, unknown> = {};
  for (const key of changed) {
    if (key === "tippingPresets") checkout[key] = current.tippingPresets?.split(",").map(basisPoints);
    else if (key === "tippingMaxBps") checkout[key] = basisPoints(current.tippingMaxBps ?? "");
    else if (key === "tippingLabel") checkout[key] = current.tippingLabel?.trim() || null;
    else if (key === "tippingEnabled" || key === "tippingCustomEnabled") checkout[key] = current[key];
  }
  return { checkout };
}

export function checkoutPatch(current: Values, changed: (keyof Values)[], expectedVersion: number) {
  const patch: Record<string, unknown> = Object.fromEntries(changed.filter(checkoutKey).map((key) => [key, current[key]]));
  if (typeof patch.emailMarketingPreselectCountries === "string") {
    const codes = patch.emailMarketingPreselectCountries.toUpperCase().split(/[,\s]+/).filter(Boolean);
    patch.emailMarketingPreselectCountries = [...new Set(codes)].sort();
  }
  return { ...patch, expectedVersion };
}
export function CheckoutForm({ settings, accounts, tipping }: { settings: CheckoutSettingsResponse; tipping: SettingsPageView["settings"] | null; accounts: CustomerAccountSettingsResponse | null }) {
  const { version, emailMarketingPreselectCountries, ...preferences } = settings;
  // The legacy preference was informational. Only shop settings authorize collecting tips.
  delete preferences.tippingEnabled;
  const opened: Values = {
    ...(tipping && {
      tippingEnabled: tipping["checkout.tippingEnabled"] === "true",
      tippingPresets: (tipping["checkout.tippingPresets"] ?? "500,1000,1500").split(",").map(percentage).join(", "),
      tippingCustomEnabled: tipping["checkout.tippingCustomEnabled"] !== "false",
      tippingMaxBps: percentage(tipping["checkout.tippingMaxBps"] ?? "5000"),
      tippingLabel: tipping["checkout.tippingLabel"] ?? "",
    }),
    ...preferences, customerAccounts: accounts?.customerAccounts ?? null,
    ...(emailMarketingPreselectCountries ? { emailMarketingPreselectCountries: emailMarketingPreselectCountries.join(", ") } : {}),
  };
  const { held, onVersion } = useHeldVersions<Versions>({ checkout: version, accounts: accounts?.version ?? null });
  const save = usePartSave();
  const form = useSettingsForm<Values>(opened, (current, changed) => save([
    { label: "Tipping", keys: changed.filter(key => key.startsWith("tipping")), path: "/settings", body: tippingPatch(current, changed) },
    { label: "Checkout", keys: changed.filter(checkoutKey), path: "/checkout-settings",
      body: checkoutPatch(current, changed, held.checkout), version: next => onVersion("checkout", next) },
    { label: "Sign-in", keys: changed.filter(key => key === "customerAccounts"), path: "/customer-account/settings",
      body: { customerAccounts: current.customerAccounts, expectedVersion: held.accounts }, version: next => onVersion("accounts", next) },
  ]));
  // Unticking goes back to what the form holds as saved, unless that is REQUIRED (then it is OPTIONAL): ticking and unticking from DISABLED is no edit.
  const saved = form.base.customerAccounts;
  const untick: Accounts = saved === "REQUIRED" || saved === null ? "OPTIONAL" : saved;
  const v = form.values;
  const actions = v.orderActions;
  const presetError = form.changed.includes("tippingPresets") ? tipPresetError(v.tippingPresets ?? "") : undefined;
  const tipError = presetError ?? form.fieldErrors["checkout.tippingPresets"];
  const tipFailure = form.outcome?.kind === "error" && form.outcome.parts?.some(part => part === "Tipping refused" || part === "Tipping unconfirmed");
  const remaining = form.outcome?.parts?.filter(part => !part.startsWith("Sign-in ") && !part.startsWith("Tipping ")) ?? [];
  function sectionStatus(label: string) {
    const part = form.outcome?.parts?.find(text => text.startsWith(label + " "));
    if (!part) return null;
    if (part === "Sign-in saved") return <div role="status"><Pill tone="success">Account settings saved</Pill></div>;
    if (tipFailure && label === "Tipping" && form.outcome?.kind === "error") return (
      <div role="alert" className="flex items-start gap-2 rounded-lg border border-line bg-hover p-3 text-sm">
        <TriangleAlert aria-hidden className="mt-1 size-4 shrink-0 text-warning" />
        <div className="flex-1">
          <strong className="font-medium">{part === "Tipping refused" ? "Tipping changes could not be saved" : "Tipping changes could not be confirmed"}</strong>
          <p className="text-xs text-muted">{form.outcome.message.replace("Retry the same change:", "Try again with the same change and")}</p>
        </div>
        <button type="button" className={secondaryButton} disabled={form.busy || !form.dirty} onClick={form.submit}>Try again</button>
      </div>
    );
    return <p role="status" className={part.endsWith(" saved") ? "text-sm" : "text-sm font-medium text-warning"}>{part}</p>;
  }
  return (
    <div className="space-y-4">
      <SaveBar gutter="settings" alwaysVisible disabled={!!presetError} dirty={form.dirty} saving={form.busy} onSave={form.submit} onDiscard={form.discard} action="cm.checkout.settings_update" />
      {tipFailure ? (remaining.length > 0 && <p role="status" className="text-sm">{remaining.join(" · ")}</p>)
        : <SaveNotice outcome={form.outcome ? { ...form.outcome, parts: remaining } : null} onReload={form.reload} />}

      <SectionCard title="Checkout design" className="[&>div:last-child:empty]:hidden" description="Colors, layout, content blocks and email notes. Saved changes apply immediately."
        actions={<Button variant="secondary" asChild><Link href="/settings/checkout/theme">Customize</Link></Button>} />

      <SectionCard title="Customer contact method" className="[&>div:last-child]:flex [&>div:last-child]:flex-col [&>div:last-child]:gap-2.5 [&>div:last-child]:space-y-0">
        {v.contactMethod && (
          <>
            <RadioGroup legend={<span className="sr-only">Preferred contact method</span>} name="checkout-contact" value={v.contactMethod}
              options={[{ value: "EMAIL", label: "Email" }, { value: "PHONE_OR_EMAIL", label: "Phone number or email" }]}
              onValueChange={value => form.set("contactMethod", value === "EMAIL" ? "EMAIL" : "PHONE_OR_EMAIL")} />
            {!accounts && <p className="text-xs text-muted">Email is still required for receipts and sign-in.</p>}
          </>
        )}
        {accounts ? (
          <CheckboxRow
            id="require-sign-in"
            checked={v.customerAccounts === "REQUIRED"}
            onChange={(x) => form.set("customerAccounts", x ? "REQUIRED" : untick)}
            label="Require customers to sign in before checkout"
            help={accounts.customerAccounts === "DISABLED"
              ? "This turns off guest checkout and turns on customer accounts. Email is still required."
              : "This turns off guest checkout. Email is still required."}
          />
        ) : (
          <div role="alert" className="banner banner-err">We could not load the sign-in setting.</div>
        )}
        {sectionStatus("Sign-in")}
      </SectionCard>

      <SectionCard title="Customer information">
        <div className="grid gap-3">
          {v.fullNameRequirement && (
            <Field id="checkout-name" label="Full name">
              <SelectInput id="checkout-name" value={v.fullNameRequirement}
                options={[{ value: "FIRST_AND_LAST", label: "Require first and last name" }, { value: "LAST_ONLY", label: "Require last name only" }]}
                onChange={(value) => form.set("fullNameRequirement", value === "LAST_ONLY" ? "LAST_ONLY" : "FIRST_AND_LAST")} />
            </Field>
          )}
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          {v.companyField && <Field id="checkout-companyField" label="Company name">
            <SelectInput id="checkout-companyField" value={v.companyField} options={fieldOptions} onChange={value => form.set("companyField", value as Values["companyField"])} />
          </Field>}
          {v.shippingPhone && <Field id="checkout-shipping-phone" label="Shipping address phone number">
            <SelectInput id="checkout-shipping-phone" value={v.shippingPhone} options={fieldOptions} onChange={(value) => form.set("shippingPhone", value as Values["shippingPhone"])} />
          </Field>}
        </div>
      </SectionCard>

      <SectionCard title="Marketing" description="Email marketing is unchecked by default outside the countries you list. Customers can change their choice.">
        {v.emailMarketingPreselectCountries !== undefined && (
          <Field id="checkout-countries" label="Preselect email marketing in these countries" help="Two letter country codes, separated by commas. Leave empty for none." error={form.fieldErrors.emailMarketingPreselectCountries}>
            <TextInput id="checkout-countries" value={v.emailMarketingPreselectCountries} placeholder="US, AU" error={form.fieldErrors.emailMarketingPreselectCountries}
              onChange={(value) => form.set("emailMarketingPreselectCountries", value)} />
          </Field>
        )}
        {v.emailMarketingLabel !== undefined && (
          <Field id="checkout-email" label="Email checkbox label" error={form.fieldErrors.emailMarketingLabel}>
            <TextInput id="checkout-email" value={v.emailMarketingLabel} error={form.fieldErrors.emailMarketingLabel} onChange={(value) => form.set("emailMarketingLabel", value)} />
          </Field>
        )}
        {v.smsMarketingMode && (
          <CheckboxRow id="checkout-sms" label="Show a text message option at checkout" help="This preference does not send messages or enable an SMS campaign." checked={v.smsMarketingMode === "CHECKOUT_ONLY"}
            onChange={(checked) => form.set("smsMarketingMode", checked ? "CHECKOUT_ONLY" : "DONT_SHOW")} />
        )}
        {v.smsMarketingMode === "CHECKOUT_ONLY" && v.smsMarketingLabel !== undefined && (
          <Field id="checkout-sms-label" label="Text message checkbox label" error={form.fieldErrors.smsMarketingLabel}>
            <TextInput id="checkout-sms-label" value={v.smsMarketingLabel} error={form.fieldErrors.smsMarketingLabel} onChange={(value) => form.set("smsMarketingLabel", value)} />
          </Field>
        )}
      </SectionCard>

      {actions && (
        <SectionCard title="Order actions" description="Save preferences for the order status page. Each action also needs support from your store.">
          <div className="settings-rows divide-y divide-line">
          {([["buyAgain", "Buy again"], ["return", "Request a return"], ["cancel", "Cancel order"]] as const).map(([key, label]) => (
            <label key={key} className="flex min-h-12 items-center justify-between gap-2 px-4 text-sm font-medium">
              {label}
              <Switch id={`checkout-${key}`} checked={actions[key]}
                onCheckedChange={checked => form.set("orderActions", { ...actions, [key]: checked })} />
            </label>
          ))}
          </div>
        </SectionCard>
      )}
      {v.tippingEnabled === undefined ? (
        <div role="alert" className="banner banner-err">We could not load tipping settings.</div>
      ) : (
        <SectionCard title="Tipping and cart" className="[&_input[aria-invalid=true]]:border-danger [&_input[aria-invalid=true]]:outline-danger" description="Tips are optional. Percentages apply to merchandise after discounts, before shipping and taxes.">
          {sectionStatus("Tipping")}
          <CheckboxRow id="checkout-tip" label="Let customers add a tip" checked={v.tippingEnabled} onChange={(checked) => form.set("tippingEnabled", checked)} />
          {(v.tippingEnabled || tipError || form.fieldErrors["checkout.tippingMaxBps"]) && <>
            <Field id="tip-presets" label="Suggested tips (%)" help="Up to four, from 0.01 to 50." error={tipError}>
              <TextInput id="tip-presets" value={v.tippingPresets ?? ""} onChange={value => form.set("tippingPresets", value)} error={tipError} />
            </Field>
            <CheckboxRow id="tip-custom" label="Allow a custom tip" checked={!!v.tippingCustomEnabled} onChange={checked => form.set("tippingCustomEnabled", checked)} />
            {(v.tippingCustomEnabled || form.fieldErrors["checkout.tippingMaxBps"]) && (
              <Field id="tip-cap" label="Maximum custom tip (%)" help="Enter a percentage from 0.01 to 50." error={form.fieldErrors["checkout.tippingMaxBps"]}>
                <TextInput id="tip-cap" value={v.tippingMaxBps ?? ""} onChange={value => form.set("tippingMaxBps", value)} error={form.fieldErrors["checkout.tippingMaxBps"]} />
              </Field>
            )}
          </>}
          {v.addToCartLimitEnabled !== undefined && <CheckboxRow id="checkout-limit" label="Limit how many items a customer can add to the cart" checked={v.addToCartLimitEnabled}
            onChange={(checked) => form.set("addToCartLimitEnabled", checked)} />}
        </SectionCard>
      )}
      {v.tippingEnabled === undefined && v.addToCartLimitEnabled !== undefined && (
        <SectionCard title="Cart">
          <CheckboxRow id="checkout-limit" label="Limit how many items a customer can add to the cart" checked={v.addToCartLimitEnabled}
            onChange={(checked) => form.set("addToCartLimitEnabled", checked)} />
        </SectionCard>
      )}
      <Disclosure summary="More" openOnError ref={expandDetails(!!form.fieldErrors["checkout.tippingLabel"] || !!form.fieldErrors.addressLine2Field)}>
        <div className="space-y-3 py-3">
          {v.addressLine2Field && <Field id="checkout-addressLine2Field" label="Apartment, suite, etc." error={form.fieldErrors.addressLine2Field}>
            <SelectInput id="checkout-addressLine2Field" value={v.addressLine2Field} options={fieldOptions} onChange={value => form.set("addressLine2Field", value as Values["addressLine2Field"])} />
          </Field>}
          {(v.tippingEnabled || form.fieldErrors["checkout.tippingLabel"]) && <Field id="tip-label" label="Tip heading (optional)" error={form.fieldErrors["checkout.tippingLabel"]}>
            <TextInput id="tip-label" value={v.tippingLabel ?? ""} onChange={value => form.set("tippingLabel", value)} error={form.fieldErrors["checkout.tippingLabel"]} />
          </Field>}
          <p className="text-sm">Manage sign-in links in <Link href="/settings/customer-accounts" className="underline">Customer accounts</Link>.</p>
          <p className="text-sm">Manage address autocomplete in <Link className="underline" href="/settings/archway/payment-provider">Payment provider credentials</Link>.</p>
        </div>
      </Disclosure>
    </div>
  );
}
