// The General settings form as data: what the page opens with, and the PATCH /shop body for what changed. Kept out of the component so a test can reach it.
import type { ShopAddress, ShopDetailsResponse } from "./settings-types.ts";

export type Values = {
  name: string; contactEmail: string; ianaTimezone: string;
  company: string; address1: string; address2: string; city: string; provinceCode: string; zip: string; countryCode: string; phone: string;
  unitSystem: ShopDetailsResponse["unitSystem"]; weightUnit: ShopDetailsResponse["weightUnit"];
  moneyFormat: string; moneyWithCurrencyFormat: string; moneyInEmailsFormat: string; moneyWithCurrencyInEmailsFormat: string;
  orderNumberFormatPrefix: string; orderNumberFormatSuffix: string;
  /** Who customer emails come from. They live in the shop settings, not on the shop (PATCH /settings). */
  senderName: string; senderAddress: string;
};

const ADDRESS_KEYS = ["company", "address1", "address2", "city", "provinceCode", "zip", "countryCode", "phone"] as const;
export const FORMAT_KEYS = ["moneyFormat", "moneyWithCurrencyFormat", "moneyInEmailsFormat", "moneyWithCurrencyInEmailsFormat"] as const;

export function openedValues(s: ShopDetailsResponse, sender: { senderName?: string; senderAddress?: string } = {}): Values {
  const a: ShopAddress = s.address ?? {};
  return {
    name: s.name, contactEmail: s.contactEmail ?? "", ianaTimezone: s.ianaTimezone ?? "",
    company: a.company ?? "", address1: a.address1 ?? "", address2: a.address2 ?? "", city: a.city ?? "", provinceCode: a.provinceCode ?? "", zip: a.zip ?? "", countryCode: a.countryCode ?? "", phone: a.phone ?? "",
    unitSystem: s.unitSystem, weightUnit: s.weightUnit, ...s.currencyFormats,
    orderNumberFormatPrefix: s.orderNumberFormatPrefix, orderNumberFormatSuffix: s.orderNumberFormatSuffix,
    senderName: sender.senderName ?? "", senderAddress: sender.senderAddress ?? "",
  };
}

/** The request body for what changed. The address is sent whole (the engine replaces it); empty fields are left out. */
export function requestBody(current: Values, changed: (keyof Values)[], version: number) {
  const body: Record<string, unknown> = { expectedVersion: version };
  const has = (k: keyof Values) => changed.includes(k);
  if (has("name")) body.name = current.name;
  if (has("contactEmail")) body.contactEmail = current.contactEmail.trim() === "" ? null : current.contactEmail;
  if (has("ianaTimezone") && current.ianaTimezone) body.ianaTimezone = current.ianaTimezone;
  if (ADDRESS_KEYS.some(has)) {
    const entries = ADDRESS_KEYS.map((k) => [k, current[k].trim()] as const).filter(([, v]) => v !== "");
    body.address = entries.length ? Object.fromEntries(entries) : null;
  }
  if (has("unitSystem")) body.unitSystem = current.unitSystem;
  if (has("weightUnit")) body.weightUnit = current.weightUnit;
  const formats = FORMAT_KEYS.filter(has);
  // An emptied format other than the first goes back to being derived from it (the engine reads null as that).
  if (formats.length) body.currencyFormats = Object.fromEntries(formats.map((k) => [k, k !== "moneyFormat" && current[k].trim() === "" ? null : current[k]]));
  if (has("orderNumberFormatPrefix")) body.orderNumberFormatPrefix = current.orderNumberFormatPrefix;
  if (has("orderNumberFormatSuffix")) body.orderNumberFormatSuffix = current.orderNumberFormatSuffix;
  return body;
}


export type Option = { value: string; label: string };

/** Country names are made on the server and handed to the form: the server's and the browser's lists differ, and a different list fails hydration. */
export function countryOptions(current: string): Option[] {
  const names = new Intl.DisplayNames(["en"], { type: "region" });
  const out: Option[] = [];
  for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) {
    const code = String.fromCharCode(a, b);
    const name = names.of(code);
    if (name && name !== code) out.push({ value: code, label: name });
  }
  out.sort((x, y) => x.label.localeCompare(y.label));
  if (current && !out.some((o) => o.value === current)) out.push({ value: current, label: current });
  return [{ value: "", label: "Choose a country or region" }, ...out];
}

/** The IANA time zones, with the shop's own first in the list when this runtime does not know it. */
export function timeZoneOptions(current: string | null): Option[] {
  const all = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  const list = current && !all.includes(current) ? [current, ...all] : all;
  return [...(current ? [] : [{ value: "", label: "Choose a time zone" }]), ...list.map((z) => ({ value: z, label: z.replace(/_/g, " ") }))];
}

export const SENDER_KEYS = ["senderName", "senderAddress"] as const;

/** The PATCH /settings body for the sender fields that changed, or null when none did. The engine keeps a setting once it is set: it takes no empty value. */
export function senderBody(current: Pick<Values, (typeof SENDER_KEYS)[number]>, changed: readonly PropertyKey[]): { email: Record<string, string> } | null {
  const email = Object.fromEntries(SENDER_KEYS.filter((k) => changed.includes(k) && current[k].trim() !== "").map((k) => [k, current[k].trim()]));
  return Object.keys(email).length ? { email } : null;
}

/** The field errors for a sender name or address that was cleared: the engine keeps a setting once it is set, so an empty value is refused here, not dropped. */
export function senderProblems(current: Pick<Values, (typeof SENDER_KEYS)[number]>, changed: readonly PropertyKey[]): Record<string, string> {
  const out: Record<string, string> = {};
  if (changed.includes("senderName") && current.senderName.trim() === "") out["email.senderName"] = "Enter a sender name.";
  if (changed.includes("senderAddress") && current.senderAddress.trim() === "") out["email.senderAddress"] = "Enter a sender email.";
  return out;
}

/** The keys of a change that go to PATCH /shop. */
export const shopKeys = (changed: (keyof Values)[]) => changed.filter((k) => !(SENDER_KEYS as readonly string[]).includes(k));
