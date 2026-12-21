// Location search and lookup (dev.ucp.common.location.search / .lookup; tools search_locations and lookup_locations), UCP 2026-08-25.
//
// A shop's locations are private by default: an address can be a home or a warehouse. A location appears here only when the merchant opts it in with the
// metafield `ucp.public` = true (set with the admin API's location metafields). The metafields `ucp.geo`, `ucp.timezone`, `ucp.hours`, `ucp.exception_hours`
// and `ucp.amenities` carry the fields the shop's location record has no column for. A location that lacks `geo` never matches `distance`; one that lacks
// usable hours never matches `filters.hours`; one that lacks an amenity never matches `filters.amenities`. Each is the specification's "non-match, not an error".
//
// Not served, and refused with an actionable error as the specification requires (never ignored, never broadened): `serves` (the shop publishes no service
// area) and any filter other than hours, amenities and items. `filters.items` answers yes or no per item from the shop's stock at that location. It never
// returns a quantity, and it counts only items the storefront shows, so it cannot open an unpublished product's stock.
import { and, eq, inArray, sql } from "drizzle-orm";
import { inventoryLevels, locations, metafields, variants } from "../db/schema.ts";
import { inboundGid, parseGid } from "../format.ts";
import { CAP, ucp } from "./envelope.ts";
import type { Message } from "./envelope.ts";
import { fitsBigint, InvalidParams, resolveIds } from "./catalog.ts";
import type { CatalogDeps } from "./catalog.ts";
import { withOrg } from "../db/org-scope.ts";

type Json = Record<string, any>;

const DEFAULT_PAGE = 10;
const MAX_PAGE = 50;
export const LOOKUP_BATCH_LIMIT = 25;
const MAX_ITEMS = 50;
const MAX_AMENITIES_FILTER = 25;
const MAX_QUERY = 1000;
const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] as const;
const REVERSE_DOMAIN = /^[a-z][a-z0-9-]*(\.[a-z0-9][a-z0-9_-]*)+$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?([Zz]|[+-]([01]\d|2[0-3]):[0-5]\d)$/;
const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

export const locationGid = (id: string) => `gid://shopify/Location/${id}`;
const LOCATION_GID = /^gid:\/\/shopify\/Location\/([0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})$/;
/** A canonical location id, or null. Anything else (a number, another resource's id, text) names no location of ours. */
export function locationIdOf(value: string): string | null {
  return LOCATION_GID.exec(inboundGid(value))?.[1].toLowerCase() ?? null;
}

// ---- the merchant's data: what is published and in what shape -------------------------------------------

type Interval = { opens: string; closes: string };
type Daily = Interval & { day: (typeof DAYS)[number] };
type Exception = { valid_from: string; valid_through: string; opens?: string; closes?: string; title?: string };
export type PublicLocation = {
  id: string; name: string; address: Json;
  geo?: { latitude: number; longitude: number }; timezone?: string; hours?: Daily[]; exceptions?: Exception[]; amenities?: Record<string, { description: string }>;
};

const parseJson = (text: string): unknown => { try { return JSON.parse(text); } catch { return undefined; } };
const validZone = (zone: unknown): zone is string => {
  if (typeof zone !== "string" || !zone) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return true; } catch { return false; }
};
const validInterval = (o: Json) => typeof o.opens === "string" && typeof o.closes === "string" && TIME.test(o.opens) && TIME.test(o.closes) && o.opens !== o.closes;
const validDate = (s: unknown): s is string => typeof s === "string" && DATE.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);

function readHours(value: unknown): Daily[] | undefined {
  if (!Array.isArray(value) || value.length > 100) return undefined;
  const out: Daily[] = [];
  for (const h of value) {
    if (!isObject(h) || !DAYS.includes(h.day) || !validInterval(h)) return undefined;
    out.push({ day: h.day, opens: h.opens, closes: h.closes });
  }
  return out;
}

/** Exception rules: bounds in order, a full closure stands alone, and ranges that intersect must be identical (the specification calls anything else invalid). Invalid data is not published. */
function readExceptions(value: unknown): Exception[] | undefined {
  if (!Array.isArray(value) || value.length > 200) return undefined;
  const out: Exception[] = [];
  for (const e of value) {
    if (!isObject(e) || !validDate(e.valid_from) || !validDate(e.valid_through) || e.valid_from > e.valid_through) return undefined;
    const timed = e.opens !== undefined || e.closes !== undefined;
    if (timed && !validInterval(e)) return undefined;
    out.push({ valid_from: e.valid_from, valid_through: e.valid_through, ...(timed ? { opens: e.opens, closes: e.closes } : {}), ...(typeof e.title === "string" ? { title: e.title } : {}) });
  }
  for (const [i, a] of out.entries()) for (const b of out.slice(i + 1)) {
    const intersect = a.valid_from <= b.valid_through && b.valid_from <= a.valid_through;
    if (!intersect) continue;
    const identical = a.valid_from === b.valid_from && a.valid_through === b.valid_through;
    if (!identical || a.opens === undefined || b.opens === undefined) return undefined;
  }
  return out;
}

function readAmenities(value: unknown): Record<string, { description: string }> | undefined {
  if (!isObject(value) || Object.keys(value).length > 100) return undefined;
  const out: Record<string, { description: string }> = {};
  for (const [k, v] of Object.entries(value)) {
    const description = typeof v === "string" ? v : isObject(v) ? v.description : undefined;
    if (!REVERSE_DOMAIN.test(k) || typeof description !== "string" || !description.trim()) return undefined;
    out[k] = { description: description.trim() };
  }
  return out;
}

const postalAddress = (a: Record<string, string | null>) => {
  const pick = (k: string) => (typeof a[k] === "string" && a[k] ? a[k]! : undefined);
  const out = { street_address: pick("address1"), extended_address: pick("address2"), address_locality: pick("city"), address_region: pick("provinceCode"), postal_code: pick("zip"), address_country: pick("countryCode") };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
};

/** Every location the merchant has made public, as the response shows it. Reads this shop's rows only. */
export async function publicLocations(deps: Pick<CatalogDeps, "db" | "orgId">, only?: string[]): Promise<PublicLocation[]> {
  const rows = await deps.db.select({ id: locations.id, name: locations.name, address: locations.address }).from(locations)
    .where(and(eq(locations.orgId, deps.orgId), eq(locations.active, true), ...(only ? [inArray(locations.id, only)] : [])));
  if (!rows.length) return [];
  const meta = await deps.db.select({ ownerId: metafields.ownerId, key: metafields.key, value: metafields.value }).from(metafields)
    .where(and(eq(metafields.orgId, deps.orgId), eq(metafields.ownerType, "LOCATION"), eq(metafields.namespace, "ucp"), inArray(metafields.ownerId, rows.map((r) => r.id))));
  const byOwner = new Map<string, Map<string, string>>();
  for (const m of meta) byOwner.set(m.ownerId, (byOwner.get(m.ownerId) ?? new Map()).set(m.key, m.value));
  const out: PublicLocation[] = [];
  for (const r of rows) {
    const m = byOwner.get(r.id);
    if (m?.get("public")?.trim().toLowerCase() !== "true") continue;
    const loc: PublicLocation = { id: r.id, name: r.name, address: postalAddress(r.address) };
    const geo = parseJson(m.get("geo") ?? "");
    if (isObject(geo) && typeof geo.latitude === "number" && typeof geo.longitude === "number" && Math.abs(geo.latitude) <= 90 && Math.abs(geo.longitude) <= 180) loc.geo = { latitude: geo.latitude, longitude: geo.longitude };
    const amenities = m.has("amenities") ? readAmenities(parseJson(m.get("amenities")!)) : undefined;
    if (amenities) loc.amenities = amenities;
    // A schedule is published only with the timezone that gives it meaning, and only when it follows the specification's rules.
    const zone = m.get("timezone")?.trim();
    const hours = m.has("hours") ? readHours(parseJson(m.get("hours")!)) : undefined;
    const exceptions = m.has("exception_hours") ? readExceptions(parseJson(m.get("exception_hours")!)) : undefined;
    if (validZone(zone) && (hours || exceptions)) { loc.timezone = zone; if (hours) loc.hours = hours; if (exceptions) loc.exceptions = exceptions; }
    out.push(loc);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

const view = (l: PublicLocation): Json => ({
  id: locationGid(l.id), name: l.name, ...(Object.keys(l.address).length ? { address: l.address } : {}),
  ...(l.geo ? { geo: l.geo } : {}), ...(l.amenities ? { amenities: l.amenities } : {}),
  ...(l.hours ? { hours: l.hours } : {}), ...(l.exceptions ? { exception_hours: l.exceptions } : {}), ...(l.timezone ? { timezone: l.timezone } : {}),
});

// ---- the request: every part checked before anything is read -------------------------------------------

type Request = {
  query: string; distance?: { lat: number; lon: number; max: number }; openAt?: Date; amenities?: string[]; items?: string[]; limit: number; offset: number;
};

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Throws InvalidParams, naming the field, for anything the specification says to refuse. */
function parseRequest(raw: unknown, lookup: boolean): Request {
  if (!isObject(raw)) throw new InvalidParams("location is required and must be an object");
  const known = new Set(["query", "context", "signals", "distance", "serves", "filters", "pagination", ...(lookup ? ["ids"] : [])]);
  for (const k of Object.keys(raw)) if (!known.has(k)) throw new InvalidParams(`location.${k} is not supported; supported: ${[...known].join(", ")}`);
  if (raw.query !== undefined && (typeof raw.query !== "string" || raw.query.length > MAX_QUERY)) throw new InvalidParams(`location.query must be text of at most ${MAX_QUERY} characters`);
  for (const k of ["context", "signals"]) if (raw[k] !== undefined && !isObject(raw[k])) throw new InvalidParams(`location.${k} must be an object`);
  const req: Request = { query: raw.query ?? "", limit: DEFAULT_PAGE, offset: 0 };

  if (raw.distance !== undefined) {
    const d = raw.distance;
    if (!isObject(d) || !isObject(d.center) || !finite(d.center.latitude) || !finite(d.center.longitude) || !finite(d.max)
      || Math.abs(d.center.latitude) > 90 || Math.abs(d.center.longitude) > 180 || d.max < 0) {
      throw new InvalidParams("location.distance needs center { latitude, longitude } in WGS 84 degrees and max, a distance in meters of zero or more. The center is never taken from context or signals");
    }
    req.distance = { lat: d.center.latitude, lon: d.center.longitude, max: d.max };
  }
  if (raw.serves !== undefined) {
    const s = raw.serves;
    if (!isObject(s) || Object.keys(s).length !== 1) throw new InvalidParams("location.serves must name exactly one target: point or address");
    const [target] = Object.keys(s);
    if (target === "point") {
      if (!isObject(s.point) || !finite(s.point.latitude) || !finite(s.point.longitude)) throw new InvalidParams("location.serves.point needs latitude and longitude");
    } else if (target === "address") {
      const a = s.address;
      if (!isObject(a) || !["address_country", "address_region", "postal_code"].some((k) => typeof a[k] === "string" && a[k].trim())) throw new InvalidParams("location.serves.address needs at least one of address_country, address_region, postal_code");
    } else {
      throw new InvalidParams(`location.serves.${target} is not a service target this shop negotiated`);
    }
    // Well formed, but this shop publishes no service area, so it cannot say what a location serves. The specification forbids ignoring the relation or broadening the answer.
    throw new InvalidParams("location.serves is not supported: this shop does not publish a service area for its locations. Use location.distance, or filters, instead");
  }
  if (raw.filters !== undefined) {
    const f = raw.filters;
    if (!isObject(f)) throw new InvalidParams("location.filters must be an object");
    for (const k of Object.keys(f)) if (!["hours", "amenities", "items"].includes(k)) throw new InvalidParams(`location.filters.${k} is not supported; supported: hours, amenities, items`);
    if (f.hours !== undefined) {
      if (!isObject(f.hours) || typeof f.hours.open_at !== "string" || !INSTANT.test(f.hours.open_at) || Number.isNaN(Date.parse(f.hours.open_at))) throw new InvalidParams("location.filters.hours.open_at must be an RFC 3339 instant with Z or a numeric offset, such as 2026-12-24T17:00:00Z");
      req.openAt = new Date(f.hours.open_at);
    }
    if (f.amenities !== undefined) {
      if (!Array.isArray(f.amenities) || !f.amenities.length || f.amenities.length > MAX_AMENITIES_FILTER || f.amenities.some((a) => typeof a !== "string" || !REVERSE_DOMAIN.test(a))) {
        throw new InvalidParams(`location.filters.amenities must be 1 to ${MAX_AMENITIES_FILTER} reverse-domain identifiers such as dev.ucp.amenity.shopping.in_store_pickup`);
      }
      req.amenities = [...new Set(f.amenities as string[])];
    }
    if (f.items !== undefined) {
      if (!Array.isArray(f.items) || !f.items.length || f.items.length > MAX_ITEMS || f.items.some((i) => typeof i !== "string" || !i) || new Set(f.items).size !== f.items.length) {
        throw new InvalidParams(`location.filters.items must be 1 to ${MAX_ITEMS} distinct variant ids`);
      }
      req.items = f.items as string[];
    }
  }
  if (raw.pagination !== undefined) {
    const p = raw.pagination;
    if (lookup) throw new InvalidParams("location.pagination is not part of lookup");
    if (!isObject(p)) throw new InvalidParams("location.pagination must be an object");
    if (p.limit !== undefined) { if (!Number.isInteger(p.limit) || p.limit < 1) throw new InvalidParams("location.pagination.limit must be a whole number of at least 1"); req.limit = Math.min(p.limit, MAX_PAGE); }
    if (p.cursor !== undefined) req.offset = decodeCursor(p.cursor);
  }
  return req;
}

const encodeCursor = (offset: number) => Buffer.from(JSON.stringify({ o: offset })).toString("base64");
function decodeCursor(cursor: unknown): number {
  try {
    const n = JSON.parse(Buffer.from(String(cursor), "base64").toString("utf8")).o;
    if (Number.isInteger(n) && n >= 0) return n;
  } catch { /* fall through */ }
  throw new InvalidParams("location.pagination.cursor is not one this server issued");
}

// ---- the predicates -----------------------------------------------------------------------------------

/** Shortest distance in meters over the WGS 84 ellipsoid (Vincenty's inverse formula). Near-antipodal points, where it does not converge, are reported as the largest distance there is. */
export function geodesicMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const a = 6378137, f = 1 / 298.257223563, b = (1 - f) * a, rad = Math.PI / 180;
  const U1 = Math.atan((1 - f) * Math.tan(lat1 * rad)), U2 = Math.atan((1 - f) * Math.tan(lat2 * rad));
  const L = (lon2 - lon1) * rad;
  const sinU1 = Math.sin(U1), cosU1 = Math.cos(U1), sinU2 = Math.sin(U2), cosU2 = Math.cos(U2);
  let lambda = L, sinSigma = 0, cosSigma = 0, sigma = 0, cos2Alpha = 0, cos2SigmaM = 0;
  for (let i = 0; i < 200; i++) {
    const sinL = Math.sin(lambda), cosL = Math.cos(lambda);
    sinSigma = Math.hypot(cosU2 * sinL, cosU1 * sinU2 - sinU1 * cosU2 * cosL);
    if (sinSigma === 0) return 0;
    cosSigma = sinU1 * sinU2 + cosU1 * cosU2 * cosL;
    sigma = Math.atan2(sinSigma, cosSigma);
    const sinAlpha = (cosU1 * cosU2 * sinL) / sinSigma;
    cos2Alpha = 1 - sinAlpha * sinAlpha;
    cos2SigmaM = cos2Alpha === 0 ? 0 : cosSigma - (2 * sinU1 * sinU2) / cos2Alpha;
    const C = (f / 16) * cos2Alpha * (4 + f * (4 - 3 * cos2Alpha));
    const next = L + (1 - C) * f * sinAlpha * (sigma + C * sinSigma * (cos2SigmaM + C * cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM)));
    if (Math.abs(next - lambda) < 1e-12) { lambda = next; break; }
    lambda = next;
    if (Math.abs(lambda) > Math.PI) return Math.PI * a;
    if (i === 199) return Math.PI * a;
  }
  const u2 = (cos2Alpha * (a * a - b * b)) / (b * b);
  const A = 1 + (u2 / 16384) * (4096 + u2 * (-768 + u2 * (320 - 175 * u2)));
  const B = (u2 / 1024) * (256 + u2 * (-128 + u2 * (74 - 47 * u2)));
  const dSigma = B * sinSigma * (cos2SigmaM + (B / 4) * (cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM) - (B / 6) * cos2SigmaM * (-3 + 4 * sinSigma * sinSigma) * (-3 + 4 * cos2SigmaM * cos2SigmaM)));
  return b * A * (sigma - dSigma);
}

const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** The instant as the location's local date, weekday and minute of the day. */
function localParts(instant: Date, zone: string) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", weekday: "long", hour: "2-digit", minute: "2-digit" }).formatToParts(instant);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return { date: `${get("year")}-${get("month")}-${get("day")}`, minute: Number(get("hour")) * 60 + Number(get("minute")) };
}
const weekdayOf = (date: string) => DAYS[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7];

/** Intervals that begin on a local date: the exception's when one covers the date, otherwise the weekly schedule's. `null` means the schedule cannot say. */
function intervalsOn(l: PublicLocation, date: string): Interval[] | null {
  const covering = (l.exceptions ?? []).filter((e) => e.valid_from <= date && date <= e.valid_through);
  if (covering.length) return covering.filter((e) => e.opens !== undefined).map((e) => ({ opens: e.opens!, closes: e.closes! }));
  if (!l.hours) return null;
  return l.hours.filter((h) => h.day === weekdayOf(date));
}
const covered = (l: PublicLocation, date: string) => (l.exceptions ?? []).some((e) => e.valid_from <= date && date <= e.valid_through);

/** Open at this instant? Only a yes the schedule can establish counts. 00:00-23:59 is the whole date; closes before opens runs past midnight (and ends at local midnight if an exception governs the next date). */
export function openAt(l: PublicLocation, instant: Date): boolean {
  if (!l.timezone) return false;
  const { date, minute } = localParts(instant, l.timezone);
  const today = intervalsOn(l, date);
  if (today?.some((i) => (i.opens === "00:00" && i.closes === "23:59") || (minutes(i.closes) > minutes(i.opens) ? minute >= minutes(i.opens) && minute < minutes(i.closes) : minute >= minutes(i.opens)))) return true;
  if (covered(l, date)) return false;
  const yesterday = intervalsOn(l, addDays(date, -1));
  return !!yesterday?.some((i) => minutes(i.closes) < minutes(i.opens) && minute < minutes(i.closes));
}

/** Variant ids (the shop's own uuids) the storefront shows, from the ids the caller named. Anything else is not a variant of this shop. */
async function visibleVariants(deps: CatalogDeps, ids: string[]): Promise<string[] | null> {
  const out: string[] = [];
  for (const id of ids) {
    const g = parseGid(id);
    if (!g || g.type !== "ProductVariant" || !fitsBigint(g.id)) return null;
    const hit = (await resolveIds(deps, [id])).get(id);
    if (!hit?.variant) return null;
    out.push(hit.variant.id);
  }
  return out;
}

/** Location ids where every variant can currently be provided: untracked or sell-past-zero variants everywhere, stock-limited ones where something sellable is left. */
async function locationsWithItems(deps: CatalogDeps, variantIds: string[]): Promise<Set<string> | null> {
  const rows = await deps.db.select({ id: variants.id, tracked: variants.inventoryTracked, policy: variants.inventoryPolicy }).from(variants)
    .where(and(eq(variants.orgId, deps.orgId), inArray(variants.id, variantIds)));
  if (rows.length !== new Set(variantIds).size) return null;
  const stock = await deps.db.select({ variantId: inventoryLevels.variantId, locationId: inventoryLevels.locationId }).from(inventoryLevels)
    .where(and(eq(inventoryLevels.orgId, deps.orgId), inArray(inventoryLevels.variantId, variantIds), sql`${inventoryLevels.onHand} - ${inventoryLevels.committed} - ${inventoryLevels.reserved} > 0`));
  const here = new Map<string, Set<string>>();
  for (const s of stock) here.set(s.locationId, (here.get(s.locationId) ?? new Set()).add(s.variantId));
  const limited = rows.filter((r) => r.tracked && r.policy !== "continue").map((r) => r.id);
  const all = await deps.db.select({ id: locations.id }).from(locations).where(eq(locations.orgId, deps.orgId));
  return new Set(all.filter((l) => limited.every((v) => here.get(l.id)?.has(v))).map((l) => l.id));
}

async function refine(deps: CatalogDeps, req: Request, candidates: PublicLocation[]): Promise<PublicLocation[]> {
  let out = candidates;
  if (req.distance) {
    const d = req.distance;
    out = out.filter((l) => l.geo && geodesicMeters(d.lat, d.lon, l.geo.latitude, l.geo.longitude) <= d.max);
  }
  if (req.openAt) { const at = req.openAt; out = out.filter((l) => openAt(l, at)); }
  if (req.amenities) { const want = req.amenities; out = out.filter((l) => want.every((a) => l.amenities && Object.hasOwn(l.amenities, a))); }
  if (req.items) {
    const ids = await visibleVariants(deps, req.items);
    const where = ids ? await locationsWithItems(deps, ids) : null;
    out = where ? out.filter((l) => where.has(l.id)) : [];
  }
  return out;
}

const QUERY_STOP = new Set(["the", "a", "an", "near", "me", "nearby", "closest", "nearest", "in", "at", "of", "for", "to", "that", "with", "and", "or", "my", "any", "where", "can", "i", "find", "is", "there", "are"]);
const tokens = (text: string) => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1 && !QUERY_STOP.has(w));

/** Free text only ranks and narrows by words the location carries; it never creates a distance, a serves relation or a filter. */
function rank(candidates: PublicLocation[], query: string): PublicLocation[] {
  const words = tokens(query);
  if (!words.length) return candidates;
  const scored = candidates.map((l) => {
    const hay = tokens([l.name, ...Object.values(l.address).map(String), ...Object.values(l.amenities ?? {}).map((a) => a.description)].join(" "));
    const stems = new Set(hay.map((w) => w.replace(/(es|s)$/, "")));
    return { l, n: words.filter((w) => stems.has(w.replace(/(es|s)$/, ""))).length };
  });
  return scored.filter((s) => s.n > 0).sort((a, b) => b.n - a.n || a.l.name.localeCompare(b.l.name)).map((s) => s.l);
}

// ---- the tools ----------------------------------------------------------------------------------------

/** searchLocations, bound to the shop in `deps.orgId` (db/org-scope.ts). */
export function searchLocations(deps: CatalogDeps, args: Json) {
  return withOrg(deps.orgId, () => searchLocationsOnce(deps, args));
}

async function searchLocationsOnce(deps: CatalogDeps, args: Json) {
  const req = parseRequest(args.location, false);
  const found = rank(await refine(deps, req, await publicLocations(deps)), req.query);
  const page = found.slice(req.offset, req.offset + req.limit);
  const more = req.offset + page.length < found.length;
  return {
    ucp: ucp(CAP.locationSearch),
    locations: page.map(view),
    pagination: { has_next_page: more, ...(more ? { cursor: encodeCursor(req.offset + page.length) } : {}), total_count: found.length },
  };
}

/** lookupLocations, bound to the shop in `deps.orgId` (db/org-scope.ts). */
export function lookupLocations(deps: CatalogDeps, args: Json) {
  return withOrg(deps.orgId, () => lookupLocationsOnce(deps, args));
}

async function lookupLocationsOnce(deps: CatalogDeps, args: Json) {
  const loc = args.location;
  if (!isObject(loc) || !Array.isArray(loc.ids) || !loc.ids.length || loc.ids.some((i) => typeof i !== "string")) throw new InvalidParams("location.ids must be a non-empty array of location ids");
  const req = parseRequest(loc, true);
  const ids = (loc.ids as string[]).map(inboundGid);
  const distinct = [...new Set(ids)];
  const used = distinct.slice(0, LOOKUP_BATCH_LIMIT);
  const messages: Message[] = [];
  if (distinct.length > used.length) messages.push({ type: "info", code: "batch_limit_applied", content: `At most ${LOOKUP_BATCH_LIMIT} distinct ids are looked up per request; the first ${LOOKUP_BATCH_LIMIT} were, and ${distinct.length - used.length} were not processed. Send them in another request.` });
  const parsed = used.map((id) => ({ id, uuid: locationIdOf(id) }));
  const shown = new Map((await publicLocations(deps, parsed.flatMap((p) => (p.uuid ? [p.uuid] : [])))).map((l) => [l.id, l]));
  // One uuid can arrive in two spellings; the location is returned once, with one `inputs` entry per id that named it.
  const inputs = new Map<string, { id: string }[]>();
  for (const { id, uuid } of parsed) {
    if (!uuid || !shown.has(uuid)) { messages.push({ type: "info", code: "not_found", content: id, path: `$.location.ids[${ids.indexOf(id)}]` }); continue; }
    inputs.set(uuid, [...(inputs.get(uuid) ?? []), { id }]);
  }
  const kept = await refine(deps, req, [...inputs.keys()].map((k) => shown.get(k)!));
  return {
    ucp: ucp(CAP.locationLookup),
    locations: kept.map((l) => ({ ...view(l), inputs: inputs.get(l.id)! })),
    ...(messages.length ? { messages } : {}),
  };
}
