// Validation of a pixel batch. A bad event is rejected on its own (the rest of the batch is kept); a bad batch is refused whole.
import type { ConsentCategories } from "../db/schema.ts";
import { isStandardEvent } from "../../packages/pixel/src/types.ts";
import { CAMPAIGN_PARAMS, cleanUrlFields } from "../../packages/pixel/src/url.ts";

export const MAX_BATCH_EVENTS = 100;
export const MAX_BODY_BYTES = 512 * 1024;
export const MAX_CONSENT_BYTES = 32 * 1024;
/** Checkout sends one event per beacon. Bound the session lookup and the handler equally. */
export const MAX_CHECKOUT_BEACON_BYTES = 64 * 1024;
const MAX_DATA_BYTES = 64 * 1024;
const MAX_CONTEXT_BYTES = 16 * 1024;
export const MAX_AGE_MS = 7 * 24 * 3_600_000;
export const MAX_SKEW_MS = 5 * 60_000;

export type CollectedEvent = { eventId: string; name: string; clientId: string | null; sessionId: string | null; occurredAt: Date; context: Record<string, unknown>; data: Record<string, unknown> };
export type Rejection = { index: number; reason: string };
export class BatchError extends Error {
  readonly status: 400 | 401 | 403 | 413;
  constructor(status: BatchError["status"], message: string) { super(message); this.status = status; }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v ?? null));

/** Keys whose values identify a person. The pixel's checkout events carry them (Shopify's do); the collector never stores them. */
const PII_KEYS = new Set(["email", "phone", "phonenumber", "firstname", "lastname", "fullname", "name", "address1", "address2", "zip", "zipcode", "postalcode", "street", "company", "token", "customer"]);
/** The payload with every personal key dropped, at any depth (a country, a province or a city stays: those are not identifying alone). */
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => !PII_KEYS.has(k.toLowerCase().replace(/[^a-z0-9]/g, ""))).map(([k, v]) => [k, redact(v)]));
}

const CAMPAIGN_FIELDS = [...CAMPAIGN_PARAMS, "name", "campaign", "source", "medium", "term", "content", "id", "promo", "promo_code", "promo_id", "promo_name"];
const CLICK_FIELDS = ["gclid", "gbraid", "wbraid", "fbclid", "fbc", "fbp", "ttclid", "epik", "sccid", "msclkid", "twclid", "rdt_cid", "aleid", "alart"];

function strings(input: Record<string, unknown>, keys: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && [...value].length <= 512 && !/@|%40/.test(value)) out[key] = value;
  }
  return out;
}

function cleanContext(input: unknown, consent: ConsentCategories, country?: string): Record<string, unknown> {
  if (!isObject(input)) return {};
  // Only the checkout server can supply match signals. Campaign names need a narrower policy than generic PII redaction.
  const { match: _match, archway, ...rest } = input;
  const context = cleanUrlFields(redact(rest) as Record<string, unknown>, consent);
  if (!isObject(archway)) return context;

  const local = isObject(archway.consent) && archway.consent.region;
  const region = typeof local === "string" && /^[A-Z]{2}(?:-[A-Z0-9]{1,3})?$/.test(local) ? local : country;
  const { v, sequence, client_id_source, is_first_order, campaign, click_ids } = archway;
  context.archway = {
    ...strings(archway, ["v", "protocol", "core_event_id"]),
    ...(typeof v === "number" && Number.isSafeInteger(v) && { v }),
    ...(typeof sequence === "number" && Number.isSafeInteger(sequence) && sequence >= 0 && { sequence }),
    ...((client_id_source === "cookie" || client_id_source === "created" || client_id_source === "memory") && { client_id_source }),
    ...(typeof is_first_order === "boolean" && { is_first_order }),
    consent: region ? { ...consent, region } : consent,
    ...(isObject(campaign) && { campaign: strings(campaign, CAMPAIGN_FIELDS) }),
    ...(consent.marketing && isObject(click_ids) && { click_ids: strings(click_ids, CLICK_FIELDS) }),
  };
  return context;
}

/** The batch the body holds. Throws BatchError for a batch that cannot be read or that has no analytics consent. */
export function parseBatch(raw: unknown, now: Date, opts: { assumeConsent?: boolean; region?: string; extraEvents?: ReadonlySet<string> } = {}): { token?: string; cookieClientId?: string; events: { index: number; event?: CollectedEvent; reason?: string }[] } {
  if (!isObject(raw)) throw new BatchError(400, "the body must be a JSON object");
  // ARCHWAY_DEV_ASSUME_CONSENT (src/ops/deployment.ts): a consent value the batch does not give counts as granted. A value it gives still decides.
  const given = isObject(raw.consent) ? raw.consent : {};
  const granted = (name: "analytics" | "marketing") => given[name] === true || (given[name] === undefined && opts.assumeConsent === true);
  // Consent is checked here as well as in the pixel: a client that skips the pixel is still refused.
  if (!granted("analytics")) throw new BatchError(403, "analytics consent is required");
  const consent = { analytics: true, marketing: granted("marketing"), preferences: given.preferences === true, sale_of_data: given.sale_of_data === true };
  if (!Array.isArray(raw.events) || raw.events.length === 0) throw new BatchError(400, "events must be a non-empty array");
  if (raw.events.length > MAX_BATCH_EVENTS) throw new BatchError(413, `at most ${MAX_BATCH_EVENTS} events per batch`);
  let cookieClientId: string | undefined;
  const events = raw.events.map((e, index) => {
    const reason = problem(e, now, opts.extraEvents);
    if (reason) return { index, reason };
    const x = e as Record<string, unknown>;
    if (!cookieClientId && typeof x.clientId === "string" && /^[A-Za-z0-9._-]{8,128}$/.test(x.clientId)) cookieClientId = x.clientId;
    return {
      index,
      event: {
        eventId: x.event_id as string, name: x.name as string, clientId: typeof x.clientId === "string" ? x.clientId.slice(0, 128) : null,
        sessionId: typeof x.sessionId === "string" ? x.sessionId.slice(0, 128) : null, occurredAt: new Date(x.timestamp as string),
        context: cleanContext(x.context, consent, opts.region),
        data: cleanUrlFields(redact(isObject(x.data) ? x.data : {}) as Record<string, unknown>, consent),
      },
    };
  });
  return { token: typeof raw.token === "string" ? raw.token : undefined, cookieClientId, events };
}

function problem(e: unknown, now: Date, extraEvents?: ReadonlySet<string>): string | null {
  if (!isObject(e)) return "not an object";
  if (typeof e.event_id !== "string" || !/^[A-Za-z0-9_.:-]{8,128}$/.test(e.event_id)) return "event_id must be 8 to 128 letters, digits or _ . : -";
  if (typeof e.name !== "string" || !(isStandardEvent(e.name) || extraEvents?.has(e.name))) return "name is not a standard event";
  if (typeof e.timestamp !== "string" || Number.isNaN(Date.parse(e.timestamp))) return "timestamp must be an ISO date";
  const t = Date.parse(e.timestamp);
  if (t > now.getTime() + MAX_SKEW_MS) return "timestamp is in the future";
  if (t < now.getTime() - MAX_AGE_MS) return "timestamp is older than 7 days";
  if (e.data !== undefined && (!isObject(e.data) || size(e.data) > MAX_DATA_BYTES)) return "data must be an object at most 64 KB";
  if (e.context !== undefined && (!isObject(e.context) || size(e.context) > MAX_CONTEXT_BYTES)) return "context must be an object at most 16 KB";
  return null;
}
