import type { SettingsSection } from "../../../../../lib/settings-types.ts";
import type { PaymentProviderStatus } from "./payment-provider-panel.tsx";

export function connectionSections(sections: readonly SettingsSection[], provider: PaymentProviderStatus["routing"]["primary"]) {
  // Settlement currency belongs with the account. Checkout methods have a separate editor.
  return sections.flatMap(section => {
    const fields = section.fields.filter(field =>
      field.name.startsWith(`${provider}.`) && field.name !== "stripe.paymentMethodConfiguration");
    return fields.length ? [{ ...section, fields }] : [];
  }).sort((a, b) => Number(a.fields.some(f => f.input === "secret")) - Number(b.fields.some(f => f.input === "secret")));
}

export function emailConnection(fields: SettingsSection["fields"]) {
  const pick = (keys: string[]) => keys.flatMap(key => fields.filter(f => f.name === "email." + key));
  const main = pick(["provider", "smtpHost", "smtpPort", "smtpUser"]);
  const credentials = pick(["smtpPassword", "smtpSecurity", "resendApiKey", "resendWebhookSecret"]);
  return { main, credentials, extra: fields.filter(f => !main.includes(f) && !credentials.includes(f)) };
}

export function payoutOptions(saved: string) {
  const codes = new Set(Intl.supportedValuesOf("currency"));
  if (saved) codes.add(saved);
  return [{ value: "", label: "Store currency" }, ...Array.from(codes).sort().map(value => ({ value, label: value }))];
}

export function eventDestinations(sections: SettingsSection[]) {
  const names = ["Google Analytics 4", "TikTok Events API", "Meta Conversions API", "Segment"];
  const position = (title: string) => names.includes(title) ? names.indexOf(title) : names.length;
  return sections.toSorted((a, b) => position(a.title) - position(b.title));
}
