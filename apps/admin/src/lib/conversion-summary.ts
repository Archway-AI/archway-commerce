// Reads marketing attribution from an order's metafields and attributes. The engine withholds both from readers without personal data access.
// Page addresses lose their user name, query and fragment, which can hold tokens or email addresses. A click ID identifies one person's click, so only its ad network is named.
type Metafield = { namespace: string; key: string; value: string };
type Attribute = { key: string; value: string };
export type ConversionRow = { id: string; label: string; value: string };

const ATTRIBUTION_NAMESPACES: ReadonlySet<string> = new Set(["archway_convert", "attribution"]);
const MAX_VALUE_LENGTH = 120;

/** `keys` count wherever they appear. `bare` names are too general to trust outside an attribution namespace. */
const FIELDS: readonly { id: string; label: string; keys: readonly string[]; bare?: string }[] = [
  { id: "source", label: "Source", keys: ["attribution_source", "utm_source"], bare: "source" },
  { id: "channel", label: "Channel", keys: ["attribution_channel", "channel"] },
  { id: "medium", label: "Medium", keys: ["attribution_medium", "utm_medium"], bare: "medium" },
  { id: "campaign", label: "Campaign", keys: ["attribution_campaign", "utm_campaign"], bare: "campaign" },
  { id: "content", label: "Content", keys: ["attribution_content", "utm_content"], bare: "content" },
  { id: "term", label: "Term", keys: ["attribution_term", "utm_term"], bare: "term" },
  { id: "landing", label: "Landing page", keys: ["landing_site"] },
  { id: "referrer", label: "Referrer", keys: ["referring_site", "referrer"] },
];
const CLICK_IDS: Readonly<Record<string, string>> = { gclid: "Google Ads", fbclid: "Meta", ttclid: "TikTok" };
const NAMED_KEYS: ReadonlySet<string> = new Set([...FIELDS.flatMap((f) => (f.bare ? [...f.keys, f.bare] : f.keys)), ...Object.keys(CLICK_IDS)]);
const ADDRESS_FIELDS: ReadonlySet<string> = new Set(["landing", "referrer"]);

const normalKey = (key: string) => key.trim().toLowerCase().replace(/^_+/, "");

function withoutQuery(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" || url.protocol === "http:") return `${url.origin}${url.pathname}`;
  } catch {
    // A path or a bare host name.
  }
  return value.split(/[?#]/)[0]!.replace(/\/\/[^/]*@/, "//");
}

function displayValue(value: string, address: boolean): string {
  const clean = address || /^https?:/i.test(value) ? withoutQuery(value) : value;
  const chars = Array.from(clean);
  return chars.length > MAX_VALUE_LENGTH ? `${chars.slice(0, MAX_VALUE_LENGTH - 1).join("")}…` : clean;
}

const sentence = (key: string) => {
  const words = key.replace(/[_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Rows for the Conversion summary card, empty when the order has no attribution data. */
export function extractConversionSummary(
  metafields: readonly Metafield[] | null | undefined,
  attributes: readonly Attribute[] | null | undefined,
): ConversionRow[] {
  const clean = <T extends Attribute>(items: readonly T[] | null | undefined) =>
    (items ?? []).filter((i) => typeof i.value === "string" && i.value.trim() !== "").map((i) => ({ ...i, value: i.value.trim() }));
  const fields = clean(metafields);
  const attrs = clean(attributes);
  const attribution = fields.filter((m) => ATTRIBUTION_NAMESPACES.has(m.namespace));

  // The most trusted holder of a field wins: attribution metafields, other metafields, plain attributes, then "_" attributes.
  const holders = [
    attribution,
    fields.filter((m) => !ATTRIBUTION_NAMESPACES.has(m.namespace)),
    attrs.filter((a) => !a.key.startsWith("_")),
    attrs.filter((a) => a.key.startsWith("_")),
  ].map((items, rank) => ({ trusted: rank === 0, items: items.map((i) => ({ key: normalKey(i.key), value: i.value })) }));

  const rows: ConversionRow[] = [];
  for (const field of FIELDS) {
    for (const { trusted, items } of holders) {
      const keys = trusted && field.bare ? [...field.keys, field.bare] : field.keys;
      const found = keys.map((key) => items.find((i) => i.key === key)).find(Boolean);
      const value = found && displayValue(found.value, ADDRESS_FIELDS.has(field.id));
      if (value) {
        rows.push({ id: field.id, label: field.label, value });
        break;
      }
    }
  }

  const networks = Object.entries(CLICK_IDS).filter(([key]) => holders.some((h) => h.items.some((i) => i.key === key))).map(([, name]) => name);
  if (networks.length) rows.push({ id: "ad-click", label: "Ad click", value: networks.join(", ") });

  for (const m of attribution) {
    const key = normalKey(m.key);
    if (NAMED_KEYS.has(key)) continue;
    const value = displayValue(m.value, false);
    if (value) rows.push({ id: `${m.namespace}.${m.key}`, label: sentence(key), value });
  }
  return rows;
}
