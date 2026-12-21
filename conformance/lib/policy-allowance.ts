// Policy-body allowance for the conformance gate. Owner ruling, 12 Dec, on PR #99: "Option 2." The question offered (1) widen the
// sanitizer, (2) a documented policy-body allowance in the conformance gate, (3) re-record the fixtures; option 2 keeps the sanitizer
// as strict as it is and the fixtures as Shopify recorded them. Shopify's recorded getShopPolicies policy bodies hold four things
// Archway's rich-text sanitizer (src/admin/sanitize.ts, page profile) deliberately changes: no rel on links (Archway adds
// rel="noopener noreferrer"), a relative `www.` href (dropped), TinyMCE data-mce-* attributes (dropped), and border on a table (dropped). For the policy `body` fields of the two getShopPolicies fixtures only,
// the RECORDED side is rewritten for exactly those four differences; the answer must then still equal it byte for byte, so any other
// difference (sanitizer drift included) fails the gate. Titles, handles, urls and ids are compared as recorded. Nothing else is
// relaxed, and no fixture is skipped. Self-check: conformance/lib/policy-allowance.test.ts.

export const POLICY_ALLOWANCE_FILES: ReadonlySet<string> = new Set(["getShopPolicies--0e8b433e8a.json", "getShopPolicies--a9b669f354.json"]);

/** The four differences, each with the reason the engine differs from Shopify. The gate prints the ones it used. */
export const POLICY_ALLOWANCE_REASONS: Readonly<Record<string, string>> = {
  "rel": "Shopify's links (target=_blank, mailto:, and one https link) carry no rel; Archway adds rel=\"noopener noreferrer\" to every kept link (reverse-tabnabbing defence)",
  "relative-href": "<a href=\"www.allaboutcookies.org\" target=\"_blank\"> is a relative href without a leading /; Archway drops the href (and so its target)",
  "data-mce": "TinyMCE editor attributes data-mce-fragment (139 in the shipping policy) and data-mce-href; Archway drops data-* attributes",
  "table-border": "<table border=\"solid black\">; Archway keeps no attribute on table but class, so border is dropped",
};

const TAG = /<([a-z][a-z0-9]*)((?:\s[^<>]*)?)>/gi;
const DATA_MCE = /\sdata-mce-(?:fragment|href)="[^"]*"/g;
const TABLE_BORDER = /\sborder="[^"]*"/g;
/** A recorded href that is relative with no leading `/` and no scheme, like `www.allaboutcookies.org`. */
const RELATIVE_HREF = /^\shref="www\.[^"/:]*"(?:\starget="_blank")?$/;
/** A recorded link the rel rule covers: an absolute http(s) or mailto: href, optionally target="_blank", and no other attribute. */
const KEPT_HREF = /^\shref="(?:https?:\/\/|mailto:)[^"]*"(?:\starget="_blank")?$/;

/** A recorded policy body with exactly the four allowed differences applied, and the reasons it used. */
export function normaliseRecordedPolicyBody(body: string): { body: string; applied: string[] } {
  const applied = new Set<string>();
  const out = body.replace(TAG, (whole, name: string, attrs: string) => {
    let rest = attrs.replace(DATA_MCE, "");
    if (rest !== attrs) applied.add("data-mce");
    if (name === "table") {
      const before = rest;
      rest = rest.replace(TABLE_BORDER, "");
      if (rest !== before) applied.add("table-border");
    }
    if (name === "a" && RELATIVE_HREF.test(rest)) {
      applied.add("relative-href");
      return "<a>";
    }
    if (name === "a" && KEPT_HREF.test(rest)) {
      applied.add("rel");
      return `<a${rest} rel="noopener noreferrer">`;
    }
    return rest === attrs ? whole : `<${name}${rest}>`;
  });
  return { body: out, applied: [...applied] };
}

type Shop = Record<string, { body?: unknown } | null>;

/** For a listed fixture, its recorded response with each policy body normalised (nothing else changed); any other fixture unchanged. */
export function withPolicyBodyAllowance(file: string, want: unknown): { want: unknown; applied: string[] } {
  if (!POLICY_ALLOWANCE_FILES.has(file)) return { want, applied: [] };
  const copy = structuredClone(want) as { data?: { shop?: Shop } };
  const applied = new Set<string>();
  for (const policy of Object.values(copy.data?.shop ?? {})) {
    if (typeof policy?.body !== "string") continue;
    const normalised = normaliseRecordedPolicyBody(policy.body);
    policy.body = normalised.body;
    for (const reason of normalised.applied) applied.add(reason);
  }
  return { want: copy, applied: [...applied] };
}
