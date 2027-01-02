// Agent keys need the customer_pii scope to read personal data. Owner and staff keys and the shared admin token keep their access.
// The REST middleware and the Admin GraphQL schema both redact by field name.
// A page (HTML, such as a packing slip) has no field names to redact by, so it is refused instead.
import { inboundGid } from "../format.ts";
import type { MiddlewareHandler } from "hono";
import { EVENT_CATALOGUE, isTopic } from "../events/catalogue.ts";
import { ACTION_ENTRIES } from "../events/manifest.ts";
import type { Schema } from "../events/schema.ts";
import { ACTIONS, isAction } from "./actions.ts";
import { credentialOf } from "./auth.ts";
import { isFixedSentence } from "./failure.ts";
import { sanitizeOutcomeSummary } from "./http.ts";
import type { Credential } from "./auth.ts";

/** Fields that identify or locate a person, as the admin API names them (Shopify's camelCase, and the snake_case of imported and webhook shapes). */
const PERSONAL = new Set([
  "email", "emailAddress", "customerName", "cardholderName", "displayName", "phone", "phoneNumber", "firstName", "lastName", "first_name", "last_name", "company",
  "address1", "address2", "city", "zip", "province", "provinceCode", "province_code",
  // A saved segment can contain a name or email search in a predicate value.
  "queryAst", "savedSearchText", "originalSource",
  "buyerEmail", "customerEmail", "contactEmail", "note", "customerNote", "declineNote", "holdReason", "hold_reason", "attentionReason", "attention_reason", "holdResolutionNote", "staffNote",
  "shippingAddress", "billingAddress", "deliveryAddress", "defaultAddress", "addresses",
  // Who did it, as the caller typed it: a staff member's name, or the customer's own on a privacy request (`by` of an action, a return's requestedBy, who placed or ended a hold).
  "by", "requestedBy", "holdResolvedBy", "resolvedBy", "paidBy", "cancelReservedBy", "heldBy", "held_by",
  // Who cleared a line's tax review (PR #39, orders/line-tax-review.ts): the staff member's display name.
  "clearedBy", "cleared_by",
  // A column whose whole value is about a person or typed by one: the buyer's cart and line properties (a gift message), an imported Shopify order's snapshot, the staff addresses
  // for shop notices.
  "attributes", "customAttributes", "cartMetafields", "shopifyHistory", "staffNotificationAddresses",
  // What Stripe said when a subscriber's payment failed: it can name the card, the bank and the reason for this person.
  "lastBillingError",
  // Why a carrier adjusted a label (db/0896): the carrier's words, or a person's on a manual entry.
  "adjustmentReason", "adjustment_reason",
  // A suppressed address as the shop-keyed hash of it (db/0884). The key is the shop id, so the hash can be tested against guessed addresses: it is about a customer.
  "emailHash", "email_hash",
]);

/** A key compared by its letters alone, so `postal_code`, `postalCode` and `PostalCode` are one name. */
const norm = (key: string): string => key.toLowerCase().replace(/[^a-z0-9]/g, "");
const normed = (names: readonly string[]) => new Set(names.map(norm));

/** Names that identify or locate a person under any case or style: the contact and address names the shop and its customers use, as snake_case, camelCase or one word. */
const PERSONAL_ANYWHERE = normed([
  ...PERSONAL, "postalCode", "postal", "postcode", "zipCode", "houseNumber", "houseName", "street", "streetAddress", "addressLine1", "addressLine2", "line1", "line2",
  "phoneNumber", "mobile", "mobilePhone", "telephone", "fullName", "emailAddress",
]);

/** Inside a governed request's params more names locate a person (a delivery address's coordinates, its country and region); elsewhere they describe the shop (a market, a warehouse). */
const PERSONAL_IN_PARAMS_KEYS = [
  "latitude", "longitude", "lat", "lng", "lon", "address", "country", "countryCode", "region", "state", "stateCode", "county", "district", "locality", "suburb", "neighborhood",
];
const PERSONAL_IN_PARAMS_N = new Set([...PERSONAL_ANYWHERE, ...normed(PERSONAL_IN_PARAMS_KEYS)]);
/** The readable names, for the tests that plant a canary under each. */
export const PERSONAL_IN_PARAMS: readonly string[] = [...PERSONAL, "postalCode", "postcode", "houseNumber", "street", "line1", "phoneNumber", "mobile", ...PERSONAL_IN_PARAMS_KEYS];
const isPersonalParam = (key: string): boolean => PERSONAL_IN_PARAMS_N.has(norm(key));

/** The names that make an object an address: two of them together say it is one, whatever else its keys are called. */
const ADDRESS_PARTS = normed([
  "line1", "line2", "address1", "address2", "addressLine1", "addressLine2", "street", "streetAddress", "houseNumber", "houseName", "city", "zip", "zipCode", "postal", "postalCode", "postcode",
  "province", "provinceCode", "region", "state", "stateCode", "county", "district", "locality", "country", "countryCode", "latitude", "longitude",
]);
const looksLikeAddress = (value: object): boolean => Object.keys(value).filter((k) => ADDRESS_PARTS.has(norm(k))).length >= 2;
const blank = (value: unknown): unknown => (Array.isArray(value) ? value.map(blank) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, blank(v)])) : null);

/**
 * Admin GraphQL object types whose fields share names with the personal set but describe the shop, not a customer: the shop's own email and address, a location's
 * address (the warehouse a fulfilment order is assigned to included) and a carrier's name. The name set above does not apply to them.
 */
export const SHOP_OWN_TYPES: ReadonlySet<string> = new Set(["Shop", "ShopAddress", "LocationAddress", "FulfillmentOrderAssignedLocation", "FulfillmentTrackingInfo"]);

/** References that are keys to a page showing the same personal data: the receipt at /orders/thanks is opened by the checkout session id alone, and whoever holds a payment or checkout link opens the buyer's payment page. */
const BEARER = new Set(["checkoutSessionId", "stripeCheckoutSessionId", "paymentUrl", "payment_url", "invoiceUrl", "invoice_url", "checkoutUrl", "checkout_url"]);

export const shouldRedactField = (name: string): boolean => PERSONAL_ANYWHERE.has(norm(name)) || BEARER.has(name);

/**
 * A checkout session id (Stripe's `cs_test_...` or `cs_live_...`) opens the same receipt as `checkoutSessionId`, so it is hidden wherever it sits, whatever the key is called: a transaction
 * names one as `stripeObjectId` here and as `authorization` and `payment_id` in Shopify's shape, when the order was settled with no payment intent (a free order, an unpaid session). It is
 * matched by its whole shape, not by a prefix, so a title or a note that happens to start with `cs_` is not blanked. Payment intents, charges and refunds (`pi_`, `ch_`, `re_`) open nothing and show.
 */
export const isCheckoutSessionId = (value: unknown): boolean => typeof value === "string" && /^cs_(?:test|live)_[A-Za-z0-9_]{8,}$/.test(value);

/**
 * A filter on personal data (an email, a name) for a reader who may not read it: it matches nothing, so no search tells that reader a customer exists or lets it spell an address a
 * letter at a time. Admin GraphQL (src/admin-graphql/connections.ts) and the REST lists both build their search through this one rule; `allowed` is `mayReadPersonalData(credential)`.
 */
export const personalFilter = <T>(allowed: boolean, predicate: T): T | undefined => (allowed ? predicate : undefined);

/**
 * Fields that are personal only where they appear: a refund's `reason` is what staff wrote about a customer (GraphQL's Refund.note, which the name set above hides), but a dispute's
 * `reason` is Stripe's code and a cancellation's `cancelReason` is an enum. Keyed by the name of the property that holds the object or list.
 */
const PERSONAL_UNDER: Readonly<Record<string, ReadonlySet<string>>> = {
  // Staff can put customer details in either free-text field of a saved segment.
  segments: new Set(["name", "description"]), segment: new Set(["name", "description"]),
  // The same for a saved custom report: staff type its name and description, and its author is a staff name.
  reports: new Set(["name", "description", "createdBy"]), report: new Set(["name", "description", "createdBy"]),
  refunds: new Set(["reason"]), refund: new Set(["reason"]),
  // What staff wrote when a customer asked for their data or its erasure.
  privacyRequests: new Set(["reason"]), privacyRequest: new Set(["reason"]),
  // What staff wrote on an order, under whatever route lists it (the timeline, the comments page, the comment just made).
  comments: new Set(["message", "author"]), comment: new Set(["message", "author"]), timeline: new Set(["message", "author"]),
  // A stock adjustment's author, as the caller typed it, and the document it points to (a URI the caller wrote: it can carry a customer's name or order).
  adjustments: new Set(["actor", "referenceDocumentUri"]),
  // A fulfilment hold's handle and external id are strings the caller typed (up to 64 and 200 characters): they can hold words about the order's customer.
  hold: new Set(["reason"]), holds: new Set(["handle", "externalId"]), fulfillment_holds: new Set(["handle", "external_id"]), activeFulfillmentHolds: new Set(["handle"]),
  // A risk fact's sentence names the billing and shipping countries and any Stripe Radar rule that matched; its `signal` and `sentiment` are engine values and show.
  facts: new Set(["description"]),
  // A fulfilment service's callback URL can carry a token in its query (`?key=...`), as a webhook subscription's can: hidden on every REST read and write answer.
  fulfillmentServices: new Set(["callbackUrl"]), fulfillmentService: new Set(["callbackUrl"]),
  // A shipping label's file prints the customer's name and address; a provider's error can quote them; its service name is free text the caller gave.
  labels: new Set(["labelUrl", "lastError", "serviceName"]), label: new Set(["labelUrl", "fileUrl", "public_file_url", "lastError", "serviceName"]),
  tracking: new Set(["number", "url", "tracking_number", "tracking_url"]),
  // A balance's decline can quote the card holder, and its hosted payment link is the buyer's own page to pay on (db/0895).
  schedules: new Set(["lastError", "paymentUrl"]), schedule: new Set(["lastError", "paymentUrl"]),
};

/**
 * A draft order's line and an order edit's change hold words a caller typed beside values the engine set. Each is recognised by its shape, wherever it is nested, and only the keys
 * listed as shown stay: a key nobody listed is hidden, whatever it holds. A title, variant title and SKU are shown whether or not the line points at a catalogue variant: on a
 * custom item they are the shop's own product names, typed by whoever sells it, not a customer's data.
 */
const DRAFT_LINE = {
  is: ["variantId", "productId", "title", "variantTitle", "sku", "quantity", "unitPriceMinor", "discountMinor", "requiresShipping"], not: ["id", "kind", "orderLineId"],
  shown: ["variantId", "productId", "title", "variantTitle", "sku", "quantity", "unitPriceMinor", "discountMinor", "requiresShipping"],
};
const EDIT_CHANGE = {
  is: ["op", "lineId", "variantId", "title", "fromQuantity", "toQuantity", "unitPriceMinor"], not: [] as string[],
  shown: ["op", "lineId", "variantId", "title", "fromQuantity", "toQuantity", "unitPriceMinor"],
};
function redactStoredLine(value: object): object | undefined {
  const shape = [DRAFT_LINE, EDIT_CHANGE].find((s) => s.is.every((k) => k in value) && !s.not.some((k) => k in value));
  if (!shape) return undefined;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape.shown.includes(k) ? v : blank(v)]));
}

/** The routes that describe the engine and carry no shop data: the manifests and the event catalogue are JSON Schemas, whose property names (`note`, `email`)
 * are not customers' fields, and nulling them leaves a manifest no client can read. */
const DESCRIBES_THE_ENGINE = /^\/admin\/v1\/orgs\/[^/]+\/(?:manifest\/(?:actions|operator)|events\/catalogue)$/;

/** The one rule: a person reads personal data; an agent reads it only with the customer_pii scope (an app token's scopes carry it when the app holds read_customers). */
export const readsPersonalData = (actor: Pick<Credential["actor"], "kind">, scopes: readonly string[]): boolean => actor.kind !== "agent" || scopes.includes("customer_pii");
export const mayReadPersonalData = (credential: Credential): boolean => readsPersonalData(credential.actor, credential.scopes);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** What an order reference, a customer id or a gid looks like: digits, #digits, a uuid or a Shopify gid. */
const REFERENCE = /^(?:#?\d{1,20}|gid:\/\/shopify\/[A-Za-z]+\/\d{1,20})$/;
const NOT_WORDS_FORMATS = new Set(["uuid", "date-time", "date"]);

/** The manifest's schema says a string is not words a person typed: one of a list, an id or a date. */
const declaredNotWords = (schema: Schema | undefined): boolean => Boolean(schema && (schema.enum || (schema.format && NOT_WORDS_FORMATS.has(schema.format))));

/**
 * A governed request's stored params, for a credential that may not read personal data. They are whatever the caller sent the action, so a person's words can sit in any
 * string at any depth (a refund's reason, a return's decline note, an order edit's staff note inside `body`): no list of names or actions can be complete. So it fails
 * closed: every string is hidden unless it is known not to be words. It is known when the action's schema in the manifest declares it an enum, an id or a date, when the
 * action lists its path as safe (ACTIONS[action].safe), or when the value is itself an id. Numbers, booleans and null show, and an action the registry does not know
 * shows no string at all.
 */
export function redactGovernedParams(action: string, params: unknown): unknown {
  const safe = isAction(action) ? (ACTIONS[action] as { safe?: readonly string[] }).safe ?? [] : [];
  const listed = (path: string[]) => safe.some((p) => {
    const parts = p.split(".");
    return parts.length === path.length && parts.every((part, i) => part === "*" || part === path[i]);
  });
  const walk = (value: unknown, schema: Schema | undefined, path: string[]): unknown => {
    // A path an action lists as safe is a reference; it shows only if the value looks like one, so a caller cannot put words in it.
    if (typeof value === "string") return declaredNotWords(schema) || UUID.test(value) || (listed(path) && REFERENCE.test(inboundGid(value))) ? value : null;
    if (Array.isArray(value)) return value.map((item) => walk(item, schema?.items, path));
    if (value && typeof value === "object") {
      // An object with two address parts is an address, whatever its keys are called: nothing inside it shows (a zip under `postalCode`, a number under a key nobody listed).
      if (looksLikeAddress(value)) return blank(value);
      return Object.fromEntries(Object.entries(value).map(([key, v]) => {
        // A personal field hides whatever it holds, a number or a list of numbers as much as a string: the name pass comes first.
        if (isPersonalParam(key)) return [key, null];
        if ((action === "cm.return.delivery_create" || action === "cm.return.delivery_update") && (key === "tracking" || key === "labelUrl")) return [key, null];
        const sub = schema?.properties?.[key] ?? (typeof schema?.additionalProperties === "object" ? schema.additionalProperties : undefined);
        return [key, walk(v, sub, [...path, key])];
      }));
    }
    return value;
  };
  return walk(params, isAction(action) ? ACTION_ENTRIES[action].params : undefined, []);
}

/**
 * A request's outcome for a credential that may not read personal data. The personal-name pass runs over the whole object first. What a new failure stores is a code and a fixed
 * sentence written in src/governance/failure.ts: neither is personal, so both show. A succeeded request's strictly allowlisted summary (closed enums, booleans, integers, ISO timestamps)
 * survives sanitization so non-PII agents can verify execution outcomes without leaking raw strings, notes, or secrets. The raw message an older row holds is hidden, and so is any other key.
 */
export function redactOutcome(outcome: unknown): unknown {
  if (!outcome || typeof outcome !== "object" || Array.isArray(outcome)) return outcome;
  const named = redactPersonal(outcome, "outcome") as Record<string, unknown>;
  return Object.fromEntries(Object.entries(named).map(([key, v]) => {
    if (key === "ok" || key === "unknown") return [key, v];
    if (key === "summary" && named.ok === true) return [key, sanitizeOutcomeSummary(v) ?? null];
    if (key === "code") return [key, typeof v === "string" && /^[A-Za-z][A-Za-z0-9_]{1,39}$/.test(v) ? v : null];
    if (key === "error" || key === "reason") return [key, isFixedSentence(v) ? v : null];
    return [key, null];
  }));
}

/** The shape of an approval or request as the governance routes show it (viewOf). */
const isGovernedRequestView = (v: object): v is { action: string; params?: unknown } =>
  typeof (v as { action?: unknown }).action === "string" && "requester" in v && "status" in v && "params" in v;

/** Free text a person typed about a customer, in the places where the field's name alone does not say so: `message` and `summary` also name an error or a one-line label elsewhere. */
const FREE_TEXT_ALWAYS = new Set(["reasonNotes", "reason_notes", "customMessage", "custom_message", "declineNote", "customerNote",
  // The same notes in the snake_case of a returns/* payload (returns/store.ts returnPayload) and the customer portal's own spelling.
  "customer_note", "decline_note", "returnReasonNote",
  // Staff's words for an exchange line's discount, as the return names it and as a webhook payload does.
  "discountDescription", "discount_description",
  // A fulfillment request's message, from the merchant or the fulfillment service: it can say anything about the buyer, as a hold's notes can.
  "requestMessage", "request_message"]);

/** Whether this object is one whose `message` or `summary` is free text staff or a carrier wrote: an order comment (it has an author, or is a timeline entry of kind comment)
 * or a fulfilment event (it has a happenedAt: its `message` and `summary` are what a carrier or staff wrote, and its coordinates and country say where the parcel, and so the customer, was). */
const isComment = (o: Record<string, unknown>) => o.kind === "comment" || ("author" in o && ("message" in o || "summary" in o));
const isFulfilmentEvent = (o: Record<string, unknown>) => "fulfillmentId" in o && "happenedAt" in o;
/** A notification template's ops notice (notifications/service.ts): its text is a fixed sentence now, but notices are about a customer's mail, so an
 * agent reads the code only. */
const isOpsNotice = (o: Record<string, unknown>) => "errorMessage" in o && "outboxId" in o && "code" in o;
const isReturnSettlement = (o: Record<string, unknown>) => "direction" in o && "method" in o && "errorMessage" in o;
const isFinanceFreshness = (o: Record<string, unknown>) => "configured" in o && "syncedAt" in o && "stale" in o;
const isNotificationTemplate = (o: Record<string, unknown>) => "bodyEditable" in o || ("action" in o && "changedBy" in o && "subject" in o);
const NOTIFICATION_PRIVATE = new Set(["subject", "body", "changedBy", "updatedBy"]);
/** A declarative config export's notification entry (config/service.ts): hides the same shop mail copy fields as GET /notifications. */
const isConfigNotificationCopy = (o: Record<string, unknown>) =>
  "subject" in o && "heading" in o && "introText" in o && "ctaLabel" in o && "footerText" in o;
const CONFIG_NOTIFICATION_PRIVATE = new Set(["subject", "heading", "introText", "ctaLabel", "footerText"]);
/** Words the shop types into its customers' mail, hidden like a notification's subject and body: a notification's structured copy
 * (notifications/copy.ts), whose object keeps its keys with each value null, and the checkout theme's email notes (checkout/theme.ts). */
const SHOP_MAIL_WORDS = new Set(["emailHeaderNote", "emailFooterNote", "emailMarketingLabel", "smsMarketingLabel"]);
const blankCopy = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).map((k) => [k, null])) : null);
const FUNCTION_PRIVATE = new Set(["title", "description", "ui", "apiVersion", "exportName", "inputQuery", "configuration"]);

/** `value` with every personal field set to null, at any depth. */
export function redactPersonal(value: unknown, holder = ""): unknown {
  if (Array.isArray(value)) return value.map((item) => redactPersonal(item, holder));
  if (value && typeof value === "object") {
    const line = redactStoredLine(value);
    if (line) return line;
    const o = value as Record<string, unknown>;
    const request = isGovernedRequestView(value) ? value : undefined;
    return Object.fromEntries(Object.entries(o).map(([key, v]) => {
      if (shouldRedactField(key) || FREE_TEXT_ALWAYS.has(key) || PERSONAL_UNDER[holder]?.has(key)) return [key, null];
      // An order comment is words about a customer, whatever route shows it (by what it is: a message or summary with an author, or a timeline entry of kind comment).
      if ((key === "message" || key === "summary" || key === "author") && isComment(o)) return [key, null];
      // A fulfilment event's summary and message are a carrier's or staff's words; its place locates the customer.
      if ((key === "message" || key === "summary") && isFulfilmentEvent(o)) return [key, null];
      if (isFulfilmentEvent(o) && (key === "latitude" || key === "longitude" || key === "country")) return [key, null];
      if (key === "errorMessage" && (isOpsNotice(o) || isReturnSettlement(o))) return [key, null];
      if (key === "lastError" && isFinanceFreshness(o)) return [key, null];
      if (NOTIFICATION_PRIVATE.has(key) && isNotificationTemplate(o)) return [key, null];
      if (CONFIG_NOTIFICATION_PRIVATE.has(key) && isConfigNotificationCopy(o)) return [key, null];
      if (key === "copy" && isNotificationTemplate(o)) return [key, blankCopy(v)];
      if (SHOP_MAIL_WORDS.has(key)) return [key, null];
      if (o.type === "quote_card" && (key === "quote" || key === "attribution")) return [key, null];
      if (FUNCTION_PRIVATE.has(key) && "wasmSha256" in o && "inputQuery" in o) return [key, null];
      // An exchange line's applied discount: its description is staff's free text.
      if (key === "appliedDiscount" && v && typeof v === "object" && !Array.isArray(v) && "description" in v) return [key, { ...(redactPersonal(v, key) as object), description: null }];
      // A request's own words: what the approver wrote, and the reason (Base's, when Base decided), as well as every string inside its params.
      if (request && (key === "decisionNote" || key === "reason")) return [key, null];
      if (request && key === "params") return [key, redactGovernedParams(request.action, v)];
      // Who asked, as a staff member's name: the kind (person, agent) shows, the display name does not.
      if (request && key === "requester" && v && typeof v === "object") return [key, { ...v, display: null }];
      if (request && key === "outcome") return [key, redactOutcome(v)];
      return [key, redactPersonal(v, key)];
    }));
  }
  return isCheckoutSessionId(value) ? null : value;
}

/**
 * Names under which a Shopify-shaped webhook body carries a buyer's words or details and the admin names above do not list: a line item's `properties` and an order's `note_attributes`
 * (a gift message), and the fields of a customer's address the name list misses (`name`, `country`, coordinates), which go whole with the address: an object with two address parts is one.
 */
const WEBHOOK_PERSONAL = normed(["properties", "note_attributes", "noteAttributes", "client_details", "browser_ip", "user_agent", "landing_site", "referring_site"]);
export const walkWebhook = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(walkWebhook);
  if (!value || typeof value !== "object") return value;
  if (looksLikeAddress(value)) return blank(value);
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, WEBHOOK_PERSONAL.has(norm(key)) ? blank(v) : walkWebhook(v)]));
};
/**
 * A body by the schema the event catalogue gives its topic: a value the schema marks `x-personal` is emptied, wherever it sits and whatever it is called. `closed` is a topic whose body is
 * the outbox payload itself (Archway's own topics, which have no Shopify renderer): a key the schema does not name is emptied too, so a field nobody classified is never sent, and an open object
 * (one with no listed keys) is emptied whole. A rendered topic's body is Shopify's REST shape, which the schema only partly describes, so it gets the marks and the name pass below.
 */
function redactBySchema(schema: Schema | undefined, value: unknown, closed: boolean): unknown {
  if (schema?.["x-personal"]) return blank(value);
  if (Array.isArray(value)) return value.map((item) => redactBySchema(schema?.items, item, closed));
  if (value && typeof value === "object") {
    const extra = typeof schema?.additionalProperties === "object" ? schema.additionalProperties : undefined;
    return Object.fromEntries(Object.entries(value).map(([key, v]) => {
      const sub = schema?.properties?.[key] ?? extra;
      return [key, sub || !closed ? redactBySchema(sub, v, closed) : blank(v)];
    }));
  }
  return value;
}

/**
 * A webhook body for a subscriber that may not read personal data. Two passes. The catalogue's schema for the topic empties what it marks personal (and, for an Archway topic, what it does not
 * name): staff names, an owner's free text, addresses with tokens in them. Then the same names and the same hidden bearer references (a checkout session id, an invoice link) as every admin read,
 * plus the webhook-only names above, for the Shopify-shaped bodies. Hidden fields are null, not removed, so the body keeps the shape Shopify documents. `rendered`: the topic has a Shopify renderer.
 */
export const redactWebhookPayload = (topic: string, payload: unknown, rendered: boolean): unknown => {
  const marked = redactBySchema(isTopic(topic) ? EVENT_CATALOGUE[topic].payload : undefined, payload, !rendered);
  // The body of a shop topic is the shop itself: its own contact details and address (the same exemption as SHOP_OWN_TYPES in the Admin GraphQL schema), so the name and address passes do not apply.
  return SHOP_OWN_TOPICS.has(topic) ? marked : redactPersonal(walkWebhook(marked));
};
/** Topics whose body is the shop's own resource, not a customer's. */
const SHOP_OWN_TOPICS: ReadonlySet<string> = new Set(["shop/update", "app/uninstalled"]);

export const personalDataGuard: MiddlewareHandler = async (c, next) => {
  const credential = credentialOf(c);
  if (!credential || mayReadPersonalData(credential)) return next();
  await next();
  // Exempt only the engine's own document (not data a handler added to it), on a GET of a route that describes the engine.
  if (c.req.method === "GET" && DESCRIBES_THE_ENGINE.test(c.req.path) && c.res === c.get("engineDocumentResponse")) return;
  const type = c.res.headers.get("content-type") ?? "";
  if (type.includes("text/html")) {
    c.res = new Response(JSON.stringify({ error: "this page shows customer personal data, which needs the customer_pii scope on this key" }), {
      status: 403, headers: { "content-type": "application/json; charset=utf-8", "x-archway-pii": "refused" },
    });
    return;
  }
  if (!type.includes("application/json")) return;
  const body = await c.res.clone().json().catch(() => undefined);
  if (body === undefined) return;
  const headers = new Headers(c.res.headers);
  headers.delete("content-length");
  headers.set("x-archway-pii", "redacted");
  c.res = new Response(JSON.stringify(redactPersonal(body)), { status: c.res.status, headers });
};
