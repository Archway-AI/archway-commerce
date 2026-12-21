// What a URL may carry out of the browser and into the collector (finding M14). A page address and a referrer can hold a password-reset token, a
// cart key, an email address or a search the shopper typed, so only the origin, the path and an allowlist of campaign parameters survive, and
// never the fragment or a user name. Advertising click ids identify one person's click, so they travel only with marketing consent
// (analytics consent alone is not enough). The pixel cleans before it sends and the collector cleans again, so an older client is covered.

/** Campaign parameters: they describe the link, not the person, and may travel with analytics consent. */
export const CAMPAIGN_PARAMS: readonly string[] = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "utm_id"];
/** Advertising click ids: kept only when marketing consent is granted. */
export const CLICK_ID_PARAMS: readonly string[] = ["gclid", "gbraid", "wbraid", "dclid", "fbclid", "msclkid", "ttclid", "twclid", "li_fat_id", "epik", "scclid", "irclickid"];

export type UrlConsent = { marketing: boolean };

const allowed = (name: string, consent: UrlConsent) => CAMPAIGN_PARAMS.includes(name) || (consent.marketing === true && CLICK_ID_PARAMS.includes(name));

function keep(params: URLSearchParams, consent: UrlConsent): string {
  const out = new URLSearchParams();
  for (const [name, value] of params) if (allowed(name.toLowerCase(), consent)) out.append(name.toLowerCase(), value.slice(0, 200));
  return out.toString();
}

/** A query string ("?a=b" or "a=b") reduced to the allowed parameters, "" or "?x=y". */
export function cleanSearch(search: string, consent: UrlConsent): string {
  const kept = keep(new URLSearchParams(search.replace(/^\?/, "").split("#")[0]), consent);
  return kept ? `?${kept}` : "";
}

/** A URL (absolute or a path) without user name, password, fragment or any query parameter that is not allowed. Text that is not a URL becomes "". */
export function cleanUrl(value: string, consent: UrlConsent): string {
  if (typeof value !== "string" || !value) return "";
  const relative = value.startsWith("/") && !value.startsWith("//");
  let url: URL;
  try { url = new URL(value, "http://relative.invalid"); } catch { return ""; }
  if (!relative && url.protocol !== "http:" && url.protocol !== "https:") return "";
  const query = cleanSearch(url.search, consent);
  return `${relative ? "" : url.origin}${url.pathname}${query}`;
}

const URL_KEYS = new Set(["href", "url", "canonical_url", "referrer", "referer", "location_href"]);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The object with every URL-valued field cleaned, at any depth: href, url, referrer and the like by value, `search` as a query, `hash` emptied. */
export function cleanUrlFields<T>(value: T, consent: UrlConsent): T {
  if (Array.isArray(value)) return value.map((v) => cleanUrlFields(v, consent)) as T;
  if (!isObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    const k = key.toLowerCase();
    if (typeof v === "string" && URL_KEYS.has(k)) out[key] = cleanUrl(v, consent);
    else if (typeof v === "string" && k === "search") out[key] = cleanSearch(v, consent);
    else if (typeof v === "string" && k === "hash") out[key] = "";
    else out[key] = cleanUrlFields(v, consent);
  }
  return out as T;
}
