// Pure helpers for the customer create/edit form, the address book, the consent and tax card and the account card.
// Nothing here touches React or the network, so it is unit tested (tests/unit/customer-form-helpers.test.ts).
// The rules mirror the engine's (src/customer/profile-input.ts, src/orders/common.ts, src/customer/addresses.ts). The engine is the authority;
// these checks only save a merchant a round trip.

// ---- types of the engine's GET /customers/:id answer -----------------------------------------------------------------------------------------

export type OptInLevel = "SINGLE_OPT_IN" | "CONFIRMED_OPT_IN" | "UNKNOWN";
export type SmsState = "SUBSCRIBED" | "UNSUBSCRIBED" | "PENDING";

export type EmailConsentRecord = {
  marketingState: string;
  consentUpdatedAt?: string | null | undefined;
  source?: string | null | undefined;
};
export type SmsConsentRecord = {
  marketingState: string;
  marketingOptInLevel?: string | null | undefined;
  consentUpdatedAt?: string | null | undefined;
  source?: string | null | undefined;
};
export type AddressRecord = {
  id: string;
  firstName: string | null;
  lastName: string | null;
  company: string | null;
  address1: string | null;
  address2: string | null;
  city: string | null;
  provinceCode: string | null;
  countryCode: string | null;
  zip: string | null;
  phone: string | null;
  isDefault: boolean;
};
export type CustomerRecord = {
  id: string;
  version: number;
  email: string;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  locale: string | null;
  tags: string[];
  note: string | null;
  taxExempt: boolean;
  taxExemptions: string[];
  state: "DISABLED" | "INVITED" | "ENABLED" | "DECLINED";
  accountInvitedAt: string | null;
  verifiedEmail: boolean;
  acceptsMarketing: boolean;
  emailMarketingConsent: EmailConsentRecord;
  smsMarketingConsent: SmsConsentRecord | null;
  addresses: AddressRecord[];
  createdAt: string;
};
export type CountryOption = { code: string; name: string; provinces: readonly string[] };
export type TaxExemptionOption = { value: string; label: string };

// ---- tags ----------------------------------------------------------------------------------------------------------------------------------

/** The engine allows 250 tags per customer, each up to 40 characters with no comma (src/orders/common.ts tagList). */
export const MAX_TAGS = 250;
export const MAX_TAG_LENGTH = 40;

/** "vip, wholesale\nnew" becomes ["vip", "wholesale", "new"]. */
export function parseTagInput(raw: string): string[] {
  return raw
    .split(/[,\n]/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

/** Adds the tags typed into the chip box. A repeat (any capitalisation) is skipped. Returns the new list and a plain message when something was refused. */
export function addTags(existing: readonly string[], raw: string): { tags: string[]; error: string | null } {
  const tags = [...existing];
  const seen = new Set(tags.map((t) => t.toLowerCase()));
  let error: string | null = null;
  for (const tag of parseTagInput(raw)) {
    if (seen.has(tag.toLowerCase())) continue;
    if (tag.length > MAX_TAG_LENGTH) {
      error = `A tag can be at most ${MAX_TAG_LENGTH} characters.`;
      continue;
    }
    if (tags.length >= MAX_TAGS) {
      error = `A customer can have at most ${MAX_TAGS} tags.`;
      break;
    }
    seen.add(tag.toLowerCase());
    tags.push(tag);
  }
  return { tags, error };
}

// ---- phone and email -----------------------------------------------------------------------------------------------------------------------

const E164 = /^\+[1-9]\d{6,14}$/;
const EMAIL = /^[^\s@<>,;"()[\]\\]+@[^\s@<>,;"()[\]\\]+\.[^\s@<>,;"()[\]\\]+$/;

/** The engine's own normalisation: spaces, dashes, dots and brackets are dropped; the rest must be E.164. Null when it is not a phone number. */
export function normalizePhone(value: string): string | null {
  const compact = value.trim().replace(/[\s().-]/g, "");
  return E164.test(compact) ? compact : null;
}

/** True when two phone texts are the same number once normalised (blank and blank are the same). */
export function samePhone(a: string, b: string): boolean {
  return (normalizePhone(a) ?? a.trim()) === (normalizePhone(b) ?? b.trim());
}

export const PHONE_HINT = "Use international format, for example +14155550123.";

/** A plain message when the text cannot be saved as a phone number; null for a blank or valid number. */
export function phoneProblem(value: string): string | null {
  if (value.trim() === "") return null;
  return normalizePhone(value) === null ? PHONE_HINT : null;
}

export function emailProblem(value: string): string | null {
  const v = value.trim();
  if (!v) return "Enter an email address.";
  if (v.length > 254 || !EMAIL.test(v)) return "Enter a valid email address, for example name@example.com.";
  return null;
}

// ---- languages -----------------------------------------------------------------------------------------------------------------------------

const LOCALES: readonly (readonly [string, string])[] = [
  ["en", "English"],
  ["en-CA", "English (Canada)"],
  ["en-GB", "English (United Kingdom)"],
  ["en-AU", "English (Australia)"],
  ["fr", "French"],
  ["fr-CA", "French (Canada)"],
  ["es", "Spanish"],
  ["de", "German"],
  ["it", "Italian"],
  ["pt-BR", "Portuguese (Brazil)"],
  ["nl", "Dutch"],
  ["ja", "Japanese"],
  ["zh-CN", "Chinese (Simplified)"],
];

/** A short list of languages, plus the customer's own when it is not in the list. The first option, with an empty value, means "not set". */
export function localeOptions(current: string | null | undefined): { value: string; label: string }[] {
  const out = [{ value: "", label: "Default language" }, ...LOCALES.map(([value, label]) => ({ value, label }))];
  if (current && !out.some((o) => o.value === current)) out.push({ value: current, label: current });
  return out;
}

// ---- address -------------------------------------------------------------------------------------------------------------------------------

export type AddressFormValues = {
  countryCode: string;
  firstName: string;
  lastName: string;
  company: string;
  address1: string;
  address2: string;
  city: string;
  provinceCode: string;
  zip: string;
  phone: string;
};

export const emptyAddress = (): AddressFormValues => ({
  countryCode: "",
  firstName: "",
  lastName: "",
  company: "",
  address1: "",
  address2: "",
  city: "",
  provinceCode: "",
  zip: "",
  phone: "",
});

export function addressFromRecord(a: AddressRecord): AddressFormValues {
  return {
    countryCode: a.countryCode ?? "",
    firstName: a.firstName ?? "",
    lastName: a.lastName ?? "",
    company: a.company ?? "",
    address1: a.address1 ?? "",
    address2: a.address2 ?? "",
    city: a.city ?? "",
    provinceCode: a.provinceCode ?? "",
    zip: a.zip ?? "",
    phone: a.phone ?? "",
  };
}

const blank = (v: string): string | null => (v.trim() === "" ? null : v.trim());

/** True when the merchant typed anything beyond picking a country, so an untouched address block is not sent. */
export function addressTouched(v: AddressFormValues): boolean {
  return [v.firstName, v.lastName, v.company, v.address1, v.address2, v.city, v.provinceCode, v.zip, v.phone].some((x) => x.trim() !== "");
}

/** The countries whose province the engine requires (it has a list for them; src/customer/zones.ts). */
const PROVINCE_REQUIRED = new Set(["US", "CA", "AU"]);

/** Checks the merchant can fix before saving. `countries` gives the province list; without it US, CA and AU still need a province. */
export function validateAddress(v: AddressFormValues, countries?: readonly CountryOption[]): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!v.countryCode) errors.countryCode = "Select a country or region.";
  if (!v.address1.trim()) errors.address1 = "Enter an address.";
  if (v.countryCode && !v.provinceCode.trim()) {
    const country = countries?.find((c) => c.code === v.countryCode);
    const needs = country ? country.provinces.length > 0 : PROVINCE_REQUIRED.has(v.countryCode);
    if (needs) errors.provinceCode = "Select a province or state.";
  }
  const phone = phoneProblem(v.phone);
  if (phone) errors.phone = phone;
  return errors;
}

/** The address as the engine takes it (src/customer/depth-input.ts): `phone` and `provinceCode`, blank as null. */
export function addressBody(v: AddressFormValues) {
  return {
    firstName: blank(v.firstName),
    lastName: blank(v.lastName),
    company: blank(v.company),
    address1: blank(v.address1),
    address2: blank(v.address2),
    city: blank(v.city),
    provinceCode: blank(v.provinceCode),
    countryCode: v.countryCode.trim().toUpperCase(),
    zip: blank(v.zip),
    phone: blank(v.phone),
  };
}

/** Regions the runtime names that are not countries an address can be in. */
const NOT_COUNTRIES = new Set(["AC", "CP", "DG", "EA", "EU", "EZ", "IC", "QO", "TA", "UN", "XA", "XB", "ZZ"]);

/** Every country the runtime knows, by name, with no province lists. Used when the engine's list (GET /countries) cannot be loaded. */
export function fallbackCountries(): CountryOption[] {
  const names = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });
  const out: CountryOption[] = [];
  for (let a = 65; a <= 90; a++) {
    for (let b = 65; b <= 90; b++) {
      const code = String.fromCharCode(a, b);
      const name = NOT_COUNTRIES.has(code) ? undefined : names.of(code);
      if (name) out.push({ code, name, provinces: [] });
    }
  }
  return out.sort((x, y) => x.name.localeCompare(y.name));
}

/** The English name of a country code ("CA" is "Canada"); the code itself when the runtime does not know it. */
export function countryName(code: string | null | undefined): string {
  if (!code) return "";
  try {
    return new Intl.DisplayNames(["en"], { type: "region" }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** The lines of an address block, as a merchant reads them. No phone and no name: the caller shows those. */
export function formatAddressLines(a: Pick<AddressRecord, "address1" | "address2" | "city" | "provinceCode" | "zip" | "countryCode">): string[] {
  const place = [a.city, [a.provinceCode, a.zip].filter(Boolean).join(" ")].filter((p) => p && p.trim() !== "").join(", ");
  return [a.address1, a.address2, place, countryName(a.countryCode)].filter((l): l is string => !!l && l.trim() !== "");
}

// ---- customer form -------------------------------------------------------------------------------------------------------------------------

export type CustomerFormValues = {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  locale: string;
  emailMarketing: boolean;
  smsMarketing: boolean;
  smsOptInLevel: OptInLevel;
  note: string;
  tags: string[];
  collectTax: boolean;
  address: AddressFormValues;
};

export const emptyCustomerForm = (): CustomerFormValues => ({
  firstName: "",
  lastName: "",
  email: "",
  phone: "",
  locale: "",
  emailMarketing: false,
  smsMarketing: false,
  smsOptInLevel: "SINGLE_OPT_IN",
  note: "",
  tags: [],
  collectTax: true,
  address: emptyAddress(),
});

const OPT_IN_LEVELS: readonly OptInLevel[] = ["SINGLE_OPT_IN", "CONFIRMED_OPT_IN", "UNKNOWN"];
const asLevel = (v: string | null | undefined): OptInLevel => (OPT_IN_LEVELS as readonly string[]).includes(v ?? "") ? (v as OptInLevel) : "SINGLE_OPT_IN";

export function formFromCustomer(c: CustomerRecord): CustomerFormValues {
  return {
    firstName: c.firstName ?? "",
    lastName: c.lastName ?? "",
    email: c.email,
    phone: c.phone ?? "",
    locale: c.locale ?? "",
    emailMarketing: c.emailMarketingConsent.marketingState === "SUBSCRIBED",
    smsMarketing: c.smsMarketingConsent?.marketingState === "SUBSCRIBED",
    smsOptInLevel: asLevel(c.smsMarketingConsent?.marketingOptInLevel),
    note: c.note ?? "",
    tags: [...c.tags],
    collectTax: !c.taxExempt,
    address: emptyAddress(),
  };
}

const sameTags = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((t, i) => t === b[i]);

/** True when the form differs from what it started as. Drives the Discard and Save bar. */
export function isFormDirty(values: CustomerFormValues, initial: CustomerFormValues): boolean {
  return (
    values.firstName !== initial.firstName ||
    values.lastName !== initial.lastName ||
    values.email !== initial.email ||
    values.phone !== initial.phone ||
    values.locale !== initial.locale ||
    values.emailMarketing !== initial.emailMarketing ||
    values.smsMarketing !== initial.smsMarketing ||
    (values.smsMarketing && values.smsOptInLevel !== initial.smsOptInLevel) ||
    values.note !== initial.note ||
    !sameTags(values.tags, initial.tags) ||
    values.collectTax !== initial.collectTax ||
    (Object.keys(values.address) as (keyof AddressFormValues)[]).some((k) => values.address[k] !== initial.address[k])
  );
}

/** Checks the merchant can fix before saving. Returns a message per field name; empty when the form can be sent. */
export function validateCustomerForm(values: CustomerFormValues, countries?: readonly CountryOption[], withAddress = true): Record<string, string> {
  const errors: Record<string, string> = {};
  const email = emailProblem(values.email);
  if (email) errors.email = email;
  const phone = phoneProblem(values.phone);
  if (phone) errors.phone = phone;
  if (values.smsMarketing && normalizePhone(values.phone) === null) errors.smsMarketing = "Add a phone number in international format to turn this on.";
  if (withAddress && addressTouched(values.address)) {
    for (const [k, message] of Object.entries(validateAddress(values.address, countries))) errors[`address.${k}`] = message;
  }
  return errors;
}

/** The POST /customers body. Blank fields are left out. Email and SMS marketing are recorded only when ticked, with the source "admin". */
export function buildCreateBody(v: CustomerFormValues): Record<string, unknown> {
  const body: Record<string, unknown> = { email: v.email.trim().toLowerCase(), source: "admin", taxExempt: !v.collectTax };
  if (v.firstName.trim()) body.firstName = v.firstName.trim();
  if (v.lastName.trim()) body.lastName = v.lastName.trim();
  if (v.phone.trim()) body.phone = v.phone.trim();
  if (v.locale) body.locale = v.locale;
  if (v.note.trim()) body.note = v.note.trim();
  if (v.tags.length) body.tags = v.tags;
  if (v.emailMarketing) body.emailMarketingConsent = { marketingState: "SUBSCRIBED" };
  if (v.smsMarketing) body.smsMarketingConsent = { marketingState: "SUBSCRIBED", marketingOptInLevel: v.smsOptInLevel };
  // The engine takes the address as the first entry of `addresses` and makes it the default; it needs address1 and a country.
  if (addressTouched(v.address) && v.address.address1.trim()) body.addresses = [addressBody(v.address)];
  return body;
}

/**
 * The PATCH /customers/:id body: only what changed, plus the version the form was opened with. Null when nothing changed.
 * Consent is sent only when the box changed, because each consent decision is a record. Addresses are never sent: the address book owns them.
 */
export function buildUpdateBody(v: CustomerFormValues, initial: CustomerFormValues, expectedVersion: number): Record<string, unknown> | null {
  const body: Record<string, unknown> = {};
  const email = v.email.trim().toLowerCase();
  if (email !== initial.email.trim().toLowerCase()) body.email = email;
  if (v.firstName.trim() !== initial.firstName.trim()) body.firstName = blank(v.firstName);
  if (v.lastName.trim() !== initial.lastName.trim()) body.lastName = blank(v.lastName);
  if (v.phone.trim() !== initial.phone.trim()) body.phone = blank(v.phone);
  if (v.locale !== initial.locale) body.locale = v.locale === "" ? null : v.locale;
  if (v.note.trim() !== initial.note.trim()) body.note = blank(v.note);
  if (!sameTags(v.tags, initial.tags)) body.tags = v.tags;
  if (v.collectTax !== initial.collectTax) body.taxExempt = !v.collectTax;
  if (v.emailMarketing !== initial.emailMarketing) body.emailMarketingConsent = { marketingState: v.emailMarketing ? "SUBSCRIBED" : "UNSUBSCRIBED" };
  // The engine ends SMS consent when the phone number changes. Unticking after such a change needs no record; ticking again records consent for the new number.
  const phoneChanged = !samePhone(v.phone, initial.phone);
  const endedByPhone = phoneChanged && initial.smsMarketing;
  const smsChanged = v.smsMarketing !== initial.smsMarketing || (v.smsMarketing && v.smsOptInLevel !== initial.smsOptInLevel);
  if (endedByPhone ? v.smsMarketing : smsChanged) {
    body.smsMarketingConsent = { marketingState: v.smsMarketing ? "SUBSCRIBED" : "UNSUBSCRIBED", marketingOptInLevel: v.smsOptInLevel };
  }
  if (Object.keys(body).length === 0) return null;
  return { ...body, source: "admin", expectedVersion };
}

// ---- errors --------------------------------------------------------------------------------------------------------------------------------

export type UserErrorEntry = { field?: string | readonly string[] | null | undefined; message: string; code?: string | undefined };
export type MappedErrors = { fields: Record<string, string>; general: string[] };

/** Keys the engine names differently from the form: the address path uses its own names, and SMS errors point at the customer. */
const FIELD_ALIASES: Record<string, string> = {
  zoneCode: "provinceCode",
  phoneNumber: "phone",
  customerId: "phone",
  marketingState: "smsMarketing",
  marketingOptInLevel: "smsMarketing",
  consentUpdatedAt: "smsMarketing",
};

const addError = (out: MappedErrors, key: string | null, message: string) => {
  if (key === null) {
    if (!out.general.includes(message)) out.general.push(message);
    return;
  }
  out.fields[key] = out.fields[key] ? `${out.fields[key]} ${message}` : message;
};

/**
 * Sorts the engine's userErrors into one message per form field and a list of messages that belong to no field. A path may be a string, a list
 * or null; a leading "input" is dropped; "address" paths take `addressPrefix`. Only names in `known` count as fields.
 */
export function mapUserErrors(
  userErrors: readonly UserErrorEntry[],
  known: readonly string[],
  options: { aliases?: Record<string, string> | undefined; addressPrefix?: string | undefined } = {},
): MappedErrors {
  const out: MappedErrors = { fields: {}, general: [] };
  const aliases = { ...FIELD_ALIASES, ...options.aliases };
  for (const e of userErrors) {
    const path = (Array.isArray(e.field) ? [...e.field] : typeof e.field === "string" ? [e.field] : []).filter((p) => p !== "input");
    const inAddress = path[0] === "address";
    const last = path[path.length - 1];
    const name = last === undefined ? undefined : (aliases[last] ?? last);
    const key = name === undefined ? null : inAddress ? `${options.addressPrefix ?? ""}${name}` : name;
    addError(out, key !== null && known.includes(key) ? key : null, e.message);
  }
  return out;
}

/** What each leading word of an engine message names, for answers that carry text only (the admin proxy passes `error` and drops `userErrors`). */
const MESSAGE_LEADS: readonly (readonly [RegExp, string])[] = [
  [/^first ?name\b/i, "firstName"],
  [/^last ?name\b/i, "lastName"],
  [/^email\b/i, "email"],
  [/^phone( ?number)?\b/i, "phone"],
  [/^locale\b/i, "locale"],
  [/^note\b/i, "note"],
  [/^tags?\b/i, "tags"],
  [/^address ?1\b/i, "address1"],
  [/^address ?2\b/i, "address2"],
  [/^city\b/i, "city"],
  [/^company\b/i, "company"],
  [/^country\b/i, "countryCode"],
  [/^(province|zone ?code)\b/i, "provinceCode"],
  [/^zip\b/i, "zip"],
];

/** Sorts a plain engine message ("Email is invalid; Phone is invalid", "addresses: Province can't be blank") by its leading words. */
export function mapErrorText(message: string, known: readonly string[], options: { addressPrefix?: string | undefined } = {}): MappedErrors {
  const out: MappedErrors = { fields: {}, general: [] };
  for (const raw of message.split(/;\s*/)) {
    let piece = raw.trim();
    if (!piece) continue;
    let prefix = "";
    const scoped = /^addresses:\s*/i.exec(piece);
    if (scoped) {
      piece = piece.slice(scoped[0].length);
      prefix = options.addressPrefix ?? "";
    }
    const hit = MESSAGE_LEADS.find(([re]) => re.test(piece));
    const key = hit ? `${prefix}${hit[1]}` : null;
    addError(out, key !== null && known.includes(key) ? key : null, piece);
  }
  return out;
}

/** True for the engine's stale-version refusal. A 409 alone is not enough: "Email has already been taken" is a 409 too. */
export function isVersionConflict(status: number, error: string | null | undefined): boolean {
  return status === 409 && /^version conflict/i.test(error ?? "");
}

/** Reads `userErrors` from an API answer body when present. */
export function userErrorsOf(data: unknown): UserErrorEntry[] {
  const list = (data as { userErrors?: unknown } | null)?.userErrors;
  if (!Array.isArray(list)) return [];
  return list.filter((e): e is UserErrorEntry => !!e && typeof (e as UserErrorEntry).message === "string");
}

/** The best mapping available: userErrors when the answer has them, else the error text. */
export function mapApiErrors(
  answer: { error: string | null; data: unknown },
  known: readonly string[],
  options: { aliases?: Record<string, string> | undefined; addressPrefix?: string | undefined } = {},
): MappedErrors {
  const list = userErrorsOf(answer.data);
  if (list.length) return mapUserErrors(list, known, options);
  return mapErrorText(answer.error ?? "Something went wrong. Try again.", known, options);
}

// ---- consent and account text --------------------------------------------------------------------------------------------------------------

export type Tone = "neutral" | "success" | "warning" | "danger" | "info";

/** The engine reads email consent as SUBSCRIBED or NOT_SUBSCRIBED only. A customer who is not subscribed and has a consent date said no earlier. */
export function emailConsentStatus(c: EmailConsentRecord): { label: string; tone: Tone } {
  if (c.marketingState === "SUBSCRIBED") return { label: "Subscribed", tone: "success" };
  if (c.marketingState === "UNSUBSCRIBED" || c.consentUpdatedAt) return { label: "Unsubscribed", tone: "neutral" };
  return { label: "Not subscribed", tone: "neutral" };
}

export function smsConsentStatus(c: SmsConsentRecord | null | undefined): { label: string; tone: Tone } {
  switch (c?.marketingState) {
    case "SUBSCRIBED":
      return { label: "Subscribed", tone: "success" };
    case "UNSUBSCRIBED":
      return { label: "Unsubscribed", tone: "neutral" };
    case "PENDING":
      return { label: "Waiting for confirmation", tone: "warning" };
    default:
      return { label: "Not subscribed", tone: "neutral" };
  }
}

export function optInLevelLabel(level: string | null | undefined): string {
  switch (level) {
    case "SINGLE_OPT_IN":
      return "Single opt-in";
    case "CONFIRMED_OPT_IN":
      return "Confirmed opt-in";
    default:
      return "Unknown";
  }
}

export function accountStatus(state: string): { label: string; tone: Tone; text: string } {
  switch (state) {
    case "ENABLED":
      return { label: "Account enabled", tone: "success", text: "The customer has set up their account and can sign in." };
    case "INVITED":
      return { label: "Invited", tone: "info", text: "An invitation was sent. The customer has not set up their account yet." };
    case "DECLINED":
      return { label: "Declined", tone: "warning", text: "The customer turned down the invitation to create an account." };
    default:
      return { label: "Account not created", tone: "neutral", text: "This customer has no account yet. Send an invite so they can sign in and see their orders." };
  }
}

/** The label the engine gives a tax exemption ("US_TX_RESELLER_EXEMPTION" is "US, TX: reseller exemption"), for use before the list of labels has loaded. */
export function humanizeExemption(value: string): string {
  const [region = "", ...rest] = value.split("_");
  const sub = /^(CA|US)$/.test(region) && rest[0] !== undefined && rest[0].length <= 3 && rest[0] !== "STATUS" ? rest.shift() : undefined;
  const what = rest.join(" ").toLowerCase().replace(/\bvpt\b/, "VPT");
  return `${[region, sub].filter(Boolean).join(", ")}: ${what}`;
}

// ---- dates ---------------------------------------------------------------------------------------------------------------------------------

const MONTH_DAY = (tz: string | undefined) => new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", ...(tz ? { timeZone: tz } : {}) });
const MONTH_DAY_YEAR = (tz: string | undefined) => new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", ...(tz ? { timeZone: tz } : {}) });
const TIME = (tz: string | undefined) => new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", hour12: true, ...(tz ? { timeZone: tz } : {}) });
const DAY_KEY = (tz: string | undefined) => new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", ...(tz ? { timeZone: tz } : {}) });

const dayNumber = (key: string): number => {
  const [y, m, d] = key.split("-").map(Number);
  return Math.round(Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 1) / 86_400_000);
};

/**
 * A date as a merchant reads it: "Just now", "5 minutes ago", "Today at 2:24 pm", "Yesterday", "Dec 3", "Dec 3, 2025".
 * `now` is passed in so the result does not depend on the clock. `timeZone` is an IANA name; without it the runtime's zone is used.
 */
export function relativeDate(iso: string | null | undefined, now: Date, timeZone?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const ms = now.getTime() - date.getTime();
  if (ms >= -60_000 && ms < 60_000) return "Just now";
  if (ms >= 60_000 && ms < 3_600_000) {
    const minutes = Math.floor(ms / 60_000);
    return minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`;
  }
  const days = dayNumber(DAY_KEY(timeZone).format(now)) - dayNumber(DAY_KEY(timeZone).format(date));
  // The page's clock is read once, so a change made after the page opened is slightly ahead of it. A date later today still reads as today.
  if (days === 0) return `Today at ${TIME(timeZone).format(date).replace(/\s/g, " ").toLowerCase()}`;
  if (ms > 0 && days === 1) return "Yesterday";
  const sameYear = DAY_KEY(timeZone).format(now).slice(0, 4) === DAY_KEY(timeZone).format(date).slice(0, 4);
  return (sameYear ? MONTH_DAY(timeZone) : MONTH_DAY_YEAR(timeZone)).format(date);
}
