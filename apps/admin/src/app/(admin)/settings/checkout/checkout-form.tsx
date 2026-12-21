"use client";

import Link from "next/link";
import { CheckboxRow, Field, SaveNotice, SelectInput, TextInput, saveSettings, saveVersioned, useHeldVersions, useSettingsForm, type SaveOutcome } from "../../../../components/settings-kit.tsx";
import { SectionCard } from "../../../../components/settings-screen.tsx";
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
async function saveCheckout(current: Values, changed: (keyof Values)[], versions: Versions, onVersion: (which: keyof Versions, version: number) => void): Promise<SaveOutcome> {
  const results: SaveOutcome[] = [];
  const kept: string[] = [];
  const step = async (keys: (keyof Values)[], run: () => Promise<SaveOutcome>) => {
    const result = await run();
    results.push(result);
    if (result.kind === "saved" || result.kind === "approval") kept.push(...keys);
    return result.kind === "saved" || result.kind === "approval";
  };
  let ok = true;
  const checkoutKeys = changed.filter(checkoutKey);
  const tippingKeys = changed.filter(key => key.startsWith("tipping"));
  if (tippingKeys.length) {
    ok = await step(tippingKeys, () => saveSettings("/settings", "PATCH", tippingPatch(current, tippingKeys)));
  }
  if (ok && checkoutKeys.length) {
    ok = await step(checkoutKeys, () => saveVersioned("/checkout-settings", "PATCH", checkoutPatch(current, checkoutKeys, versions.checkout), "checkout", onVersion));
  }
  if (ok && changed.includes("customerAccounts") && current.customerAccounts && versions.accounts !== null) {
    await step(["customerAccounts"], () => saveVersioned("/customer-account/settings", "PATCH", { customerAccounts: current.customerAccounts, expectedVersion: versions.accounts }, "accounts", onVersion));
  }
  const failed = results.find((r) => r.kind === "error" || r.kind === "conflict");
  if (failed?.kind === "error") return kept.length ? { ...failed, applied: kept } : failed;
  if (failed) return failed;
  return results.find((r) => r.kind === "approval") ?? { kind: "saved" };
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
  const form = useSettingsForm<Values>(opened, (current, changed) => saveCheckout(current, changed, held, onVersion));
  // Unticking goes back to what the form holds as saved, unless that is REQUIRED (then it is OPTIONAL): ticking and unticking from DISABLED is no edit.
  const saved = form.base.customerAccounts;
  const untick: Accounts = saved === "REQUIRED" || saved === null ? "OPTIONAL" : saved;
  const v = form.values;
  const actions = v.orderActions;
  return (
    <div className="space-y-4">
      <SaveBar gutter="settings" dirty={form.dirty} saving={form.busy} onSave={form.submit} onDiscard={form.discard} action="cm.checkout.settings_update" />
      <SaveNotice outcome={form.outcome} onReload={form.reload} />

      <SectionCard title="Checkout design" description="Edit colors, layout, content blocks and email notes."
        actions={<Button variant="secondary" asChild><Link href="/settings/checkout/theme">Customize</Link></Button>} />

      <SectionCard title="Customer contact method">
        {v.contactMethod && (
          <Field id="checkout-contact" label="Preferred contact method" help="Checkout still requires an email for receipts and sign-in. This preference does not enable phone-only checkout.">
            <SelectInput id="checkout-contact" value={v.contactMethod}
              options={[{ value: "EMAIL", label: "Email" }, { value: "PHONE_OR_EMAIL", label: "Phone number or email" }]}
              onChange={(value) => form.set("contactMethod", value === "EMAIL" ? "EMAIL" : "PHONE_OR_EMAIL")} />
          </Field>
        )}
        {accounts ? (
          <CheckboxRow
            id="require-sign-in"
            checked={v.customerAccounts === "REQUIRED"}
            onChange={(x) => form.set("customerAccounts", x ? "REQUIRED" : untick)}
            label="Require customers to sign in to their account before checkout"
            help={accounts.customerAccounts === "DISABLED"
              ? "Customers are asked to sign in before they can check out. Customer accounts are off now; requiring sign-in turns them on."
              : "Customers who are not signed in are asked to sign in before they can check out."}
          />
        ) : (
          <div role="alert" className="banner banner-err">We could not load the sign-in setting.</div>
        )}
        <p className="text-xs text-muted">
          Manage sign-in links and methods in <Link href="/settings/customer-accounts" className="font-medium text-fg underline underline-offset-4">Customer accounts</Link>.
        </p>
      </SectionCard>

      <SectionCard title="Customer information">
        <div className="grid gap-3 sm:grid-cols-2">
          {v.fullNameRequirement && (
            <Field id="checkout-name" label="Full name">
              <SelectInput id="checkout-name" value={v.fullNameRequirement}
                options={[{ value: "FIRST_AND_LAST", label: "Require first and last name" }, { value: "LAST_ONLY", label: "Require last name only" }]}
                onChange={(value) => form.set("fullNameRequirement", value === "LAST_ONLY" ? "LAST_ONLY" : "FIRST_AND_LAST")} />
            </Field>
          )}
          {([["companyField", "Company name"], ["addressLine2Field", "Apartment, suite, etc."], ["shippingPhone", "Shipping address phone number"]] as const).map(([key, label]) => {
            const id = key === "shippingPhone" ? "checkout-shipping-phone" : `checkout-${key}`;
            return v[key] && (
              <Field key={key} id={id} label={label}>
                <SelectInput id={id} value={v[key]} options={fieldOptions} onChange={(value) => form.set(key, value as Values["shippingPhone"])} />
              </Field>
            );
          })}
        </div>
        <p className="text-xs text-muted">Manage address autocomplete in <Link className="underline underline-offset-4" href="/settings/archway/payment-provider">Payment provider credentials</Link>.</p>
      </SectionCard>

      <SectionCard title="Marketing opt-in" description="Email marketing is unchecked by default outside the countries you list. Customers can change their choice.">
        {v.emailMarketingPreselectCountries !== undefined && (
          <Field id="checkout-countries" label="Preselect email marketing in these countries" help="Use two-letter country codes separated by commas. Leave blank for none." error={form.fieldErrors.emailMarketingPreselectCountries}>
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
          <CheckboxRow id="checkout-sms" label="Show a text message opt-in at checkout" help="This preference does not send messages or enable an SMS campaign." checked={v.smsMarketingMode === "CHECKOUT_ONLY"}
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
          {([["buyAgain", "Buy again"], ["return", "Request a return"], ["cancel", "Cancel order"]] as const).map(([key, label]) => (
            <CheckboxRow key={key} id={`checkout-${key}`} label={label} checked={actions[key]}
              onChange={(checked) => form.set("orderActions", { ...actions, [key]: checked })} />
          ))}
        </SectionCard>
      )}
      {v.tippingEnabled === undefined ? (
        <div role="alert" className="banner banner-err">We could not load tipping settings.</div>
      ) : (
        <SectionCard title="Tipping" description="Tips are optional. Percentages apply to merchandise after discounts, before shipping and taxes.">
          <CheckboxRow id="checkout-tip" label="Allow customers to add a tip" checked={v.tippingEnabled} onChange={(checked) => form.set("tippingEnabled", checked)} />
          {v.tippingEnabled && <>
            <Field id="tip-presets" label="Suggested tips (%)" help="Enter up to four different percentages from 0.01 to 50, separated by commas." error={form.fieldErrors["checkout.tippingPresets"]}>
              <TextInput id="tip-presets" value={v.tippingPresets ?? ""} onChange={value => form.set("tippingPresets", value)} error={form.fieldErrors["checkout.tippingPresets"]} />
            </Field>
            <Field id="tip-label" label="Heading (optional)" error={form.fieldErrors["checkout.tippingLabel"]}>
              <TextInput id="tip-label" value={v.tippingLabel ?? ""} onChange={value => form.set("tippingLabel", value)} error={form.fieldErrors["checkout.tippingLabel"]} />
            </Field>
            <CheckboxRow id="tip-custom" label="Allow a custom tip" checked={!!v.tippingCustomEnabled} onChange={checked => form.set("tippingCustomEnabled", checked)} />
            {v.tippingCustomEnabled && (
              <Field id="tip-cap" label="Maximum custom tip (%)" help="Enter a percentage from 0.01 to 50." error={form.fieldErrors["checkout.tippingMaxBps"]}>
                <TextInput id="tip-cap" value={v.tippingMaxBps ?? ""} onChange={value => form.set("tippingMaxBps", value)} error={form.fieldErrors["checkout.tippingMaxBps"]} />
              </Field>
            )}
          </>}
        </SectionCard>
      )}
      {v.addToCartLimitEnabled !== undefined && (
        <SectionCard title="Cart">
          <CheckboxRow id="checkout-limit" label="Limit the quantity customers can add to their cart" checked={v.addToCartLimitEnabled}
            onChange={(checked) => form.set("addToCartLimitEnabled", checked)} />
        </SectionCard>
      )}
    </div>
  );
}
