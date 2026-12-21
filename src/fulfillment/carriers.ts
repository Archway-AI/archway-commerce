// Carriers: which one a tracking number belongs to, and where its tracking page is. A registry (one row per carrier), not branches.
//
// Detection returns a carrier only when exactly one carrier's pattern matches. A number that fits two (an 11-digit number is a DHL Express or
// a GLS parcel) or none gives null: guessing a wrong tracking page is worse than asking the merchant to pick the company. Whatever a person
// types always wins over what is detected, and an explicit null clears it.
//
// Company names are Shopify's own (the list on FulfillmentTrackingInfo), so webhooks and the Admin API agree with Shopify's.
//
// Sources of the number formats (public, MIT or the carrier's own documents):
//   * https://github.com/jkeen/tracking_number_data  couriers/ups.json, usps.json, fedex.json, dhl.json, canadapost.json, dpd.json, s10.json
//   * UPU S10 standard (international postal items: 2 letters, 8 digits and a check digit, 2 letter country of origin), the check digit with weights 8,6,4,2,3,5,9,7
//   * USPS Publication 199 (IMpb: 20 to 34 digits, application ids 91 to 95); FedEx Ground 96 (22 digits); UPS 1Z (18 characters)
//   * PostNL barcodes for domestic parcels: `3S` and four letters then digits
// Tracking page templates are the carriers' public tracking pages, checked 2026-12.
export type CarrierKey = "ups" | "usps" | "fedex" | "dhl_express" | "royal_mail" | "canada_post" | "australia_post" | "postnl" | "dpd" | "gls";

type Pattern = { name: string; test: (n: string) => boolean; source: string };
export type Carrier = { key: CarrierKey; company: string; aliases: string[]; patterns: Pattern[]; url: (number: string) => string };

const digits = (re: RegExp) => (n: string) => re.test(n);
const JKEEN = "jkeen/tracking_number_data";

/** UPU S10: AA123456785BB. The check digit is 11 minus the weighted sum modulo 11 (10 becomes 0, 11 becomes 5). */
export function s10Valid(n: string): boolean {
  const m = /^([A-Z]{2})(\d{8})(\d)([A-Z]{2})$/.exec(n);
  if (!m) return false;
  const weights = [8, 6, 4, 2, 3, 5, 9, 7];
  const sum = [...m[2]].reduce((acc, d, i) => acc + Number(d) * weights[i], 0);
  const rest = 11 - (sum % 11);
  const check = rest === 10 ? 0 : rest === 11 ? 5 : rest;
  return check === Number(m[3]);
}
const s10 = (country: string): Pattern => ({ name: `S10 item from ${country}`, test: (n) => s10Valid(n) && n.endsWith(country), source: `UPU S10; ${JKEEN} couriers/s10.json` });

const enc = encodeURIComponent;
export const CARRIERS: Carrier[] = [
  { key: "ups", company: "UPS", aliases: ["united parcel service"], url: (n) => `https://www.ups.com/track?loc=en_US&tracknum=${enc(n)}`,
    patterns: [{ name: "UPS 1Z", test: digits(/^1Z[0-9A-Z]{16}$/), source: `${JKEEN} couriers/ups.json` }] },
  { key: "usps", company: "USPS", aliases: ["united states postal service", "us postal service"], url: (n) => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${enc(n)}`,
    patterns: [
      { name: "USPS IMpb 22", test: digits(/^9[1-5]\d{20}$/), source: `${JKEEN} couriers/usps.json (IMpb, application ids 91-95)` },
      { name: "USPS IMpb with routing code", test: digits(/^420\d{5}(?:\d{4})?9[1-5]\d{20}$/), source: `${JKEEN} couriers/usps.json` },
      { name: "USPS 20", test: digits(/^\d{20}$/), source: `${JKEEN} couriers/usps.json (USPS 20)` },
      s10("US"),
    ] },
  { key: "fedex", company: "FedEx", aliases: ["federal express"], url: (n) => `https://www.fedex.com/fedextrack/?trknbr=${enc(n)}`,
    patterns: [
      { name: "FedEx Express 12", test: digits(/^\d{12}$/), source: `${JKEEN} couriers/fedex.json` },
      { name: "FedEx Ground 15", test: digits(/^\d{15}$/), source: `${JKEEN} couriers/fedex.json` },
      { name: "FedEx Ground 96", test: digits(/^96\d{20}$/), source: `${JKEEN} couriers/fedex.json` },
    ] },
  { key: "dhl_express", company: "DHL Express", aliases: ["dhl"], url: (n) => `https://www.dhl.com/global-en/home/tracking/tracking-express.html?submit=1&tracking-id=${enc(n)}`,
    patterns: [
      { name: "DHL Express 10 or 11", test: digits(/^\d{10,11}$/), source: `${JKEEN} couriers/dhl.json` },
      { name: "DHL Express piece id", test: digits(/^J[A-Z]{2,3}\d{9,10}$/), source: `${JKEEN} couriers/dhl.json` },
    ] },
  { key: "royal_mail", company: "Royal Mail", aliases: [], url: (n) => `https://www.royalmail.com/track-your-item#/tracking-results/${enc(n)}`, patterns: [s10("GB")] },
  { key: "canada_post", company: "Canada Post", aliases: ["canadapost"], url: (n) => `https://www.canadapost-postescanada.ca/track-reperage/en#/search?searchFor=${enc(n)}`,
    patterns: [{ name: "Canada Post 16", test: digits(/^\d{16}$/), source: `${JKEEN} couriers/canadapost.json` }, s10("CA")] },
  { key: "australia_post", company: "Australia Post", aliases: ["auspost"], url: (n) => `https://auspost.com.au/mypost/track/#/details/${enc(n)}`, patterns: [s10("AU")] },
  { key: "postnl", company: "PostNL", aliases: ["post nl"], url: (n) => `https://postnl.nl/tracktrace/?B=${enc(n)}&D=NL&T=C`,
    patterns: [{ name: "PostNL domestic", test: digits(/^3S[A-Z]{4}\d{7,10}$/), source: "PostNL barcode format" }, s10("NL")] },
  { key: "dpd", company: "DPD", aliases: ["dpd germany", "dpd de"], url: (n) => `https://tracking.dpd.de/status/en_US/parcel/${enc(n)}`,
    patterns: [{ name: "DPD 14", test: digits(/^\d{14}$/), source: `${JKEEN} couriers/dpd.json` }] },
  // GLS parcel numbers are 11 or 12 digits, which DHL Express and FedEx already claim: GLS is never detected, but its name and page work when it is chosen.
  { key: "gls", company: "GLS", aliases: ["gls group"], url: (n) => `https://gls-group.com/EU/en/parcel-tracking?match=${enc(n)}`, patterns: [] },
];

/** How a person's number is compared: spaces and dashes out, upper case. The stored number stays as it was typed. */
export const normalizeNumber = (n: string) => n.replace(/[\s-]+/g, "").toUpperCase();

/** The one carrier whose pattern fits the number, or null (none, or more than one). */
export function detectCarrier(number: string | null | undefined): { carrier: Carrier; pattern: string } | null {
  if (!number) return null;
  const n = normalizeNumber(number);
  const hits = CARRIERS.flatMap((carrier) => {
    const p = carrier.patterns.find((x) => x.test(n));
    return p ? [{ carrier, pattern: p.name }] : [];
  });
  return hits.length === 1 ? hits[0] : null;
}

/** The carrier a company name stands for (Shopify's name, an alias, any case). */
export function carrierByCompany(company: string | null | undefined): Carrier | null {
  if (!company) return null;
  const c = company.trim().toLowerCase();
  return CARRIERS.find((x) => x.company.toLowerCase() === c || x.aliases.includes(c) || x.key === c) ?? null;
}

export type TrackingFields = { trackingCompany?: string | null; trackingNumber?: string | null; trackingUrl?: string | null };

/**
 * The tracking a fulfilment ends up with. `given` is what a person sent: a field they sent (even null) is theirs and is kept. A field left out is
 * filled in: the company from the number's format, then the page from the company's template and the number.
 */
export function resolveTracking(given: TrackingFields): { trackingCompany: string | null; trackingNumber: string | null; trackingUrl: string | null } {
  const number = given.trackingNumber ?? null;
  const company = given.trackingCompany !== undefined ? given.trackingCompany : detectCarrier(number)?.carrier.company ?? null;
  const known = carrierByCompany(company);
  const url = given.trackingUrl !== undefined ? given.trackingUrl : number && known ? known.url(normalizeNumber(number)) : null;
  return { trackingCompany: company, trackingNumber: number, trackingUrl: url };
}
