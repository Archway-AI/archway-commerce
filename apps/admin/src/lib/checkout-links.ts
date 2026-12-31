// Checkout links (/buy/<slug>): the engine's view, the form a merchant fills in, and the payloads it sends. Pure, so a unit test reads it.
// The engine (src/checkout/links.ts) checks every field again; these checks only stop a mistake before it is sent.
import type { PageInfo } from "./engine-types.ts";

export type CheckoutLinkLine = { variantLegacyId: string; quantity: number };
export type CheckoutLinkAttribute = { key: string; value: string };

/** GET /checkout-links/:id. */
export type CheckoutLinkView = {
  id: string;
  slug: string;
  /** The path the link is served at: /buy/<slug>. */
  url: string;
  title: string;
  lines: CheckoutLinkLine[];
  discountCode: string | null;
  note: string | null;
  attributes: CheckoutLinkAttribute[];
  tags: string[];
  enabled: boolean;
  maxUses: number | null;
  usesCount: number;
  expiresAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
};

/** GET /checkout-links. */
export type CheckoutLinkListResponse = { checkoutLinks: CheckoutLinkView[]; pageInfo: PageInfo };

export const SLUG = /^[a-z0-9][a-z0-9-]{1,79}$/;
const MAX_SLUG = 80;
const RESERVED_ATTRIBUTE = "_checkout_link";
export const CREATOR_SAMPLE_TAG = "creator-sample";
export const SAMPLE_TIP = "For single-use $0 creator samples, pair with a discount code that also has its own usage limit.";

/** A slug suggested from a title: "Alice's Free Sample!" is alices-free-sample. */
export function slugify(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, MAX_SLUG)
    .replace(/-+$/, "");
}

/** Why a slug is refused, or null when the engine would take it. */
export function slugProblem(slug: string): string | null {
  if (!slug) return "Enter a slug.";
  if (SLUG.test(slug)) return null;
  if (slug.length < 2 || slug.length > MAX_SLUG) return "A slug is 2 to 80 characters.";
  return "Use lower-case letters, digits and hyphens, starting with a letter or digit.";
}

export type LinkStatus = "active" | "paused" | "expired" | "exhausted";
export const STATUS_LABEL: Record<LinkStatus, string> = { active: "Active", paused: "Paused", expired: "Expired", exhausted: "Exhausted" };

/** What /buy/<slug> answers now, in the order the engine checks: disabled, then expired, then out of uses. */
export function linkStatus(link: Pick<CheckoutLinkView, "enabled" | "expiresAt" | "maxUses" | "usesCount">, now = new Date()): LinkStatus {
  if (!link.enabled) return "paused";
  if (link.expiresAt && new Date(link.expiresAt).getTime() <= now.getTime()) return "expired";
  if (link.maxUses !== null && link.usesCount >= link.maxUses) return "exhausted";
  return "active";
}

export function usesLabel(link: Pick<CheckoutLinkView, "maxUses" | "usesCount">): string {
  return `${link.usesCount} / ${link.maxUses ?? "∞"}`;
}

/** The address to share: the shop's primary domain (else its shop domain) and /buy/<slug>; the path alone when the shop has no domain yet. */
export function buyUrl(slug: string, host: string | null | undefined): string {
  const path = `/buy/${slug}`;
  if (!host) return path;
  const origin = /^https?:\/\//.test(host) ? host.replace(/\/+$/, "") : `https://${host.replace(/\/+$/, "")}`;
  return `${origin}${path}`;
}

// ---- the form ------------------------------------------------------------------------------

export type LineRow = { variantLegacyId: string; quantity: string };
export type AttributeRow = { key: string; value: string };
export type LinkFormState = {
  title: string;
  slug: string;
  /** False while the slug still follows the title (create only). */
  slugEdited: boolean;
  lines: LineRow[];
  discountCode: string;
  maxUses: string;
  /** A datetime-local value in the browser's time zone, or "". */
  expiresAt: string;
  note: string;
  /** Comma-separated. */
  tags: string;
  attributes: AttributeRow[];
  enabled: boolean;
};

export function blankLinkForm(): LinkFormState {
  return { title: "", slug: "", slugEdited: false, lines: [{ variantLegacyId: "", quantity: "1" }], discountCode: "", maxUses: "", expiresAt: "", note: "", tags: "", attributes: [], enabled: true };
}

const pad = (n: number) => String(n).padStart(2, "0");
/** An ISO instant as a datetime-local value in the browser's time zone. */
export function isoToLocalInput(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function linkFormFrom(link: CheckoutLinkView): LinkFormState {
  return {
    title: link.title,
    slug: link.slug,
    slugEdited: true,
    lines: link.lines.map((l) => ({ variantLegacyId: l.variantLegacyId, quantity: String(l.quantity) })),
    discountCode: link.discountCode ?? "",
    maxUses: link.maxUses === null ? "" : String(link.maxUses),
    expiresAt: isoToLocalInput(link.expiresAt),
    note: link.note ?? "",
    tags: link.tags.join(", "),
    attributes: link.attributes.map((a) => ({ ...a })),
    enabled: link.enabled,
  };
}

/** The title changed: the slug follows it until the merchant edits the slug. */
export function withTitle(s: LinkFormState, title: string): LinkFormState {
  return { ...s, title, ...(s.slugEdited ? {} : { slug: slugify(title) }) };
}

/** "Creator $0 sample": one use, tagged creator-sample. */
export function withCreatorSamplePreset(s: LinkFormState): LinkFormState {
  const tags = parseTagList(s.tags);
  return { ...s, maxUses: "1", tags: (tags.includes(CREATOR_SAMPLE_TAG) ? tags : [...tags, CREATOR_SAMPLE_TAG]).join(", ") };
}

export function parseTagList(raw: string): string[] {
  return [...new Set(raw.split(",").map((t) => t.trim()).filter(Boolean))];
}

/** The fields POST /checkout-links takes. */
export type LinkPayload = {
  slug: string; title: string; lines: CheckoutLinkLine[]; discountCode: string | null; note: string | null;
  attributes: CheckoutLinkAttribute[]; tags: string[]; enabled: boolean; maxUses: number | null; expiresAt: string | null;
};
export type FormResult<T> = { ok: true; body: T } | { ok: false; field: string; message: string };

const WHOLE = /^\d+$/;

/** The form as the engine's fields, or the first mistake in it. */
export function linkPayload(s: LinkFormState): FormResult<LinkPayload> {
  const fail = (field: string, message: string): FormResult<LinkPayload> => ({ ok: false, field, message });
  const title = s.title.trim();
  if (!title) return fail("title", "Enter a title.");
  if (title.length > 200) return fail("title", "A title is at most 200 characters.");
  const slugIssue = slugProblem(s.slug);
  if (slugIssue) return fail("slug", slugIssue);

  if (s.lines.length === 0) return fail("lines", "Add at least one variant.");
  if (s.lines.length > 50) return fail("lines", "A link holds at most 50 lines.");
  const seen = new Set<string>();
  const lines: CheckoutLinkLine[] = [];
  for (const [i, row] of s.lines.entries()) {
    const id = row.variantLegacyId.trim();
    if (!/^[1-9]\d{0,18}$/.test(id)) return fail(`lines.${i}.variantLegacyId`, `Line ${i + 1}: enter the variant's numeric ID.`);
    if (seen.has(id)) return fail(`lines.${i}.variantLegacyId`, `Line ${i + 1}: variant ${id} is already on another line.`);
    seen.add(id);
    const qty = row.quantity.trim();
    if (!WHOLE.test(qty) || Number(qty) < 1 || Number(qty) > 2_147_483_647) return fail(`lines.${i}.quantity`, `Line ${i + 1}: quantity is a whole number of at least 1.`);
    lines.push({ variantLegacyId: id, quantity: Number(qty) });
  }

  let maxUses: number | null = null;
  if (s.maxUses.trim()) {
    if (!WHOLE.test(s.maxUses.trim()) || Number(s.maxUses) < 1 || Number(s.maxUses) > 2_147_483_647) return fail("maxUses", "Max uses is a whole number of at least 1, or empty for no limit.");
    maxUses = Number(s.maxUses);
  }

  let expiresAt: string | null = null;
  if (s.expiresAt) {
    const at = new Date(s.expiresAt);
    if (Number.isNaN(at.getTime())) return fail("expiresAt", "Enter a valid expiry date and time.");
    expiresAt = at.toISOString();
  }

  const tags = parseTagList(s.tags);
  if (tags.length > 50) return fail("tags", "A link has at most 50 tags.");
  if (tags.some((t) => t.length > 100)) return fail("tags", "A tag is at most 100 characters.");

  const keys = new Set<string>();
  const attributes: CheckoutLinkAttribute[] = [];
  for (const [i, row] of s.attributes.entries()) {
    const key = row.key.trim();
    if (!key && !row.value) continue;
    if (!key) return fail(`attributes.${i}.key`, `Attribute ${i + 1}: enter a key.`);
    if (key.startsWith(RESERVED_ATTRIBUTE)) return fail(`attributes.${i}.key`, `Attribute ${i + 1}: keys starting ${RESERVED_ATTRIBUTE} are reserved for the link.`);
    if (keys.has(key)) return fail(`attributes.${i}.key`, `Attribute ${i + 1}: ${key} is already used.`);
    if (key.length > 200 || row.value.length > 1000) return fail(`attributes.${i}.key`, `Attribute ${i + 1}: a key is at most 200 characters, a value 1000.`);
    keys.add(key);
    attributes.push({ key, value: row.value });
  }
  if (attributes.length > 48) return fail("attributes", "A link has at most 48 attributes.");

  const discountCode = s.discountCode.trim() || null;
  if (discountCode && discountCode.length > 255) return fail("discountCode", "A discount code is at most 255 characters.");
  const note = s.note.trim() ? s.note : null;
  if (note && note.length > 5000) return fail("note", "A note is at most 5000 characters.");

  return { ok: true, body: { slug: s.slug, title, lines, discountCode, note, attributes, tags, enabled: s.enabled, maxUses, expiresAt } };
}

/** POST /checkout-links. */
export const createLinkBody = (s: LinkFormState): FormResult<LinkPayload> => linkPayload(s);

/** PATCH /checkout-links/:id: only what changed, at the version read. The slug is fixed once a link is shared, so an edit never sends it. */
export function updateLinkBody(s: LinkFormState, link: CheckoutLinkView, expectedVersion = link.version): FormResult<Partial<LinkPayload> & { expectedVersion: number }> {
  const parsed = linkPayload({ ...s, slug: link.slug });
  if (!parsed.ok) return parsed;
  // jsonb reorders object keys (shorter first), so rebuild lines and attributes in the form's key order before comparing.
  const before: Omit<LinkPayload, "slug"> = {
    title: link.title,
    lines: link.lines.map((l) => ({ variantLegacyId: l.variantLegacyId, quantity: l.quantity })),
    discountCode: link.discountCode, note: link.note,
    attributes: link.attributes.map((a) => ({ key: a.key, value: a.value })),
    tags: link.tags, enabled: link.enabled, maxUses: link.maxUses, expiresAt: link.expiresAt === null ? null : new Date(link.expiresAt).toISOString(),
  };
  const body: Partial<LinkPayload> & { expectedVersion: number } = { expectedVersion };
  const initial = linkFormFrom(link);
  for (const key of Object.keys(before) as (keyof typeof before)[]) {
    if (!Object.hasOwn(link, key) || JSON.stringify(s[key]) === JSON.stringify(initial[key])) continue;
    if (key === "expiresAt" && sameMinute(parsed.body.expiresAt, before.expiresAt)) continue;
    if (JSON.stringify(parsed.body[key]) !== JSON.stringify(before[key])) (body as Record<string, unknown>)[key] = parsed.body[key];
  }
  return { ok: true, body };
}

/** datetime-local holds minutes, so an expiry with seconds reads back as the same minute: that is not a change. */
function sameMinute(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b;
  return Math.floor(new Date(a).getTime() / 60_000) === Math.floor(new Date(b).getTime() / 60_000);
}

/** What a refused save means for the form: the slug is taken, the link changed since it was read, or another error to show. */
export function saveProblem(res: { status: number; error: string | null }): { kind: "slug_taken" | "stale" | "other"; message: string } {
  const message = res.error ?? `Request failed (${res.status})`;
  if (res.status === 409 && /slug/i.test(message)) return { kind: "slug_taken", message: "Another checkout link already uses this slug. Choose a different one." };
  if (res.status === 409 || /version conflict|changed since/i.test(message)) return { kind: "stale", message: "This checkout link changed since you opened it." };
  return { kind: "other", message };
}
