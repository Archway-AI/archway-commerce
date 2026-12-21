// Structured email copy: the four pieces of a default notification's wording a shop may change while custom bodies stay off
// (service.ts customBodies). Each piece is plain text. It is never template source: the default body reads it as a value (`copy.heading` and so on),
// and the body engine escapes it once on output. introText may name three values ({{ name }}, {{ customer.first_name }}, {{ shop.name }}); Archway
// fills them in here as plain text, so a customer's name that looks like markup or a template stays text. Pure: no database.
import { UserError } from "../admin/input.ts";

export const COPY_FIELDS = ["heading", "introText", "ctaLabel", "footerText"] as const;
export type CopyField = (typeof COPY_FIELDS)[number];
export type NotificationCopy = Record<CopyField, string | null>;
export const NO_COPY: NotificationCopy = Object.freeze({ heading: null, introText: null, ctaLabel: null, footerText: null });

/** The longest text each piece may hold, in characters (code points). */
export const COPY_MAX: Record<CopyField, number> = { heading: 150, introText: 1000, ctaLabel: 60, footerText: 500 };

/** The values introText may name, and where each is read from in the mail's data. */
const INTRO_VARS = new Map<string, (context: Record<string, unknown>) => unknown>([
  ["name", (c) => c.name],
  ["customer.first_name", (c) => (c.customer as Record<string, unknown> | undefined)?.first_name],
  ["shop.name", (c) => (c.shop as Record<string, unknown> | undefined)?.name],
]);
const INTRO_VAR = /\{\{\s*([a-z_.]+)\s*\}\}/g;
// Control characters other than the line breaks the heading and label fold to spaces.
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/** Full stops and slashes NFKC keeps as they are, which a mail client may still read as "." and "/". */
const LOOKALIKE_DOT = /[\u3002\uFF0E\uFF61]/g;
const LOOKALIKE_SLASH = /[\u2044\u2215\uFF0F]/g;

/**
 * Whether plain text writes an address a mail client would make a link of: "://" or ":/", "www.", a mailto, tel, sms, javascript, vbscript, data or
 * file scheme, or a domain name followed by a path, a query, a fragment or a port. A dotted word with nothing after it ("evil.example", "evil.example?
 * It is new.") is still text: refusing every dotted word would refuse ordinary sentences. Call it with NFKC-normalised text.
 */
export function writesALink(text: string): boolean {
  const t = text.replace(LOOKALIKE_DOT, ".").replace(LOOKALIKE_SLASH, "/");
  return /:\/|\bwww\./i.test(t)
    || /\b(?:mailto|tel|sms|javascript|vbscript|data|file):\S/i.test(t)
    || /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z][a-z0-9-]*(?:\/|[?#]\S|:\d)/i.test(t);
}

const refuse = (field: CopyField, message: string, code = "INVALID") => new UserError(400, message, { field, code });

/** One piece of copy as the shop sent it: text, or null/"" for the default wording. Throws a 400 naming the field. */
export function parseCopyField(field: CopyField, value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw refuse(field, `${field} must be text`);
  if (CONTROL.test(value)) throw refuse(field, `${field} cannot hold control characters`);
  // A heading and a button label are one line; the opening and closing lines keep their line breaks (the text part shows them).
  const text = (field === "heading" || field === "ctaLabel" ? value.replace(/\s*[\r\n\u2028\u2029]+\s*/g, " ") : value.replace(/\r\n?/g, "\n")).trim();
  if (!text) return null;
  if ([...text].length > COPY_MAX[field]) throw refuse(field, `${field} can be at most ${COPY_MAX[field]} characters`, "TOO_LONG");
  // The checks read the text as NFKC, the way a mail client may see full-width or compatibility characters.
  const plain = text.normalize("NFKC");
  if (writesALink(plain)) throw refuse(field, `${field} cannot hold a web address: the mail's links are Archway's own`);
  if (plain.includes("{%") || plain.includes("%}")) throw refuse(field, `${field} is plain text: it cannot hold template tags`);
  const rest = field === "introText" ? plain.replace(INTRO_VAR, (whole, name: string) => (INTRO_VARS.has(name) ? "" : whole)) : text;
  if (rest.includes("{{") || rest.includes("}}")) {
    throw refuse(field, field === "introText" ? "introText may name only {{ name }}, {{ customer.first_name }} and {{ shop.name }}" : `${field} is plain text: it cannot hold template values`);
  }
  return text;
}

/** A request's copy fields, each parsed; fields the request leaves out are absent. */
export function parseCopy(body: Record<string, unknown>): Partial<NotificationCopy> {
  const out: Partial<NotificationCopy> = {};
  for (const field of COPY_FIELDS) {
    if (body[field] !== undefined) out[field] = parseCopyField(field, body[field]);
  }
  return out;
}

/** What the default body reads as `copy`: each piece as text ("" for the default wording), introText's values filled in from the mail's data. */
export function copyContext(copy: NotificationCopy, context: Record<string, unknown>): Record<"heading" | "intro_text" | "cta_label" | "footer_text", string> {
  const intro = copy.introText === null ? "" : copy.introText.replace(INTRO_VAR, (whole, name: string) => {
    const read = INTRO_VARS.get(name);
    if (!read) return whole;
    const value = read(context);
    return typeof value === "string" || typeof value === "number" ? String(value) : "";
  });
  return { heading: copy.heading ?? "", intro_text: intro, cta_label: copy.ctaLabel ?? "", footer_text: copy.footerText ?? "" };
}

/**
 * Stored copy, read back for a mail: each piece parsed again, and a piece that no longer parses (saved before a stricter check, or written by hand)
 * is the default wording. A bad stored value never stops a mail.
 */
export function storedCopy(row: Record<CopyField, unknown> | undefined): NotificationCopy {
  const out: NotificationCopy = { ...NO_COPY };
  if (!row) return out;
  for (const field of COPY_FIELDS) {
    try {
      out[field] = parseCopyField(field, row[field]);
    } catch {
      out[field] = null;
    }
  }
  return out;
}
