// The checks Shopify's customerCreate and customerUpdate make on a CustomerInput, answered as userErrors: every wrong field at once, each as
// `{field: ["email"], message, code}`, the shape Shopify's mutations use. A customer is a person, so the checks are about what a person
// can have: an email address, a phone number in E.164 form, a language tag, names and a note of sensible length, and a tag list.
import { UserError, WriteError } from "../admin/input.ts";
import type { UserErrorEntry } from "../admin/input.ts";

/** Shopify's phone rule for customers: `+` and country code then the number, 7 to 15 digits in all (E.164). */
export const E164 = /^\+[1-9]\d{6,14}$/;
/** A phone as people write it ("+1 (415) 555-0123") in E.164 form ("+14155550123"), or null when it cannot be one. */
export function normalizePhone(value: string): string | null {
  const compact = value.trim().replace(/[\s().-]/g, "");
  return E164.test(compact) ? compact : null;
}
export const MAX_NAME = 255;
export const MAX_NOTE = 5000;
export const MAX_TAGS = 250;
export const MAX_TAG = 255;
const EMAIL = /^[^\s@<>,;"()[\]\\]+@[^\s@<>,;"()[\]\\]+\.[^\s@<>,;"()[\]\\]+$/;

/** A BCP 47 language tag the runtime knows ("en", "fr-CA"), in its canonical spelling, or null. */
export function canonicalLocale(value: string): string | null {
  try { return Intl.getCanonicalLocales(value)[0] ?? null; } catch { return null; }
}

const isText = (v: unknown): v is string => typeof v === "string";

/** Everything wrong with the profile fields of a CustomerInput. Fields that are absent or null are not checked (null clears them). */
export function profileErrors(input: Record<string, unknown>): UserErrorEntry[] {
  const out: UserErrorEntry[] = [];
  const bad = (field: string, message: string, code: string) => out.push({ field: [field], message, code });
  const { email, phone, locale, firstName, lastName, note, tags } = input;
  if (email !== undefined) {
    if (!isText(email) || !email.trim()) bad("email", "Email can't be blank", "BLANK");
    else if (email.trim().length > 254 || !EMAIL.test(email.trim())) bad("email", "Email is invalid", "INVALID");
  }
  if (phone !== undefined && phone !== null && phone !== "" && (!isText(phone) || normalizePhone(phone) === null)) bad("phone", "Phone is invalid", "INVALID");
  if (locale !== undefined && locale !== null && (!isText(locale) || canonicalLocale(locale) === null)) bad("locale", "Locale is invalid", "INVALID");
  for (const [name, value] of [["firstName", firstName], ["lastName", lastName]] as const) {
    if (value !== undefined && value !== null && (!isText(value) || value.length > MAX_NAME)) bad(name, `${name === "firstName" ? "First name" : "Last name"} is too long (maximum is ${MAX_NAME} characters)`, "TOO_LONG");
  }
  if (note !== undefined && note !== null && (!isText(note) || note.length > MAX_NOTE)) bad("note", `Note is too long (maximum is ${MAX_NOTE} characters)`, "TOO_LONG");
  if (tags !== undefined) {
    if (!Array.isArray(tags) || !tags.every(isText)) bad("tags", "Tags must be a list of text", "INVALID");
    else if (tags.length > MAX_TAGS) bad("tags", `Tags is invalid: a customer can have at most ${MAX_TAGS} tags`, "TOO_LONG");
    else if (tags.some((t) => t.length > MAX_TAG)) bad("tags", `Tags is invalid: a tag is at most ${MAX_TAG} characters`, "TOO_LONG");
  }
  return out;
}

/** Throws a 400 carrying every userError when the profile fields are wrong. */
export function checkProfile(input: Record<string, unknown>): void {
  const errors = profileErrors(input);
  if (errors.length) throw new WriteError(400, errors.map((e) => e.message).join("; "), errors);
}

export const emailTaken = () => new UserError(409, "Email has already been taken", { field: ["email"], code: "TAKEN" });
/** The refusal `emailTaken` makes, matched by its code and field, not its wording. */
export const isEmailTaken = (error: unknown): boolean =>
  error instanceof UserError && error.code === "TAKEN" && error.field?.length === 1 && error.field[0] === "email";
