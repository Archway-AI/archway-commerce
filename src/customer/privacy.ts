// Privacy requests: `customers/data_request` (what do you hold about this person?) and `customers/redact` (erase them).
// Both are governed admin actions: `cm.customers.data_request` and `cm.customers.redact`. Each writes a cm__privacy_requests row and one
// outbox event, in the transaction that does the work, and each is safe to repeat.
//
// Redaction keeps the customer row and the orders (accounts, tax and refunds need them) and removes the person from them: name, email,
// phone and addresses on the customer; email, phone, addresses, note, attributes and import history on their orders (the facts the orders' money is
// read from stay: kept-order-facts.ts); their saved addresses, sign-in
// codes and sessions; and the personal fields of the outbox rows that were queued about them; the pixel's events (cm__events) and server-event deliveries tied to them;
// the contact data on their carts and checkouts, with the note and line attributes typed there; the line attributes of their fulfilled and cancelled orders (db/0754; an order still to be made keeps them, because they are what gets made); and the personal parts of the stored provider payloads (kept: ids, amounts and status, which lookups and the books
// need). Consent history stays: it holds no
// personal data and is the proof of what the person agreed to.
import { eraseWaitlistEmails } from "../inventory/waitlist-notify.ts";
import { recordFraudErasure } from "../fraud/service.ts";
import { createHash, randomUUIDv7 } from "node:crypto";

/** What the suppression list keeps of a redacted address: the hash of its lower-cased form. */
export const emailHash = (email: string) => createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { pgError } from "../checkout/db-errors.ts";
import type { Db, Tx } from "../db/client.ts";
import { lockTimeoutMs } from "../db/client.ts";
import { creditRows } from "./store-credit.ts";
import { releaseCustomerStoreCreditHolds } from "./store-credit-tender.ts";
import { userError, WriteError } from "../admin/input.ts";
import { lockWaitFailed } from "./holders.ts";
import { keptAttributes, keptHistory } from "./kept-order-facts.ts";
import { ATTEMPT_ABANDON_MS } from "../checkout/attempts.ts";
import {
  agentCheckouts, agentIdempotency, agentPaymentAttempts, delegatedPaymentTokens, functionRuns, refundPlans, returnExchangeLines,
  authCodes, cartLines, carts, checkouts, customerAddresses, customerConsents, customerInvites, customerComments, customerMerges, customerPaymentMethods, customerTokens, customers, draftOrders, events, fulfillmentEvents, fulfillmentHolds, fulfillmentOrders, fulfillments,
  importJobs, importRuns, loginCodes, metafields, orderComments, orderEditSessions, orderEdits, reconcileFindings, orderGiftCards, orderLines, orders, outbox, privacyRequests, providerEvents, redactedEmails, refunds, returnLines, returns, reverseDeliveries, giftCards, govOutcomeOutbox, govReceipts, govRequests, serverEventDeliveries, shippingLabels, subscriptionContracts, subscriptionDrafts,
} from "../db/schema.ts";
import { DISPATCHED_TOPICS } from "../email/topics.ts";
import { inboundGid, gid, iso } from "../format.ts";
import { modulePrivacy } from "../modules/registry.ts";
import { preserveBaseRefundLinks } from "../orders/base-refund-reservation.ts";
import { unsetLineTaxOwed } from "../orders/state.ts";
import { queueCustomerEvent } from "./events.ts";
import { revokePaymentMethod, stripeCustomerOfPayload } from "../subscriptions/payment-methods.ts";

export type Actor = { by: string; reason: string | null };

const moduleContext = (tx: Tx, orgId: string, customerId: string) => ({
  orgId, customerId,
  query: async <Row extends Record<string, unknown>>(statement: SQL) => (await tx.execute(statement)).rows as Row[],
});

/** The emails of customers that were merged into this one (kept on the merge record until this customer is erased).
 * An email that a live customer holds now (a new account made after the merge) is not listed: that account is another record, and erasing this customer must not touch it. */
async function mergedEmailsOf(tx: Tx, orgId: string, customerId: string) {
  const { rows } = await tx.execute<{ email: string }>(sql`select distinct m.removed_email as email from base.cm__customer_merges m
    where m.org_id = ${orgId} and m.kept_customer_id = ${customerId} and m.removed_email is not null
    and not exists (select 1 from base.cm__customers c where c.org_id = m.org_id and c.id <> m.kept_customer_id and c.redacted_at is null and lower(c.email) = lower(m.removed_email))`);
  return rows.map((r) => r.email);
}

/**
 * The carts that hold this person's contact data, as a condition on the cart's own columns (no alias), so that the erasure can read the carts with it, lock them, and repeat it in its UPDATE: the ones
 * bound to their account, the ones stamped with them (they held the address when it was written), the ones their orders were paid from and, for an erasure only (`prospects`), the ones whose address nobody
 * held when it was written and they were the next to hold.
 * The data export takes no prospect's cart: a stamp that names nobody says nothing about who the cart is about, and a person who takes an address later must not be handed what a stranger typed under it.
 * An erasure takes it, because wiping a cart that carries the erased person's own address is never wrong; a stamp that names a customer who was erased is not "nobody" for either.
 */
function cartsOfThem(orgId: string, customerId: string, addresses: string[], subjects: SQL, orderIds: string[], prospects: boolean): SQL {
  const viaOrders = orderIds.length
    ? sql`or (org_id, id) in (select ck.org_id, ck.cart_id from base.cm__checkouts ck join base.cm__orders o on o.org_id = ck.org_id and o.checkout_id = ck.id where o.org_id = ${orgId} and o.id = any(${uuidArray(orderIds)}))`
    : sql``;
  // A cart is theirs when they held its address when it was typed (db/0622: `email_holder_id`, recorded when the address is written), not when the cart was made: a cart gets its buyer later.
  // A cart whose address nobody held then is a prospect's: theirs when they were the next to hold it (`email_written_at`; a cart not recorded yet falls back to when it was made).
  const prospect = prospects && addresses.length ? sql`or (email_holder_id is null and lower(btrim(buyer_email)) = any(${textArray(addresses)})
    and base.cm_email_belongs(${orgId}::uuid, buyer_email, coalesce(email_written_at, created_at), ${subjects}))` : sql``;
  return sql`(verified_customer_id = ${customerId} or email_holder_id = any(${subjects}) ${prospect} ${viaOrders})`;
}

/** The ids of those carts. `lock` takes each cart's row lock (in key order) as it reads it: a cart that a writer changes meanwhile is read again by the writer's new state, so it is theirs only if it still is. */
async function cartsOf(tx: Tx, orgId: string, theirs: SQL, lock: boolean) {
  const { rows } = await tx.execute<{ id: string }>(sql`select id from base.cm__carts where org_id = ${orgId} and ${theirs} order by id ${lock ? sql`for update` : sql``}`);
  return rows.map((r) => r.id);
}

/** A reference to another Stripe object, kept only as an id: an expanded object holds the person's own details. */
const STRIPE_REF = (key: string, ...paths: string[]) => sql.raw(`'${key}', coalesce(${paths.map((p) => `case when jsonb_typeof(payload #> '${p}') = 'string' then payload #> '${p}' end`).join(", ")})`);

/** A list of tax entries, each kept as its amount and whether it is on top of the price. */
const taxEntries = (list: string) => `case when jsonb_typeof(${list}) = 'array' then (select coalesce(jsonb_agg(jsonb_build_object('amount', t -> 'amount',
  'tax_behavior', t -> 'tax_behavior', 'inclusive', t -> 'inclusive') order by o), '[]'::jsonb) from jsonb_array_elements(${list}) with ordinality as x(t, o)) end`;
/** The product a subscription's invoice line names, "2 × <product> (at <price> / <interval>)", read as src/subscriptions/invoice-tax.ts nameOf reads it. */
const LINE_NAME = sql.raw(`coalesce(substring(l ->> 'description' from '^\\d+ × (.+) \\(at [^()]*\\)$'), l ->> 'description')`);
/** While a line of the invoice's renewal order still awaits its tax, an invoice line keeps its name if it is the title of one of that order's catalogue lines,
 *  and nothing else of its description: the name tells two lines of one amount apart (renewalLineTaxes). Built when the query is: state.ts reaches this file. */
const KEPT_TITLE = { getSQL: () => sql`case when exists (select 1 from base.cm__subscription_billing_attempts a
    join base.cm__orders o on o.org_id = a.org_id and o.id = a.order_id
    join base.cm__checkouts c on c.org_id = o.org_id and c.id = o.checkout_id
    where a.org_id = ${providerEvents.orgId} and a.event_id = ${providerEvents.eventId} and a.status = 'success'
      and exists (select 1 from jsonb_array_elements(c.lines) cl where cl ->> 'productTitle' = ${LINE_NAME})
      and exists (select 1 from ${orderLines} where ${orderLines.orgId} = o.org_id and ${orderLines.orderId} = o.id
        and coalesce(${orderLines.taxRecoveryState}, case when ${unsetLineTaxOwed} then 'pending' end) = 'pending'))
  then to_jsonb(${LINE_NAME}) end` };
/** A paid invoice keeps the tax breakdown that recovers a renewal line's tax later (src/tax/historical-line-tax.ts, db/0728): its tax, shipping cost, and each
 *  line's id, amount, quantity and tax entries, and while it is needed its catalogue title (KEPT_TITLE). The rest of a line's description goes: it can name anything. */
const INVOICE_TAX = sql`${sql.raw(`case when payload ->> 'type' = 'invoice.paid' then jsonb_build_object(
    'tax', payload #> '{data,object,tax}', 'total_taxes', ${taxEntries("payload #> '{data,object,total_taxes}'")},
    'shipping_cost', case when jsonb_typeof(payload #> '{data,object,shipping_cost}') = 'object' then jsonb_build_object(
      'amount_subtotal', payload #> '{data,object,shipping_cost,amount_subtotal}', 'amount_tax', payload #> '{data,object,shipping_cost,amount_tax}') end,
    'lines', case when jsonb_typeof(payload #> '{data,object,lines}') = 'object' then jsonb_build_object('has_more', payload #> '{data,object,lines,has_more}',
      'data', case when jsonb_typeof(payload #> '{data,object,lines,data}') = 'array' then (select coalesce(jsonb_agg(jsonb_build_object(
        'id', l -> 'id', 'amount', l -> 'amount', 'quantity', l -> 'quantity', 'taxes', ${taxEntries("l -> 'taxes'")}, 'tax_amounts', ${taxEntries("l -> 'tax_amounts'")},
        'description', `)}${KEPT_TITLE}${sql.raw(`) order by o), '[]'::jsonb)
        from jsonb_array_elements(payload #> '{data,object,lines,data}') with ordinality as x(l, o)) end) end)
  else '{}'::jsonb end`)}`;

/** What a provider payload keeps once its owner is erased: identifiers, amounts and status. Names, addresses, emails and metadata go. */
const STUB_OF_ANY_EVENT = sql`jsonb_strip_nulls(jsonb_build_object(
  'id', payload -> 'id', 'type', payload -> 'type', 'livemode', payload -> 'livemode', 'created', payload -> 'created', 'redacted', true,
  'data', jsonb_build_object('object', jsonb_build_object(
    'id', payload #> '{data,object,id}', 'object', payload #> '{data,object,object}', 'payment_intent', payload #> '{data,object,payment_intent}',
    'currency', payload #> '{data,object,currency}', 'amount', payload #> '{data,object,amount}', 'amount_total', payload #> '{data,object,amount_total}',
    'amount_refunded', payload #> '{data,object,amount_refunded}', 'status', payload #> '{data,object,status}', 'payment_status', payload #> '{data,object,payment_status}',
    'amount_due', payload #> '{data,object,amount_due}', 'amount_paid', payload #> '{data,object,amount_paid}', 'total', payload #> '{data,object,total}',
    ${STRIPE_REF("charge", "{data,object,charge}")}, ${STRIPE_REF("customer", "{data,object,customer}")}, ${STRIPE_REF("invoice", "{data,object,invoice}")},
    ${STRIPE_REF("subscription", "{data,object,subscription}", "{data,object,parent,subscription_details,subscription}")}) || ${INVOICE_TAX})))`;
/** A saved card's event keeps no Stripe customer id: the card's own id is enough to find it again. */
const PAYLOAD_STUB = sql`case when payload ->> 'type' like 'payment_method.%' then (${STUB_OF_ANY_EVENT}) #- '{data,object,customer}' else ${STUB_OF_ANY_EVENT} end`;

/** A stored event's error can quote what it was processing. */
const ERROR_MARKER = sql`case when last_error is null then null else '[redacted]' end`;

const REDACTED_DOMAIN = "redacted.invalid";

/** A stored list of lines with what was typed on each removed: its variant, quantity and prices stay. */
const withoutAttributes = (column: SQL | typeof checkouts.lines | typeof subscriptionContracts.lines | typeof subscriptionDrafts.lines | typeof subscriptionDrafts.removedLines) =>
  sql`(select coalesce(jsonb_agg(jsonb_set(e, '{attributes}', '[]'::jsonb) order by o), '[]'::jsonb) from jsonb_array_elements(${column}) with ordinality as t(e, o))`;

// A list the erasure builds from a person's records (their orders and the records of those, their requests, their events) is bound as ONE array
// parameter. One parameter per element (`array[$1, $2, ...]`, Drizzle's `inArray`) stops at the 65,535 a statement takes.
const textArray = (values: string[]) => sql`${sql.param(values)}::text[]`;
const uuidArray = (ids: string[]) => sql`${sql.param(ids)}::uuid[]`;
/** `column = any(values)`, the list bound as one array of the column's own type, for a list that grows with the person's history. */
const anyOf = (column: PgColumn, values: string[]) => sql`${column} = any(${sql.param(values)}::${sql.raw(column.getSQLType())}[])`;
/**
 * The most governed requests one statement of an erasure writes. db/0623's trigger labels each request written (about 0.3 ms a row, more on a loaded host), so
 * a long history wiped in one statement would pass the statement timeout (57014) and roll the erasure back. The requests, their receipts and their
 * queued outcomes are written in runs of this many request ids, in id order, each run its own statement, in the same transaction.
 */
export const ERASURE_CHUNK = 1_000;
/** The ids once each, in order, in runs of at most `size`. */
const runsOf = (ids: Iterable<string>, size: number) => {
  const sorted = [...new Set(ids)].sort();
  return Array.from({ length: Math.ceil(sorted.length / size) }, (_, i) => sorted.slice(i * size, (i + 1) * size));
};

/** Keys of a stored event or webhook payload that hold a person's data, wherever they sit, in snake_case (a camelCase key is read as its snake_case form). Their values become null;
 * the shape of the payload stays. A key that ends in `_email`, `_phone`, `_note` or `_notes` is personal too, so a field added later is covered. */
const PERSONAL_VALUES = new Set([
  "email", "contact_email", "phone", "phone_number", "note", "notes", "first_name", "last_name", "full_name", "company", "address1", "address2", "city", "zip", "province", "province_code",
  "country", "country_code", "latitude", "longitude", "message", "custom_message", "reason_notes", "customer_note", "decline_note", "hold_reason", "browser_ip", "customer_locale",
  "discount_description",
]);
/** Keys whose whole value is a person's: an address, a list of them, the buyer's own record, text a buyer typed on a line. */
const PERSONAL_OBJECTS = new Set(["shipping_address", "billing_address", "destination", "default_address", "address", "addresses", "client_details", "note_attributes", "attributes", "custom_attributes", "properties"]);
const KEPT_OF_CUSTOMER = new Set(["id", "admin_graphql_api_id"]);
const snake = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
const emailKey = (key: string) => key === "email" || key.endsWith("_email");
const normEmail = (e: string) => e.trim().toLowerCase();
const personalKey = (key: string) => PERSONAL_VALUES.has(key) || /_(email|phone|notes?)$/.test(key);

/** A stored payload with the person's data removed and its ids, amounts, statuses and timestamps kept. */
export function scrubPayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrubPayload);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([rawKey, v]) => {
      const key = snake(rawKey);
      if (key === "customer" && v && typeof v === "object" && !Array.isArray(v)) return [rawKey, Object.fromEntries(Object.entries(v).filter(([k]) => KEPT_OF_CUSTOMER.has(k)))];
      if (PERSONAL_OBJECTS.has(key)) return [rawKey, Array.isArray(v) ? [] : null];
      if (personalKey(key) && (v === null || typeof v !== "object")) return [rawKey, null];
      return [rawKey, scrubPayload(v)];
    }));
  }
  return value;
}

/** The topics whose payload is the person's own record: it is replaced by its id. */
const STUBBED_TOPICS = /^(customers\/(create|update|enable|marketing_consent_update)|customer_addresses\/|reverse_deliveries\/attach_deliverable$)/;
/**
 * Topics an email goes out to the person for: what has not gone is cancelled once they are erased. Read from the deliverer's own list, so a new email is covered.
 * Left out: notices to staff, the merchant's dispute notice, and a gift card, whose recipient may be someone other than the buyer it is about.
 */
const TO_OTHERS = ["disputes/create", "gift_cards/create", "staff_notifications/new_order", "staff_notifications/webhook_removed"];
const cancelledTopics = () => ["orders/paid", ...DISPATCHED_TOPICS.filter((t) => !TO_OTHERS.includes(t))];

type Owners = { customers: Set<string>; orders: Set<string>; drafts: Set<string>; emails: string[] };

/** Whether an event is about this person, read from what it says: the record it is about (by the id its topic puts at the root, or by the key a payload uses for each kind of record) or an address of theirs. */
export function payloadOwnedBy(topic: string, payload: unknown, owners: Owners): boolean {
  const is = (set: Set<string>, v: unknown) => (typeof v === "string" || typeof v === "number" || typeof v === "bigint") && set.has(String(v));
  const root = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  if (/^(customers|customer_addresses|customer_invites)\//.test(topic) && is(owners.customers, root.id)) return true;
  if (/^(orders|refunds)\//.test(topic) && is(owners.orders, root.id)) return true;
  if (/^draft_orders\//.test(topic) && is(owners.drafts, root.id)) return true;
  const walk = (node: unknown): boolean => {
    if (Array.isArray(node)) return node.some(walk);
    if (!node || typeof node !== "object") return false;
    return Object.entries(node).some(([rawKey, v]) => {
      const key = snake(rawKey);
      // An address counts only in a structured email field, and only when it is the same address: a note that says one, or an address that contains one, does not.
      if (typeof v === "string" && emailKey(key)) return owners.emails.includes(normEmail(v));
      if (key === "customer_id" && is(owners.customers, v)) return true;
      if (key === "order_id" && is(owners.orders, v)) return true;
      if (key === "draft_order_id" && is(owners.drafts, v)) return true;
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const id = (v as Record<string, unknown>).id;
        if (key === "customer" && is(owners.customers, id)) return true;
        if (key === "order" && is(owners.orders, id)) return true;
        if (key === "draft_order" && is(owners.drafts, id)) return true;
      }
      return walk(v);
    });
  };
  return walk(payload);
}

/** Whether a value is one of this person's customer references: their id, legacy id or admin id. */
const isTheirs = (owners: Owners, v: unknown) => (typeof v === "string" || typeof v === "number") && (owners.customers.has(String(v)) || owners.customers.has(inboundGid(String(v)).replace(/^gid:\/\/shopify\/Customer\//, "")));
/** Whether an object refers to this person by a customer reference under an id key (`customerTwoId`, `customer_id`): an object that does is about them, and maybe someone else too. */
const namesThem = (o: Record<string, unknown>, owners: Owners) => Object.entries(o).some(([rawKey, v]) => {
  const key = snake(rawKey);
  return (key === "id" || key.endsWith("_id") || key === "admin_graphql_api_id") && isTheirs(owners, v);
});

/**
 * A document shared with another customer, with only this person's own values taken out: their record wherever it is (a `customer`, an element of a `customers` list, any object whose
 * id is theirs) keeps only its ids; an address of theirs in an email field goes. An object that refers to them by a customer reference beside other values (a merge of them and another
 * customer, a transfer) holds free text nobody can attribute: every personal value at that level goes (lesson 32: fail closed); the other person's own record inside it stays.
 */
export function scrubShared(value: unknown, owners: Owners, parentKey = ""): unknown {
  if (Array.isArray(value)) return value.map((v) => scrubShared(v, owners, parentKey));
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if ((isTheirs(owners, o.id) || isTheirs(owners, o.admin_graphql_api_id)) && (parentKey === "customer" || parentKey === "customers" || typeof o.id === "string")) {
      return Object.fromEntries(Object.entries(o).filter(([k]) => KEPT_OF_CUSTOMER.has(k)));
    }
    const mixed = namesThem(o, owners);
    return Object.fromEntries(Object.entries(o).map(([rawKey, v]) => {
      const key = snake(rawKey);
      if (typeof v === "string" && emailKey(key) && owners.emails.includes(normEmail(v))) return [rawKey, null];
      if (key === "customer" && v && typeof v === "object" && !Array.isArray(v) && isTheirs(owners, (v as Record<string, unknown>).id)) {
        return [rawKey, Object.fromEntries(Object.entries(v).filter(([k]) => KEPT_OF_CUSTOMER.has(k)))];
      }
      if (mixed && personalKey(key) && (v === null || typeof v !== "object")) return [rawKey, null];
      if (mixed && PERSONAL_OBJECTS.has(key)) return [rawKey, Array.isArray(v) ? [] : null];
      return [rawKey, scrubShared(v, owners, key)];
    }));
  }
  return value;
}

/** What a request's stored answer keeps: whether it worked and with which status; the body, which echoes what was asked, is dropped. */
const OUTCOME_STUB = sql`case
  when outcome is null then null
  when outcome ? 'detail' then (outcome - 'detail') || jsonb_build_object('detail', jsonb_build_object('status', outcome #> '{detail,status}', 'body', jsonb_build_object('redacted', true)))
  when outcome ? 'error' then outcome || jsonb_build_object('error', 'redacted')
  when outcome ? 'reason' then outcome || jsonb_build_object('reason', 'redacted')
  else outcome end`;

/**
 * Where an address stands as a token in free text: at the start, after a space or one of ( < [ " , : ; or an email= parameter, and not followed by more of an address
 * or a word. A dot within a domain extends it; a sentence-ending dot doesn't. So joann@x and ann@x.uk are other addresses than ann@x. `needles` are lower case.
 */
function addressToken(needles: string[], flags: string): RegExp {
  const address = needles.flatMap((needle) => [needle, `'${needle}'`]).map((s) => RegExp.escape(s)).join("|");
  return new RegExp(String.raw`(?<=^|[\s(<\[",:;]|[?&]email=)(?:${address})(?![\p{L}\p{N}_%-]|\.[\p{L}\p{N}_-])`, flags);
}

/**
 * Takes this person out of the stored import reports. An entry (an item or an error: what has a `ref`) is theirs when a text in it holds one of their
 * addresses, or its `ref` is an id an import names them by: its free text goes, and its `ref` too when that is what names them.
 */
async function redactImportReports(tx: Tx, orgId: string, emails: string[], ids: string[]) {
  // Earlier reports used email as a row reference. Failed lookups also copied the encoded address from the request URL.
  const needles = emails.flatMap((email) => [email, encodeURIComponent(email)]).map((s) => s.toLowerCase());
  const address = addressToken(needles, "iu");
  const mentions = (value: unknown) => typeof value === "string" && address.test(value);
  const clean = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(clean);
    if (!value || typeof value !== "object") return mentions(value) ? "[redacted]" : value;
    const entry = value as Record<string, unknown>;
    if (typeof entry.ref === "string") {
      // Numbers repeat across kinds of record (a product's handle can be a customer's id), so an id names them only on a customer's item or error.
      // An error stored before errors had a kind (src/importer/model.ts ImportError) cannot say, and is taken as a customer's.
      const named = mentions(entry.ref) || ((entry.kind ?? "customer") === "customer" && ids.includes(entry.ref));
      if (named || Object.values(entry).flat().some(mentions)) {
        const ref = named ? "[redacted]" : entry.ref;
        return "action" in entry ? { kind: entry.kind, action: entry.action, ref } : { kind: entry.kind, ref, message: "Customer redacted" };
      }
    }
    return Object.fromEntries(Object.entries(entry).map(([key, v]) => [key, clean(v)]));
  };
  const written = [...needles.map((s) => JSON.stringify(s).slice(1, -1)), ...ids.map((id) => JSON.stringify(id).toLowerCase())];
  for (const table of [importJobs, importRuns]) {
    const matches = written.map((s) => sql`position(${s} in lower(${table.report}::text)) > 0`);
    const rows = await tx.select({ id: table.id, report: table.report }).from(table)
      .where(and(eq(table.orgId, orgId), or(...matches))).orderBy(asc(table.id)).for("update");
    for (const row of rows) {
      await tx.update(table).set({ report: sql`${JSON.stringify(clean(row.report))}::jsonb` }).where(and(eq(table.orgId, orgId), eq(table.id, row.id)));
    }
  }
}

async function lockCustomer(tx: Tx, orgId: string, customerId: string) {
  const [customer] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId))).for("update");
  if (!customer) throw new WriteError(404, "customer not found");
  return customer;
}

// What the collector and the server-event dispatcher hold about a person. Neither stores a name or an email (the collector drops every personal key),
// so the link is the event id, which is derived from the order (`purchase_<order>`, `refund_<order>_<refund>`, `fulfillment_<fulfillment>`, see
// packages/pixel/src/ids.ts), and the browser's client id that those events carry, which also marks the same browser's other events.
const EXPORT_EVENT_LIMIT = 5000;

async function trackingOf(tx: Tx, orgId: string, theirOrders: { id: string; legacyId: bigint }[]) {
  const legacy = theirOrders.map((o) => o.legacyId.toString());
  const shipped = theirOrders.length
    ? await tx.select({ legacyId: fulfillments.legacyId }).from(fulfillments).where(and(eq(fulfillments.orgId, orgId), anyOf(fulfillments.orderId, theirOrders.map((o) => o.id))))
    : [];
  const exact = [...legacy.map((l) => `purchase_${l}`), ...shipped.flatMap((f) => (f.legacyId === null ? [] : [`fulfillment_${f.legacyId}`]))];
  const patterns = legacy.map((l) => `refund\\_${l}\\_%`);
  const matching = (column: typeof events.eventId | typeof serverEventDeliveries.eventId): SQL =>
    or(exact.length ? anyOf(column, exact) : undefined, patterns.length ? sql`${column} like any(${textArray(patterns)})` : undefined) ?? sql`false`;
  const linkedEvents = matching(events.eventId);
  const clients = (await tx.selectDistinct({ clientId: events.clientId }).from(events).where(and(eq(events.orgId, orgId), linkedEvents)))
    .flatMap((r) => (r.clientId ? [r.clientId] : []));
  return { linkedEvents, linkedDeliveries: matching(serverEventDeliveries.eventId), clients };
}

/** The data held about one customer, as JSON the operator can hand to the person. */
export async function requestData(tx: Tx, orgId: string, customerId: string, actor: Actor, now: Date) {
  const customer = await lockCustomer(tx, orgId, customerId);
  if (customer.redactedAt) throw new WriteError(409, "this customer was redacted; nothing personal is held");
  const addresses = await tx.select().from(customerAddresses).where(and(eq(customerAddresses.orgId, orgId), eq(customerAddresses.customerId, customerId))).orderBy(asc(customerAddresses.createdAt));
  const consents = await tx.select().from(customerConsents).where(and(eq(customerConsents.orgId, orgId), eq(customerConsents.customerId, customerId))).orderBy(asc(customerConsents.consentedAt));
  const theirOrders = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.customerId, customerId))).orderBy(asc(orders.number));
  const lines = theirOrders.length ? await tx.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), inArray(orderLines.orderId, theirOrders.map((o) => o.id)))) : [];
  const tracking = await trackingOf(tx, orgId, theirOrders);
  const heldEvents = await tx.select().from(events)
    .where(and(eq(events.orgId, orgId), or(tracking.linkedEvents, tracking.clients.length ? inArray(events.clientId, tracking.clients) : undefined)))
    .orderBy(desc(events.occurredAt), asc(events.id)).limit(EXPORT_EVENT_LIMIT + 1);
  const deliveries = await tx.select().from(serverEventDeliveries).where(and(eq(serverEventDeliveries.orgId, orgId), tracking.linkedDeliveries))
    .orderBy(asc(serverEventDeliveries.updatedAt), asc(serverEventDeliveries.outboxId), asc(serverEventDeliveries.provider));
  const comments = await tx.select().from(customerComments).where(and(eq(customerComments.orgId, orgId), eq(customerComments.customerId, customerId))).orderBy(asc(customerComments.createdAt));
  const credit = await creditRows(tx, orgId, customerId);
  const mergedIds = (await tx.select({ id: customerMerges.removedCustomerId }).from(customerMerges).where(and(eq(customerMerges.orgId, orgId), eq(customerMerges.keptCustomerId, customerId)))).map((m) => m.id);
  const exportSubjects = uuidArray([customerId, ...mergedIds]);
  const heldAddresses = (await tx.execute<{ email: string }>(sql`select distinct email from base.cm__customer_emails where org_id = ${orgId} and customer_id = any(${exportSubjects})`)).rows.map((r) => r.email);
  const heldCarts = await cartsOf(tx, orgId, cartsOfThem(orgId, customerId, [...new Set([normEmail(customer.email), ...heldAddresses])], exportSubjects, theirOrders.map((o) => o.id), false), false);
  const cartRows = heldCarts.length ? await tx.select().from(carts).where(and(eq(carts.orgId, orgId), inArray(carts.id, heldCarts))).orderBy(asc(carts.createdAt)) : [];
  const agentRows = heldCarts.length ? await tx.select().from(agentCheckouts).where(and(eq(agentCheckouts.orgId, orgId), inArray(agentCheckouts.cartId, heldCarts))).orderBy(asc(agentCheckouts.createdAt)) : [];
  // What an agent's checkout also keeps, and what a redaction clears: the payment attempts (their kept context holds the buyer and the addresses), the
  // cached replies to the agent's calls (they hold the checkout as it was shown), and the vault tokens issued for these checkouts.
  const agentIds = agentRows.map((a) => a.id);
  const attemptRows = heldCarts.length ? await tx.select({ a: agentPaymentAttempts }).from(agentPaymentAttempts)
    .innerJoin(checkouts, and(eq(checkouts.orgId, agentPaymentAttempts.orgId), eq(checkouts.id, agentPaymentAttempts.checkoutId)))
    .where(and(eq(agentPaymentAttempts.orgId, orgId), inArray(checkouts.cartId, heldCarts))).orderBy(asc(agentPaymentAttempts.createdAt)) : [];
  const replyRows = agentIds.length ? await tx.select().from(agentIdempotency).where(and(eq(agentIdempotency.orgId, orgId), inArray(agentIdempotency.checkoutId, agentIds))).orderBy(asc(agentIdempotency.createdAt)) : [];
  const tokenRows = agentIds.length ? await tx.select().from(delegatedPaymentTokens).where(and(eq(delegatedPaymentTokens.orgId, orgId), inArray(delegatedPaymentTokens.checkoutSessionId, agentIds))).orderBy(asc(delegatedPaymentTokens.createdAt)) : [];
  const held: Record<string, unknown> = {};
  for (const m of modulePrivacy) held[m.module] = await m.export(moduleContext(tx, orgId, customerId));
  const requestId = randomUUIDv7();
  await tx.insert(privacyRequests).values({ orgId, id: requestId, customerId, kind: "data_request", requestedBy: actor.by, reason: actor.reason, requestedAt: now, completedAt: now });
  await queueCustomerEvent(tx, orgId, "customers/data_request", {
    customer: { id: Number(customer.legacyId), admin_graphql_api_id: gid("Customer", customer.legacyId) },
    orders_requested: theirOrders.map((o) => Number(o.legacyId)), data_request: { id: requestId },
  });
  return {
    requestId,
    customer: {
      id: gid("Customer", customer.legacyId), email: customer.email, firstName: customer.firstName, lastName: customer.lastName, phone: customer.phone,
      tags: customer.tags, note: customer.note, taxExempt: customer.taxExempt, taxExemptions: customer.taxExemptions, locale: customer.locale,
      emailVerifiedAt: customer.emailVerifiedAt ? iso(customer.emailVerifiedAt) : null, acceptsMarketing: customer.acceptsMarketing, createdAt: iso(customer.createdAt),
    },
    addresses: addresses.map((a) => ({
      id: gid("CustomerAddress", a.legacyId), isDefault: a.isDefault, firstName: a.firstName, lastName: a.lastName, company: a.company, address1: a.address1, address2: a.address2,
      city: a.city, zoneCode: a.zoneCode, countryCode: a.countryCode, zip: a.zip, phone: a.phone,
    })),
    // The pixel's and the server's events about this person's orders and their browsers (clientId), newest first.
    events: heldEvents.slice(0, EXPORT_EVENT_LIMIT).map((e) => ({
      eventId: e.eventId, name: e.name, source: e.source, clientId: e.clientId, sessionId: e.sessionId, occurredAt: iso(e.occurredAt), context: e.context, data: e.data,
    })),
    eventsTruncated: heldEvents.length > EXPORT_EVENT_LIMIT,
    serverEventDeliveries: deliveries.map((d) => ({ eventId: d.eventId, provider: d.provider, status: d.status, attempts: d.attempts, lastError: d.lastError, updatedAt: iso(d.updatedAt) })),
    carts: cartRows.map((k) => ({ createdAt: iso(k.createdAt), email: k.buyerEmail, phone: k.buyerPhone, deliveryAddress: k.deliveryAddress, billingAddress: k.billingAddress, note: k.note })),
    // What installed modules hold about this person, by module name.
    modules: held,
    // What an agent (UCP or ACP) gave for these carts: buyer name and phone, notes, and the buyer and addresses kept to settle a payment.
    agentCheckouts: agentRows.map((a) => ({ protocol: a.protocol, agentProfileUrl: a.agentProfileUrl, firstName: a.buyerFirstName, lastName: a.buyerLastName, phone: a.buyerPhone, consent: a.consent, metadata: a.metadata, canceledSnapshot: a.canceledSnapshot, createdAt: iso(a.createdAt) })),
    agentPaymentAttempts: attemptRows.map(({ a }) => ({ status: a.status, amountMinor: a.amountMinor.toString(), currency: a.currency, settlementContext: a.settlementContext, createdAt: iso(a.createdAt) })),
    agentCachedReplies: replyRows.map((r) => ({ scope: r.scope, httpStatus: r.httpStatus, response: r.responseBody, createdAt: iso(r.createdAt), expiresAt: iso(r.expiresAt) })),
    agentPaymentTokens: tokenRows.map((t) => ({ cardBrand: t.cardBrand, cardLast4: t.cardLast4, maxAmountMinor: t.maxAmountMinor.toString(), currency: t.currency, metadata: t.metadata, createdAt: iso(t.createdAt), expiresAt: iso(t.expiresAt), usedAt: t.usedAt ? iso(t.usedAt) : null })),
    staffComments: comments.map((m) => ({ author: m.author, message: m.message, at: iso(m.createdAt) })),
    storeCredit: credit.map((e) => ({ kind: e.kind, currency: e.currency, amountMinor: e.amountMinor.toString(), expiresAt: e.expiresAt ? iso(e.expiresAt) : null, at: iso(e.createdAt) })),
    marketingConsent: consents.map((c) => ({ channel: c.channel, state: c.state, source: c.source, at: iso(c.consentedAt) })),
    orders: theirOrders.map((o) => ({
      id: gid("Order", o.legacyId), number: o.number, placedAt: iso(o.placedAt), email: o.email, phone: o.phone, currency: o.currency, totalMinor: o.totalMinor.toString(),
      financialStatus: o.financialStatus, fulfillmentStatus: o.fulfillmentStatus, shippingAddress: o.shippingAddress, billingAddress: o.billingAddress, note: o.note,
      lines: lines.filter((l) => l.orderId === o.id).map((l) => ({ title: l.productTitle, variant: l.variantTitle, quantity: l.quantity, unitPriceMinor: l.unitPriceMinor.toString() })),
    })),
  };
}

/** The orders of this customer that still have to be shipped. Redaction is refused while there are any, unless the operator sends `force`. */
export const ordersToShip = <T extends { status: string; fulfillmentStatus: string; financialStatus: string }>(theirOrders: T[]): T[] =>
  theirOrders.filter((o) => o.status === "open" && o.fulfillmentStatus !== "fulfilled" && o.financialStatus !== "refunded" && o.financialStatus !== "voided");

const unshippedMessage = (toShip: { number: number }[]) =>
  `these orders still have to be shipped: ${toShip.map((o) => `#${o.number}`).join(", ")}. Ship or cancel them, or send force: true`;

/**
 * The refusal a redaction owes a payment that is still being confirmed. An agent's payment attempt keeps the buyer's name, email and address until it
 * settles, because the order that follows the payment is made from them; clearing them under a live attempt would leave money taken with no buyer to
 * ship to. So a redaction waits (409: ask again) while an attempt of theirs is recorded as taken, or its outcome is unknown and the reconciler may
 * still find it (`ATTEMPT_ABANDON_MS` from its start). Past that, or with `force`, the context is cleared and the order that follows is made without it.
 */
async function assertNoPaymentInFlight(db: Db | Tx, orgId: string, cartIds: string[], now: Date) {
  if (!cartIds.length) return;
  const [live] = await db.select({ id: agentPaymentAttempts.id }).from(agentPaymentAttempts)
    .innerJoin(checkouts, and(eq(checkouts.orgId, agentPaymentAttempts.orgId), eq(checkouts.id, agentPaymentAttempts.checkoutId)))
    .where(and(
      eq(agentPaymentAttempts.orgId, orgId), anyOf(checkouts.cartId, cartIds),
      or(eq(agentPaymentAttempts.status, "succeeded"),
        and(inArray(agentPaymentAttempts.status, ["pending", "unknown"]), gt(agentPaymentAttempts.createdAt, new Date(now.getTime() - ATTEMPT_ABANDON_MS)))),
    )).limit(1);
  if (live) throw new WriteError(409, "a payment for this customer is still being confirmed, and its order needs their details: ask again in a few minutes, or send force: true");
}

/** The refusal a redaction would meet, read without changing anything: a request the route can refuse before anything is asked. */
export async function checkRedaction(db: Db | Tx, orgId: string, customerId: string, force: boolean): Promise<void> {
  const [customer] = await db.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId)));
  if (!customer) throw new WriteError(404, "customer not found");
  if (customer.redactedAt || force) return;
  const toShip = ordersToShip(await db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.customerId, customerId))).orderBy(asc(orders.number)));
  if (toShip.length) throw new WriteError(409, unshippedMessage(toShip));
  const theirOrders = await db.select({ id: orders.id }).from(orders).where(and(eq(orders.orgId, orgId), eq(orders.customerId, customerId)));
  const cartIds = await cartsOf(db as Tx, orgId, cartsOfThem(orgId, customerId, [normEmail(customer.email)], uuidArray([customerId]), theirOrders.map((o) => o.id), true), false);
  await assertNoPaymentInFlight(db, orgId, cartIds, new Date());
}

/** The answer to an erasure that could not take a lock it needs (another erasure, a deadlock, a row held too long): 409 `IN_PROGRESS`, retryable. Nothing was changed, so the request is not failed: see `notRun`, run.ts. */
const erasureBusy = (message: string) => Object.assign(userError(409, null, message, "IN_PROGRESS"), { notRun: true });

/**
 * One erasure at a time per shop: the advisory lock, waited for longer than a row lock (`ERASURE_LOCK_WAIT_MS`, default 10 s, under the 15 s statement timeout; the other waits of the transaction keep the
 * default 5 s), because the lock is held for the whole run of the erasure ahead and a queue of them waits its turn. A wait that still runs out ends the request as "not run" (409, retryable, run.ts `notRun`):
 * nothing was changed, the request is not failed for good, and the same request sent again runs it.
 */
async function takeErasureLock(tx: Tx, orgId: string) {
  const waitMs = Number(process.env.ERASURE_LOCK_WAIT_MS);
  await tx.execute(sql`select set_config('lock_timeout', ${String(Number.isInteger(waitMs) && waitMs > 0 ? waitMs : 10_000)}, true)`);
  try {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`erasure:${orgId}`}, 0))`);
  } catch (error) {
    if (pgError(error)?.code !== "55P03") throw error;
    throw erasureBusy("another erasure of this shop is still running; nothing was changed. Send the same request again");
  }
  await tx.execute(sql`select set_config('lock_timeout', ${String(lockTimeoutMs())}, true)`);
}

/**
 * Erases the person. Refused (409) while an order of theirs still has to be shipped, unless `force` says the operator has dealt with it.
 * Repeating it answers with the first request's result and sweeps the rows written for the person since (below), and does nothing else.
 */
export async function redactCustomer(tx: Tx, orgId: string, customerId: string, actor: Actor, force: boolean, now: Date, chunk = ERASURE_CHUNK) {
  try {
    return await eraseCustomer(tx, orgId, customerId, actor, force, now, chunk);
  } catch (error) {
    // A deadlock (40P01) or a row that stayed held past the lock timeout (55P03) ends the whole transaction: nothing was changed, and the same request sent again runs. Never a 500.
    if (lockWaitFailed(error)) throw erasureBusy("this person's records are being changed by another request; nothing was changed. Send the same request again");
    throw error;
  }
}

async function eraseCustomer(tx: Tx, orgId: string, customerId: string, actor: Actor, force: boolean, now: Date, chunk: number) {
  // One erasure at a time per shop. An erasure reads and locks many rows by what they say about the person (their drafts, the requests and events that name them, the drafts of others that carry their address),
  // so two erasures whose records name each other (a draft of one carries the other's address) take the same rows in different orders and deadlock. The lock is taken
  // before any row is: no writer takes it, so none waits for it while holding a row an erasure needs. An erasure is rare, and one runs for milliseconds.
  await takeErasureLock(tx, orgId);
  const customer = await lockCustomer(tx, orgId, customerId);
  // An erasure that is repeated is a sweep: rows written for the person while the first one ran (a draft or cart given their address, which the address history said they held until that erasure
  // committed) are labelled with them but were not read by it. They are found by those labels, and wiped as before. What the first erasure did is not done again (the orders, the customer row, the request, the event).
  const again = customer.redactedAt !== null;
  const [first] = again ? await tx.select({ id: privacyRequests.id }).from(privacyRequests)
    .where(and(eq(privacyRequests.orgId, orgId), eq(privacyRequests.customerId, customerId), eq(privacyRequests.kind, "redact"))).orderBy(asc(privacyRequests.requestedAt)).limit(1) : [];
  const theirOrders = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.customerId, customerId))).orderBy(asc(orders.number));
  const toShip = ordersToShip(theirOrders);
  if (toShip.length && !force && !again) throw new WriteError(409, unshippedMessage(toShip));
  // A payment still being confirmed needs the buyer's details: refuse before anything is changed (a sweep of an erased customer has none to protect).
  if (!force && !again) {
    const guardCarts = await cartsOf(tx, orgId, cartsOfThem(orgId, customerId, [normEmail(customer.email)], uuidArray([customerId]), theirOrders.map((o) => o.id), true), false);
    await assertNoPaymentInFlight(tx, orgId, guardCarts, now);
  }
  const legacy = customer.legacyId.toString();
  const placeholder = `redacted-${legacy}@${REDACTED_DOMAIN}`;
  const orderLegacyIds = theirOrders.map((o) => o.legacyId.toString());
  const tracking = await trackingOf(tx, orgId, theirOrders);

  // Customers merged into this one are this person too: their orders are now this customer's, and the requests, receipts and events that name them are theirs.
  const mergedAway = await tx.select({ id: customerMerges.removedCustomerId, legacyId: customerMerges.removedLegacyId, email: customerMerges.removedEmail }).from(customerMerges)
    .where(and(eq(customerMerges.orgId, orgId), eq(customerMerges.keptCustomerId, customerId)));
  const customerIds = [customerId, ...mergedAway.map((m) => m.id)];
  // Why an earlier privacy request was made is free text about them; that it was made, by whom and when, stays.
  await tx.update(privacyRequests).set({ reason: "[redacted]" })
    .where(and(eq(privacyRequests.orgId, orgId), inArray(privacyRequests.customerId, customerIds), isNotNull(privacyRequests.reason)));
  // The address a contract made through the Admin API ships to, and the one a draft of a new contract holds (db/0741), are theirs too.
  await tx.update(subscriptionContracts).set({ deliveryMethod: null })
    .where(and(eq(subscriptionContracts.orgId, orgId), inArray(subscriptionContracts.customerId, customerIds), sql`${subscriptionContracts.deliveryMethod} is not null`));
  await tx.update(subscriptionDrafts).set({ proposal: sql`jsonb_set(${subscriptionDrafts.proposal}, '{deliveryMethod}', 'null'::jsonb)` })
    .where(and(eq(subscriptionDrafts.orgId, orgId), sql`${subscriptionDrafts.proposal}->>'customerId' = any(${textArray(customerIds)})`));
  // Their subscriptions' notes go, as an order's does. A line's attributes are what each renewal prints: they go once the contract bills no more (cancelled or
  // expired; a paused or failed one can start again). A draft keeps them while committing it could still write its lines over such a contract.
  const contracts = await tx.select({ id: subscriptionContracts.id, status: subscriptionContracts.status }).from(subscriptionContracts)
    .where(and(eq(subscriptionContracts.orgId, orgId), inArray(subscriptionContracts.customerId, customerIds))).orderBy(asc(subscriptionContracts.id)).for("no key update");
  // Match MIT dispatch's lock order: contract, then saved card.
  // The name on a saved card is theirs; the brand, last digits and expiry say nothing about who they are.
  await tx.update(customerPaymentMethods).set({ cardholderName: null }).where(and(eq(customerPaymentMethods.orgId, orgId), inArray(customerPaymentMethods.customerId, customerIds)));
  const eligible = await tx.select({ id: customerPaymentMethods.id }).from(customerPaymentMethods).where(and(
    eq(customerPaymentMethods.orgId, orgId), inArray(customerPaymentMethods.customerId, customerIds), eq(customerPaymentMethods.mitEligible, true),
  ));
  for (const method of eligible) await revokePaymentMethod(tx, orgId, method.id, now);
  const contractIds = contracts.map((c) => c.id);
  const ended = contracts.filter((c) => c.status === "cancelled" || c.status === "expired").map((c) => c.id);
  if (contractIds.length) await tx.update(subscriptionContracts).set({ note: null }).where(and(eq(subscriptionContracts.orgId, orgId), anyOf(subscriptionContracts.id, contractIds), isNotNull(subscriptionContracts.note)));
  // A contract's own attributes (db/0789) are its renewal orders' note_attributes: they go from every contract, as an order's attributes do. [] and not
  // NULL, because a NULL contract reads its origin order's attributes (src/subscriptions/custom-attributes.ts).
  if (contractIds.length) {
    await tx.update(subscriptionContracts).set({ customAttributes: [] })
      .where(and(eq(subscriptionContracts.orgId, orgId), anyOf(subscriptionContracts.id, contractIds), sql`${subscriptionContracts.customAttributes} is distinct from '[]'::jsonb`));
  }
  if (ended.length) await tx.update(subscriptionContracts).set({ lines: withoutAttributes(subscriptionContracts.lines) }).where(and(eq(subscriptionContracts.orgId, orgId), anyOf(subscriptionContracts.id, ended)));
  const theirDrafts = or(
    contractIds.length ? anyOf(subscriptionDrafts.contractId, contractIds) : undefined,
    sql`${subscriptionDrafts.proposal}->>'customerId' = any(${textArray(customerIds)})`,
  );
  await tx.update(subscriptionDrafts).set({ deliveryMethod: null }).where(and(eq(subscriptionDrafts.orgId, orgId), theirDrafts, isNotNull(subscriptionDrafts.deliveryMethod)));
  await tx.update(subscriptionDrafts).set({ note: null }).where(and(eq(subscriptionDrafts.orgId, orgId), theirDrafts, isNotNull(subscriptionDrafts.note)));
  await tx.update(subscriptionDrafts).set({ customAttributes: [] })
    .where(and(eq(subscriptionDrafts.orgId, orgId), theirDrafts, sql`${subscriptionDrafts.customAttributes} is distinct from '[]'::jsonb`));
  // A committed draft is history, and a new contract's draft cannot be committed for an erased customer (src/subscriptions/drafts.ts).
  await tx.update(subscriptionDrafts).set({ lines: withoutAttributes(subscriptionDrafts.lines), removedLines: withoutAttributes(subscriptionDrafts.removedLines) })
    .where(and(eq(subscriptionDrafts.orgId, orgId), theirDrafts, or(eq(subscriptionDrafts.status, "committed"), isNull(subscriptionDrafts.contractId), ended.length ? anyOf(subscriptionDrafts.contractId, ended) : undefined)));
  // A staff edit of one of their drafts (cm.subscription.draft_edit) carries its note and attributes in its parameters, and names the draft alone: db/0623 does
  // not follow a subscription draft to its customer, so the request is found here by the draft's id (below), whatever subject db/0623 recorded for it (none,
  // or a customer an attribute names, such as a gift's recipient).
  const subscriptionDraftIds = (await tx.select({ id: subscriptionDrafts.id }).from(subscriptionDrafts).where(and(eq(subscriptionDrafts.orgId, orgId), theirDrafts))).map((d) => d.id);
  // The addresses that are this person's: the current one, the merged-away ones, the ones they held before (read from the customer's own write history: the structured email of the events and
  // requests that name them), and the ones their orders carry. An address that another customer holds now is theirs, not this person's, and is left out; so is a note that happens to say an address.
  const subjects = uuidArray(customerIds);
  // Whose an address is depends on who held it WHEN THE COPY WAS WRITTEN (db/0622: `cm__customer_emails`, written by the transaction that changes a customer's email, so only an executed change counts).
  // The person's addresses are the ones they held, ever, read from that record; each is matched below only to the rows written while they held it (or before the account that holds it existed).
  // An address another customer holds now, an address a refused update named, an address a note says: none is theirs unless the record says they held it.
  const heldRows = (await tx.execute<{ email: string; from_ms: string; to_ms: string | null }>(sql`select email, floor(extract(epoch from valid_from) * 1000)::text as from_ms, floor(extract(epoch from valid_to) * 1000)::text as to_ms
    from base.cm__customer_emails where org_id = ${orgId} and customer_id = any(${subjects})`)).rows
    .map((h) => ({ email: h.email, from: Number(h.from_ms), to: h.to_ms === null ? null : Number(h.to_ms) }));
  if (!heldRows.some((h) => h.to === null)) heldRows.push({ email: normEmail(customer.email), from: 0, to: null });
  // A staff or shop address that a customer holds is that customer's like any other: the rows ABOUT THE SHOP are excluded by their kind (db/0623, cm_about_shop), not by
  // comparing addresses with what the shop uses today.
  const addresses = [...new Set(heldRows.map((h) => h.email))];
  const belongs = (email: SQL, at: SQL) => sql`base.cm_email_belongs(${orgId}::uuid, ${email}, ${at}, ${subjects})`;
  if (!again) {
    // An address a live customer holds now is theirs. Shopify's customer id is how a bulk import names a row, and it goes from the customer below.
    const elsewhere = new Set((await tx.execute<{ email: string }>(sql`select lower(email) as email from base.cm__customers
      where org_id = ${orgId} and id <> ${customerId} and redacted_at is null and lower(email) = any(${textArray(addresses)})`)).rows.map((r) => r.email));
    const emails = [normEmail(customer.email), ...(await mergedEmailsOf(tx, orgId, customerId)).map(normEmail), ...addresses.filter((e) => !elsewhere.has(e))];
    const legacyIds = [customer.legacyId, ...mergedAway.map((m) => m.legacyId)].map(String);
    const sourceIds = customer.shopifyId ? [customer.shopifyId] : [];
    await redactImportReports(tx, orgId, [...new Set(emails)], [...legacyIds, ...sourceIds, ...[...legacyIds, ...sourceIds].map((id) => gid("Customer", id))]);
  }
  const sourceIds = theirOrders.map((o) => o.sourceId).filter((v): v is string => !!v);
  const orderIds = theirOrders.map((o) => o.id);
  // Who the stored copies are about is read from what was recorded when each row was written (db/0622: `subject_customer_ids`, set by a trigger), so a request written under an
  // address the customer no longer has, or an event with no customer id in it, is still found. The email and the record ids below are only the fallback for rows older than that column.
  // Drafts: a draft that belongs to this person (their customer id), or that belongs to nobody and whose address they held when it was written on the draft (db/0622: `email_holder_id`), or
  // whose address nobody held then and they were the next to hold (a prospect), or that became one of their orders. A draft that belongs to another customer is not wiped: it may have been
  // this person's once (reassigned), or carry a note or an address that looks like theirs; only an address of theirs written on it while they held it goes (below).
  // The drafts are locked as they are read (in key order), and the condition is repeated where they are wiped: a draft that a writer gives to another customer meanwhile is read again by the
  // writer's new state, and is wiped only if it is still this person's (a writer takes the customer's row before the draft's, as this does, so neither waits for the other).
  const draftsOfThem = or(
    inArray(draftOrders.customerId, customerIds),
    and(isNull(draftOrders.customerId), or(
      sql`email_holder_id = any(${subjects})`,
      addresses.length ? sql`(email_holder_id is null and lower(btrim(${draftOrders.email})) = any(${textArray(addresses)})
        and ${belongs(sql`${draftOrders.email}`, sql`coalesce(email_written_at, ${draftOrders.createdAt})`)})` : undefined,
      orderIds.length ? anyOf(draftOrders.completedOrderId, orderIds) : undefined,
    )),
  );
  const draftRows = await tx.select({ id: draftOrders.id, legacyId: draftOrders.legacyId, customerId: draftOrders.customerId }).from(draftOrders)
    .where(and(eq(draftOrders.orgId, orgId), draftsOfThem)).orderBy(asc(draftOrders.id)).for("update");
  const draftIds = draftRows.map((d) => d.id);
  const draftLegacyIds = draftRows.map((d) => d.legacyId.toString());
  // The drafts that belong to nobody: what names them is their id or their address, since no customer was recorded for them. A create request names its draft only in its answer.
  const ownerlessDrafts = draftRows.filter((d) => d.customerId === null);
  const owners: Owners = {
    customers: new Set([legacy, ...mergedAway.map((m) => m.legacyId.toString()), ...customerIds]),
    orders: new Set([...orderLegacyIds, ...orderIds]),
    drafts: new Set([...draftLegacyIds, ...draftIds]),
    emails: addresses,
  };
  // The records a request can name them by: their orders, the fulfilment orders and fulfilments of those, returns, edits and drafts. All are uuids, so a request that holds one of them
  // between quotes is about this person.
  const byOrders = <T extends { id: unknown }>(rows: Promise<T[]>) => (orderIds.length ? rows : Promise.resolve([] as T[]));
  const foRows = await byOrders(tx.select({ id: fulfillmentOrders.id }).from(fulfillmentOrders).where(and(eq(fulfillmentOrders.orgId, orgId), anyOf(fulfillmentOrders.orderId, orderIds))));
  const fulfillmentRows = await byOrders(tx.select({ id: fulfillments.id }).from(fulfillments).where(and(eq(fulfillments.orgId, orgId), anyOf(fulfillments.orderId, orderIds))));
  const returnRows = await byOrders(tx.select({ id: returns.id }).from(returns).where(and(eq(returns.orgId, orgId), anyOf(returns.orderId, orderIds))));
  const editRows = await byOrders(tx.select({ id: orderEdits.id }).from(orderEdits).where(and(eq(orderEdits.orgId, orgId), anyOf(orderEdits.orderId, orderIds))));
  const sessionRows = await byOrders(tx.select({ id: orderEditSessions.id }).from(orderEditSessions).where(and(eq(orderEditSessions.orgId, orgId), anyOf(orderEditSessions.orderId, orderIds))));
  const orderRefs = theirOrders.flatMap((o) => [String(o.number), o.legacyId.toString()]);
  const refIds = [...customerIds, ...orderIds, ...draftIds, ...[foRows, fulfillmentRows, returnRows, editRows].flatMap((rows) => rows.map((r) => String(r.id)))];
  // The governed requests that carried their data in (an import, a customer write, a note, a comment, a hold) keep the digest of their parameters and their status; the parameters, the stored
  // answer (which echoes what was asked), the approver's note and the receipts' detail and note, which hold personal data, are replaced.
  // A refund that Base runs keeps what Base needs to reconcile it (which order, how much, which return): ids and amounts, no personal data.
  // A request is this person's when its recorded subjects are only them and the people merged into them, or when it was recorded with no subject (made before the customer existed, or before
  // 0622) and a structured field of it names them: an address, an id, the order number a held request names, a source id. A request recorded for another customer is not matched by an address.
  const unlabeled = sql`(subject_customer_ids is null or cardinality(subject_customer_ids) = 0)`;
  // A row is wholly this person's when they own it (db/0623: its one customer by its own references), when everyone it names is them (or merged into them), or when it names nobody and carries an
  // address they held when it was written. A row they only share with its owner is not: only their own values go from it, below.
  const wholly = sql`(${unlabeled} or subject_owner_id = any(${subjects}) or subject_customer_ids <@ ${subjects})`;
  // The candidates come from separate queries, each on its own index (the subject GIN of 0623, the address GIN of 0623): OR-ing them with a scan of the text of every row would read the whole table.
  const requestIds = (await tx.execute<{ id: string }>(sql`
    select id from base.cm__gov_requests where org_id = ${orgId} and subject_customer_ids && ${subjects}
    ${addresses.length ? sql`union select id from base.cm__gov_requests where org_id = ${orgId} and subject_emails && ${textArray(addresses)} and ${unlabeled}
      and exists (select 1 from unnest(subject_emails) e where ${belongs(sql`e`, sql`created_at`)})` : sql``}
    ${sourceIds.length ? sql`union select id from base.cm__gov_requests where org_id = ${orgId} and ${unlabeled} and params #>> '{body,sourceIdentifier}' = any(${textArray(sourceIds)})` : sql``}
    ${ownerlessDrafts.length ? sql`union select id from base.cm__gov_requests where org_id = ${orgId} and ${unlabeled} and action like 'cm.draft%'
      and exists (select 1 from unnest(${textArray(ownerlessDrafts.map((d) => d.id))}) ref where position('"' || ref || '"' in params::text) > 0
        or position('"' || ref || '"' in coalesce(outcome::text, '')) > 0 or position('"' || ref || '"' in coalesce(execution_result::text, '')) > 0)` : sql``}`)).rows.map((r) => r.id);
  // A request is theirs by the record it acts on, whatever db/0623 recorded: their order (by id, or by number or legacy id where a request names it so), a
  // fulfilment order, fulfilment, return, edit or edit session of one, one of their subscription contracts or its drafts, or a create of a subscription for
  // them. db/0623 takes a customer's id anywhere in a request as its owner before the order it acts on, so another customer's id typed into its words (a
  // gift's recipient in an address line, an attribute or a hold) makes that customer the owner.
  // Such a request is wiped whole; the other customer's own requests act on their own records and are not these. A draft order is not among these
  // records: it can be given to another customer, and a request made while it was another's stays theirs too (the rules above).
  const orderKeys = [...orderIds, ...orderRefs];
  const recordIds = [...orderIds, ...[foRows, fulfillmentRows, returnRows, editRows, sessionRows].flatMap((rows) => rows.map((r) => String(r.id)))];
  const cartsTheirs = cartsOfThem(orgId, customerId, addresses, subjects, theirOrders.map((o) => o.id), true);
  // Read matching cart ids without taking cart locks yet (preserving customer -> gov_requests -> carts lock order),
  // so guest `cm.checkout.create_session` requests whose carts later became this customer's are erased too.
  const sessionCartIds = await cartsOf(tx, orgId, cartsTheirs, false);
  // One pass over the shop's requests (no index holds these keys).
  const targetRequestIds = (await tx.execute<{ id: string }>(sql`select id from base.cm__gov_requests where org_id = ${orgId} and (
    (action in ('cm.subscription.create', 'cm.subscription.atomic_create') and params #>> '{body,contract,customerId}' = any(${textArray(customerIds)}))
    or params ->> 'idOrNumber' = any(${textArray(orderKeys)}) or params ->> 'id' = any(${textArray(recordIds)}) or params ->> 'returnId' = any(${textArray(recordIds)})
    or (action like 'cm.order.%' and params ->> 'id' = any(${textArray(orderRefs)}))
    or params ->> 'contractId' = any(${textArray(contractIds)}) or params ->> 'draftId' = any(${textArray(subscriptionDraftIds)})
    ${sessionCartIds.length ? sql`or (action = 'cm.checkout.create_session' and (
      outcome #>> '{detail,body,checkoutSession,id}' = any(${textArray(sessionCartIds)})
      or execution_result #>> '{body,checkoutSession,id}' = any(${textArray(sessionCartIds)})
    ))` : sql``})`)).rows.map((r) => r.id);
  // In runs of ids (ERASURE_CHUNK): each row is matched by the same condition as in one statement, and db/0623's trigger reads no other request, so the rows written are the same.
  const matched = new Set(requestIds), targeted = new Set(targetRequestIds);
  const scrubbedIds: string[] = [];
  for (const run of runsOf([...requestIds, ...targetRequestIds], chunk)) {
    const mine = run.filter((id) => matched.has(id)), aimed = run.filter((id) => targeted.has(id));
    const written = await tx.update(govRequests).set({
      // A request that moves money keeps the ids and the amount the books read (returnRefundClaims, waitingExchangeChargeMinor, the Base refund hold), whoever runs it: they name an order, a return and an amount, never the person.
      params: sql`case when ${govRequests.action} in ('cm.payment.refund', 'cm.return.settle_exchange')
        then jsonb_strip_nulls(jsonb_build_object('redacted', true,
          'idOrNumber', params -> 'idOrNumber', 'amountMinor', params -> 'amountMinor', 'returnId', params -> 'returnId', 'mode', params -> 'mode'))
        else jsonb_build_object('redacted', true) end`,
      outcome: OUTCOME_STUB,
      executionResult: sql`case when execution_result is null then null else jsonb_build_object('status', execution_result -> 'status', 'body', jsonb_build_object('redacted', true)) end`,
      decisionNote: sql`case when decision_note is null then null else '[redacted]' end`,
    }).where(and(eq(govRequests.orgId, orgId), or(
      mine.length ? and(anyOf(govRequests.id, mine), wholly) : undefined,
      aimed.length ? anyOf(govRequests.id, aimed) : undefined,
    ) ?? sql`false`)).returning({ id: govRequests.id });
    scrubbedIds.push(...written.map((r) => r.id));
  }
  // A request that names this person and another customer (a reassignment, a transfer) is the other customer's too: only this person's own values in it go.
  // Each stored value is the erased person's by who held the address when THAT value was written: the parameters when the request was made, the outcome and the result when it ran (the last of its
  // settling receipts, else its decision: a held request is approved and runs long after it was made), each receipt when it was appended.
  const outcomeAt = sql`greatest(${govRequests.createdAt}, ${govRequests.decidedAt}, (select max(g.created_at) from base.cm__gov_receipts g
    where g.org_id = cm__gov_requests.org_id and g.request_id = cm__gov_requests.id and g.event in ('executed', 'failed', 'outcome_unknown')))`.mapWith(govRequests.createdAt);
  const sharedRequests = await tx.select({ id: govRequests.id, params: govRequests.params, outcome: govRequests.outcome, result: govRequests.executionResult, createdAt: govRequests.createdAt, outcomeAt }).from(govRequests)
    .where(and(eq(govRequests.orgId, orgId), sql`subject_customer_ids && ${subjects}`, sql`not (subject_customer_ids <@ ${subjects})`, sql`not coalesce(subject_owner_id = any(${subjects}), false)`,
      targetRequestIds.length ? sql`${govRequests.id} <> all(${uuidArray(targetRequestIds)})` : undefined)).for("update");
  // A request still waiting is not about them as a whole when its words only name them (a gift card's note, a refund's
  // reason), so it stays; but the address in those words goes, and only that token: a look-alike (joann@..., or the address with more domain) is another person's. The digest the
  // request was asked with stays as it was, so asking again with the same key still finds it.
  const namedRequests = addresses.length ? await tx.select({ id: govRequests.id, params: govRequests.params }).from(govRequests).where(and(
    eq(govRequests.orgId, orgId), inArray(govRequests.status, ["pending", "approved"]),
    // The shop's own details and a staff address are never a customer's (db/0623 cm_about_shop): a request about the shop keeps its words.
    sql`not base.cm_about_shop(${govRequests.action})`,
    or(...addresses.map((e) => sql`position(${e} in lower(params::text)) > 0`)) ?? sql`false`,
  )).orderBy(asc(govRequests.id)).for("update") : [];
  if (namedRequests.length) {
    const token = addressToken(addresses, "giu");
    for (const row of namedRequests) {
      const params = JSON.stringify(row.params, (_key, value) => (typeof value === "string" ? value.replace(token, "[redacted]") : value));
      if (params === JSON.stringify(row.params)) continue;
      await tx.update(govRequests).set({ params: sql`${params}::jsonb` }).where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, row.id)));
    }
  }
  if (scrubbedIds.length) {
    // The receipts are an append-only log; this transaction, and nothing else, may replace their `detail` and `note` with a marker (db/0621). Its trigger checks each row, so in runs too.
    await tx.execute(sql`select set_config('cm.privacy_erasure', 'on', true)`);
    for (const run of runsOf(scrubbedIds, chunk)) {
      await tx.update(govReceipts).set({ detail: sql`case when detail is null then null else jsonb_build_object('redacted', true) end`, note: sql`case when note is null then null else '[redacted]' end` })
        .where(and(eq(govReceipts.orgId, orgId), anyOf(govReceipts.requestId, run)));
    }
    await tx.execute(sql`select set_config('cm.privacy_erasure', '', true)`);
    // The queue of outcomes still to be told to Base: what Base is told keeps whether it worked and with which status, not what the action returned.
    for (const run of runsOf(scrubbedIds, chunk)) {
      await tx.update(govOutcomeOutbox).set({ outcome: OUTCOME_STUB }).where(and(eq(govOutcomeOutbox.orgId, orgId), anyOf(govOutcomeOutbox.requestId, run)));
    }
  }
  // In a row they only share, their own values are the addresses they held when it was written.
  const ownersAt = (at: Date): Owners => ({ ...owners, emails: [...new Set(heldRows.filter((h) => h.from <= at.getTime() && (h.to === null || at.getTime() < h.to)).map((h) => h.email))] });
  for (const r of sharedRequests) {
    const madeBy = ownersAt(r.createdAt);
    const ranBy = ownersAt(r.outcomeAt);
    await tx.update(govRequests).set({
      params: scrubShared(r.params, madeBy) as never, outcome: r.outcome === null ? null : scrubShared(r.outcome, ranBy) as never,
      executionResult: r.result === null ? null : scrubShared(r.result, ranBy) as never,
    }).where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, r.id)));
    // What is still to be told to Base about it says the same: the other customer's values stay, this person's go (lesson 31). The queue holds the outcome, written when it was queued (the request itself
    // is settled only when Base has heard it), so it takes the owners at that time.
    const [queued] = await tx.select({ outcome: govOutcomeOutbox.outcome, createdAt: govOutcomeOutbox.createdAt }).from(govOutcomeOutbox).where(and(eq(govOutcomeOutbox.orgId, orgId), eq(govOutcomeOutbox.requestId, r.id))).for("update");
    if (queued) await tx.update(govOutcomeOutbox).set({ outcome: scrubShared(queued.outcome, ownersAt(queued.createdAt)) as never }).where(and(eq(govOutcomeOutbox.orgId, orgId), eq(govOutcomeOutbox.requestId, r.id)));
    // A receipt of that request that holds one of their addresses as a value, one they held when the receipt was written, keeps nothing but the marker (the only change a receipt may take, db/0621).
    const receipts = await tx.select({ id: govReceipts.id, createdAt: govReceipts.createdAt, detail: govReceipts.detail }).from(govReceipts)
      .where(and(eq(govReceipts.orgId, orgId), eq(govReceipts.requestId, r.id), sql`detail is not null`));
    const holding = receipts.filter((g) => { const text = JSON.stringify(g.detail).toLowerCase(); return ownersAt(g.createdAt).emails.some((a) => text.includes(`"${a}"`)); }).map((g) => g.id);
    if (holding.length) {
      await tx.execute(sql`select set_config('cm.privacy_erasure', 'on', true)`);
      await tx.update(govReceipts).set({ detail: sql`jsonb_build_object('redacted', true)` }).where(and(eq(govReceipts.orgId, orgId), inArray(govReceipts.id, holding)));
      await tx.execute(sql`select set_config('cm.privacy_erasure', '', true)`);
    }
  }
  if (customerIds.length) {
    // Customer metafields can hold personal notes or preferences typed by staff or apps.
    await tx.update(metafields).set({ value: "[redacted]", updatedAt: now, version: sql`${metafields.version} + 1` })
      .where(and(eq(metafields.orgId, orgId), eq(metafields.ownerType, "CUSTOMER"), anyOf(metafields.ownerId, customerIds), ne(metafields.value, "[redacted]")));
    for (const cid of customerIds) await releaseCustomerStoreCreditHolds(tx, orgId, cid, now);
  }
  // Free text staff wrote about the person's orders, and the carrier's scans, which can name the doorstep.
  if (orderIds.length) {
    await tx.update(fulfillmentEvents).set({ message: null, address1: null, city: null, province: null, country: null, zip: null, latitude: null, longitude: null })
      .where(and(eq(fulfillmentEvents.orgId, orgId), anyOf(fulfillmentEvents.orderId, orderIds)));
    await tx.update(fulfillmentHolds).set({
      reasonNotes: null,
      externalId: null,
      handle: sql`case when ${fulfillmentHolds.handle} = '' or ${fulfillmentHolds.handle} like 'fraud:%' or ${fulfillmentHolds.handle} like 'landed_cost:%' then ${fulfillmentHolds.handle} else concat('redacted-', ${fulfillmentHolds.id}::text) end`,
    }).where(and(eq(fulfillmentHolds.orgId, orgId), anyOf(fulfillmentHolds.orderId, orderIds)));
    if (addresses.length) {
      const flagged = await tx.select({ id: orders.id, holdReason: orders.holdReason, attentionReason: orders.attentionReason })
        .from(orders).where(and(eq(orders.orgId, orgId), anyOf(orders.id, orderIds)));
      const token = addressToken(addresses.map((a) => a.toLowerCase()), "giu");
      const scrubEmailText = (text: string | null): string | null => (text ? text.replace(token, "[redacted]") : text);
      for (const row of flagged) {
        const nextHold = scrubEmailText(row.holdReason);
        const nextAttention = scrubEmailText(row.attentionReason);
        if (nextHold !== row.holdReason || nextAttention !== row.attentionReason) {
          await tx.update(orders).set({ holdReason: nextHold, attentionReason: nextAttention })
            .where(and(eq(orders.orgId, orgId), eq(orders.id, row.id)));
        }
      }
    }
    await tx.update(fulfillmentOrders).set({ requestMessage: null })
      .where(and(eq(fulfillmentOrders.orgId, orgId), anyOf(fulfillmentOrders.orderId, orderIds), isNotNull(fulfillmentOrders.requestMessage)));
    await tx.update(shippingLabels).set({ labelUrl: null, lastError: null, serviceName: null })
      .where(and(eq(shippingLabels.orgId, orgId), anyOf(shippingLabels.orderId, orderIds)));
    // An order metafield can carry text from the buyer even when it has a merchant-defined key.
    await tx.update(metafields).set({ value: "[redacted]", updatedAt: now, version: sql`${metafields.version} + 1` })
      .where(and(eq(metafields.orgId, orgId), eq(metafields.ownerType, "ORDER"), anyOf(metafields.ownerId, orderIds), ne(metafields.value, "[redacted]")));
    // Why a hold was ended. The column is set exactly when the hold was resolved (a CHECK), so it takes the marker.
    await tx.update(orders).set({ holdResolutionNote: "[redacted]" }).where(and(eq(orders.orgId, orgId), anyOf(orders.id, orderIds), isNotNull(orders.holdResolutionNote)));
    // An edit's note. The history is append-only; this transaction may replace the note with the marker and change nothing else (db/0755).
    await tx.execute(sql`select set_config('cm.privacy_erasure', 'on', true)`);
    await tx.update(orderEdits).set({ note: "[redacted]" }).where(and(eq(orderEdits.orgId, orgId), anyOf(orderEdits.orderId, orderIds), isNotNull(orderEdits.note), ne(orderEdits.note, "[redacted]")));
    await tx.execute(sql`select set_config('cm.privacy_erasure', '', true)`);
    // A staged edit: a discount's description is words about them; a custom item's title is what was typed by hand. An edit still open keeps its
    // titles, because committing it puts those items on the order to be made. Prices, quantities and ids stay.
    await tx.update(orderEditSessions).set({
      discounts: sql`(select coalesce(jsonb_agg(jsonb_set(e, '{description}', '"[redacted]"') order by o), '[]'::jsonb) from jsonb_array_elements(discounts) with ordinality as t(e, o))`,
      lines: sql`case when status = 'open' then lines else (select coalesce(jsonb_agg(case when e ->> 'variantId' is null then jsonb_set(e, '{title}', '"[redacted]"') else e end order by o), '[]'::jsonb) from jsonb_array_elements(lines) with ordinality as t(e, o)) end`,
    }).where(and(eq(orderEditSessions.orgId, orgId), anyOf(orderEditSessions.orderId, orderIds)));
    await tx.update(orderComments).set({ message: "[redacted]" }).where(and(eq(orderComments.orgId, orgId), anyOf(orderComments.orderId, orderIds)));
    await tx.update(returns).set({ note: null, declineNote: null }).where(and(eq(returns.orgId, orgId), anyOf(returns.orderId, orderIds)));
    await tx.update(returnLines).set({ customerNote: null }).where(and(eq(returnLines.orgId, orgId), anyOf(returnLines.orderId, orderIds)));
    if (returnRows.length) {
      await tx.update(reverseDeliveries).set({
        trackingNumber: null, trackingUrl: null, trackingCompany: null, labelUrl: null, labelCreatedAt: null, labelUpdatedAt: null,
      }).where(and(eq(reverseDeliveries.orgId, orgId), anyOf(reverseDeliveries.returnId, returnRows.map(r => r.id))));
    }
    // A refund plan also stores the return receipt used on retry. Keep its financial evidence.
    await tx.update(refundPlans).set({ result: sql`${refundPlans.result} #- '{processedReturn,deliveries}'` })
      .where(and(eq(refundPlans.orgId, orgId), anyOf(refundPlans.orderId, orderIds), sql`${refundPlans.result} #> '{processedReturn,deliveries}' is not null`));
    // Why staff dismissed a money finding about one of these orders (a dismissed finding always has a reason).
    await tx.update(reconcileFindings).set({ dismissedReason: "[redacted]" }).where(and(eq(reconcileFindings.orgId, orgId), anyOf(reconcileFindings.orderId, orderIds), isNotNull(reconcileFindings.dismissedReason)));
    // Staff's words for an exchange's discount ("goodwill for Ada") are free text about this customer too.
    await tx.update(returnExchangeLines).set({ discountDescription: null }).where(and(eq(returnExchangeLines.orgId, orgId), anyOf(returnExchangeLines.orderId, orderIds)));
    await tx.update(refunds).set({ reason: sql`case when reason is null then null else '[redacted]' end` }).where(and(eq(refunds.orgId, orgId), anyOf(refunds.orderId, orderIds)));
    // The governed refund's stored answer repeats the refund's reason as `refund.note` (db/0020): the same free text, the same word.
    await tx.update(refundPlans).set({ result: sql`jsonb_set(${refundPlans.result}, '{refund,note}', '"[redacted]"'::jsonb)` })
      .where(and(eq(refundPlans.orgId, orgId), anyOf(refundPlans.orderId, orderIds), sql`${refundPlans.result} #>> '{refund,note}' is not null`));
  }
  // A gift card's note is free text about whoever it was for: the cards issued for their orders, and the cards whose events name them.
  const cardLegacyIds = (await tx.execute<{ id: string }>(sql`select distinct payload ->> 'id' as id from base.cm__outbox where org_id = ${orgId} and topic like 'gift_cards/%' and subject_customer_ids && ${subjects} and subject_customer_ids <@ ${subjects}`)).rows.map((r) => r.id).filter(Boolean);
  const cardIds = [
    ...(orderIds.length ? (await tx.select({ id: orderGiftCards.giftCardId }).from(orderGiftCards).where(and(eq(orderGiftCards.orgId, orgId), anyOf(orderGiftCards.orderId, orderIds)))).map((r) => r.id) : []),
    ...(cardLegacyIds.length ? (await tx.select({ id: giftCards.id }).from(giftCards).where(and(eq(giftCards.orgId, orgId), sql`${giftCards.legacyId}::text = any(${textArray(cardLegacyIds)})`))).map((r) => r.id) : []),
  ];
  if (cardIds.length) await tx.update(giftCards).set({ note: sql`case when note is null then null else '[redacted]' end` }).where(and(eq(giftCards.orgId, orgId), anyOf(giftCards.id, cardIds)));
  // Another customer's draft that carries an address of theirs, written while they held it: the address goes, the draft (the other customer's) stays.
  await tx.execute(sql`update base.cm__draft_orders set email = null where org_id = ${orgId} and email_holder_id = any(${subjects}) and customer_id is not null and not (customer_id = any(${subjects}))`);
  if (draftIds.length) {
    // A draft keeps its lines, amounts and status; what names the person goes: its address, its note, custom line titles, and per-line attributes on all lines.
    await tx.update(draftOrders).set({
      email: null, shippingAddress: null, billingAddress: null, note: null,
      lines: sql`(select coalesce(jsonb_agg(
        case when e ? 'attributes'
          then jsonb_set(case when e ->> 'variantId' is null then jsonb_set(e, '{title}', '"[redacted]"') else e end, '{attributes}', '[]'::jsonb)
          else case when e ->> 'variantId' is null then jsonb_set(e, '{title}', '"[redacted]"') else e end
        end order by o), '[]'::jsonb) from jsonb_array_elements(lines) with ordinality as t(e, o))`,
    }).where(and(eq(draftOrders.orgId, orgId), anyOf(draftOrders.id, draftIds), draftsOfThem));
  }

  for (const o of again ? [] : theirOrders) {
    // Read under the row's lock: what is kept is what the row holds when it is wiped.
    const [held] = await tx.select({ history: orders.shopifyHistory, attributes: orders.attributes }).from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, o.id))).for("no key update");
    // The history names refunds and lines by id: only the ids this order's rows hold are kept.
    const refundIds = await tx.select({ id: refunds.stripeRefundId }).from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, o.id)));
    const lineIds = await tx.select({ id: orderLines.id }).from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, o.id)));
    const ids = { refundIds: new Set(refundIds.flatMap((r) => r.id ?? [])), lineIds: new Set(lineIds.map((l) => l.id)) };
    await tx.update(orders).set({ shopifyHistory: keptHistory(held.history, ids), attributes: keptAttributes(held.attributes),
      email: `redacted-${o.legacyId}@${REDACTED_DOMAIN}`, phone: null, shippingAddress: null, billingAddress: null, note: null, updatedAt: now,
      version: sql`${orders.version} + 1`,
      // Ends the signed status links sent out before now (db/0029).
      statusLinkEpoch: sql`${orders.statusLinkEpoch} + 1`,
    }).where(and(eq(orders.orgId, orgId), eq(orders.id, o.id)));
    await preserveBaseRefundLinks(tx, o);
  }
  // What is typed on an order line (an engraving) is what gets made: it goes once nothing is left to make, on an order that is fulfilled or cancelled. `force` does not change that.
  // Read under the order's row lock, so a fulfilment being cancelled is waited for; and on a repeat too, so an order made after the erasure loses the words when the erasure is sent again.
  const finished = orderIds.length
    ? (await tx.select({ id: orders.id }).from(orders)
      .where(and(eq(orders.orgId, orgId), anyOf(orders.id, orderIds), or(eq(orders.fulfillmentStatus, "fulfilled"), eq(orders.status, "cancelled"))))
      .orderBy(asc(orders.number)).for("no key update")).map((o) => o.id)
    : [];
  // An order reads fulfilled while a provider's fulfilment is pending (no answer yet) or open (accepted, not left): a refusal or a cancel makes it unfulfilled again,
  // so it keeps its words until every fulfilment has shipped (success) or given its units back. Read after the lock: a fulfilment's writer locks the order first.
  const unconfirmed = finished.length
    ? new Set((await tx.selectDistinct({ id: fulfillments.orderId }).from(fulfillments)
      .where(and(eq(fulfillments.orgId, orgId), anyOf(fulfillments.orderId, finished), inArray(fulfillments.status, ["pending", "open"])))).map((r) => r.id))
    : new Set<string>();
  const made = finished.filter((id) => !unconfirmed.has(id));
  if (made.length) {
    // An order line is frozen; this transaction, and nothing else, may empty its attributes (db/0754).
    await tx.execute(sql`select set_config('cm.privacy_erasure', 'on', true)`);
    await tx.update(orderLines).set({ attributes: [] }).where(and(eq(orderLines.orgId, orgId), anyOf(orderLines.orderId, made), sql`${orderLines.attributes} <> '[]'::jsonb`));
    await tx.execute(sql`select set_config('cm.privacy_erasure', '', true)`);
  }
  // The cart and checkout copies of their contact data, and the personal parts of the provider payloads that name them (matched by address and by their orders' Stripe ids).
  const heldCarts = await cartsOf(tx, orgId, cartsTheirs, true);
  if (heldCarts.length) {
    await tx.update(carts).set({
      buyerEmail: null, buyerPhone: null, deliveryAddress: null, billingAddress: null, note: null, attributes: [], cartMetafields: [],
      successUrl: null, cancelUrl: null,
      verifiedCustomerId: null, verifiedSessionId: null, useStoreCredit: false, updatedAt: now, version: sql`${carts.version} + 1`,
    }).where(and(eq(carts.orgId, orgId), anyOf(carts.id, heldCarts), cartsTheirs));
    // Words typed on a line (an engraving), on the cart and on each checkout's copy of its lines. Quantities and amounts stay.
    await tx.update(cartLines).set({ attributes: [] }).where(and(eq(cartLines.orgId, orgId), anyOf(cartLines.cartId, heldCarts)));
    // Function run history holds the cart's query results, output and logs: keep the metrics, drop what could name the buyer.
    await tx.update(functionRuns).set({ inputJson: null, outputJson: null, logs: "", errorMessage: null })
      .where(and(eq(functionRuns.orgId, orgId), anyOf(functionRuns.cartId, heldCarts)));
    // Every checkout of their carts loses its attributes, as their orders do: the checkout page keeps an OPTIONAL phone there (`_shipping_phone`).
    await tx.update(checkouts).set({ giftDeliveryAddress: null, attributes: [], note: null,
      lines: withoutAttributes(checkouts.lines),
    }).where(and(eq(checkouts.orgId, orgId), anyOf(checkouts.cartId, heldCarts)));
    // What agents gave for those carts: the buyer's name and phone, notes, the settlement context, the stored replay answers and the vault tokens bound to them.
    const agentIds = (await tx.select({ id: agentCheckouts.id }).from(agentCheckouts).where(and(eq(agentCheckouts.orgId, orgId), anyOf(agentCheckouts.cartId, heldCarts)))).map((r) => r.id);
    if (agentIds.length) {
      await tx.update(agentCheckouts).set({ buyerFirstName: null, buyerLastName: null, buyerPhone: null, consent: {}, metadata: {}, canceledSnapshot: null, updatedAt: now, version: sql`${agentCheckouts.version} + 1` })
        .where(and(eq(agentCheckouts.orgId, orgId), anyOf(agentCheckouts.id, agentIds)));
      // An attempt belongs to the cart's checkout (cm__checkouts), not to the agent's session row: the two have different ids.
      await tx.update(agentPaymentAttempts).set({ settlementContext: null, updatedAt: now }).where(and(
        eq(agentPaymentAttempts.orgId, orgId),
        inArray(agentPaymentAttempts.checkoutId, tx.select({ id: checkouts.id }).from(checkouts).where(and(eq(checkouts.orgId, orgId), anyOf(checkouts.cartId, heldCarts)))),
      ));
      await tx.delete(agentIdempotency).where(and(eq(agentIdempotency.orgId, orgId), anyOf(agentIdempotency.checkoutId, agentIds)));
      await tx.delete(delegatedPaymentTokens).where(and(eq(delegatedPaymentTokens.orgId, orgId), anyOf(delegatedPaymentTokens.checkoutSessionId, agentIds)));
    }
  }
  // A checkout may key its snapshot by checkout UUID. Recurring snapshots have
  // a cycle link. Replacing an unsent quote leaves its old snapshot linked by contract only.
  const buyerCheckouts = sql`select id from base.cm__checkouts where org_id = ${orgId} and cart_id = any(${uuidArray(heldCarts)})`;
  const buyerCycles = sql`select c.snapshot_id, c.payment_provider, c.provider_account_id, c.merchant_account_id, c.provider_payment_id
    from base.cm__subscription_cycle_charges c join base.cm__subscription_contracts s on s.org_id = c.org_id and s.id = c.contract_id
    where c.org_id = ${orgId} and s.customer_id = any(${subjects})`;
  await tx.execute(sql`update base.cm__payment_snapshots set customer_details_ciphertext = null, erased_at = ${now}
    where org_id = ${orgId} and erased_at is null and (id in (${buyerCheckouts}) or id in (select snapshot_id from (${buyerCycles}) cycles)
      or money ->> 'contractId' = any(${textArray(contractIds)}))`);

  // A provider can reuse an id under another merchant. Match all of this buyer's
  // routes, retaining a legacy Stripe match for rows awaiting backfill.
  const ownedOrders = uuidArray(orderIds);
  const matchesReference = sql`exists (
    select from (
      select payment_provider, provider_account_id, merchant_account_id, coalesce(provider_payment_id, stripe_payment_intent_id),
        coalesce(provider_charge_id, stripe_charge_id), null::text, null::text
        from base.cm__orders where org_id = ${orgId} and id = any(${ownedOrders})
      union all select provider, provider_account_id, merchant_account_id, provider_payment_id, provider_charge_id, null, null
        from base.cm__payment_transactions where org_id = ${orgId} and order_id = any(${ownedOrders})
      union all select payment_provider, provider_account_id, merchant_account_id, coalesce(provider_payment_id, payment_intent), null,
        coalesce(provider_refund_id, stripe_refund_id), null from base.cm__refunds where org_id = ${orgId} and order_id = any(${ownedOrders})
      union all select payment_provider, provider_account_id, merchant_account_id, coalesce(provider_payment_id, payment_intent),
        coalesce(provider_charge_id, stripe_charge_id), null, coalesce(provider_dispute_id, stripe_dispute_id)
        from base.cm__disputes where org_id = ${orgId} and order_id = any(${ownedOrders})
      union all select payment_provider, provider_account_id, merchant_account_id, provider_payment_id, null, null, null
        from base.cm__return_settlements where org_id = ${orgId} and order_id = any(${ownedOrders})
      union all select payment_provider, provider_account_id, merchant_account_id, provider_payment_id, null, null, null
        from base.cm__checkouts where org_id = ${orgId} and id in (${buyerCheckouts})
      union all select payment_provider, provider_account_id, merchant_account_id, coalesce(provider_payment_id, stripe_payment_intent_id), null, null, null
        from base.cm__payment_attempts where org_id = ${orgId} and checkout_id in (${buyerCheckouts})
      union all select payment_provider, provider_account_id, merchant_account_id, provider_payment_id, provider_charge_id, null, null
        from base.cm__agent_payment_attempts where org_id = ${orgId} and checkout_id in (${buyerCheckouts})
      union all select payment_provider, provider_account_id, merchant_account_id, provider_payment_id, null, null, null from (${buyerCycles}) cycles
    ) refs(psp, parent, merchant, payment, charge, refund, dispute)
    where ${providerEvents.provider} = coalesce(refs.psp, 'stripe')
      and (refs.parent is null or ${providerEvents.providerAccountId} is null or refs.parent = ${providerEvents.providerAccountId})
      and (refs.merchant is null or ${providerEvents.merchantAccountId} is null or refs.merchant = ${providerEvents.merchantAccountId})
      and (refs.payment = ${providerEvents.providerPaymentId} or refs.charge = ${providerEvents.providerChargeId}
        or refs.refund = ${providerEvents.providerRefundId} or refs.dispute = ${providerEvents.providerDisputeId}))`;
  const stripeIds = theirOrders.flatMap((o) => [o.stripeCheckoutSessionId, o.stripePaymentIntentId, o.stripeChargeId]).filter((v): v is string => !!v);
  // An event still waiting to be processed keeps its body: its replay books the money (a renewal order, a dispute's reason). Its error goes all the same.
  // It is marked as theirs (db/0761), because the addresses that matched it are gone after this, and a repeat erasure after it is processed clears it.
  // A card event is the exception, whoever's card it is: its body holds the name and address it was paid in (stubbed below).
  const keepsBody = sql`(processed_at is null and type not like 'payment_method.%')`;
  const unlessWaiting = { payload: sql`case when ${keepsBody} then payload else ${PAYLOAD_STUB} end`, lastError: ERROR_MARKER,
    erasedFor: sql`case when ${keepsBody} then array(select distinct unnest(coalesce(erased_for, '{}') || ${subjects})) else null end` };
  await tx.update(providerEvents).set({ payload: PAYLOAD_STUB, erasedFor: null }).where(and(eq(providerEvents.orgId, orgId), isNotNull(providerEvents.processedAt), sql`erased_for && ${subjects}`));
  await tx.update(providerEvents).set(unlessWaiting).where(and(
    eq(providerEvents.orgId, orgId),
    sql`(${matchesReference} or ${addresses.length ? sql`exists (select 1 from unnest(${textArray(addresses)}) a where position(${'"'} || a || ${'"'} in lower(payload::text)) > 0 and ${belongs(sql`a`, sql`received_at`)})` : sql`false`}
      ${stripeIds.length ? sql`or payload #>> '{data,object,id}' = any(${textArray(stripeIds)}) or payload #>> '{data,object,payment_intent}' = any(${textArray(stripeIds)})` : sql``})`,
  ));
  // A card event is theirs when it names one of their saved cards, or the Stripe customer of one of their contracts as its customer now or, as a
  // detached card does, before (in every shape the shop's own check accepts: src/subscriptions/payment-methods.ts).
  const theirCards = sql`select stripe_payment_method_id from base.cm__customer_payment_methods where org_id = ${orgId} and customer_id::text = any(${textArray(customerIds)})`;
  const theirStripeCustomers = sql`select stripe_customer_id from base.cm__subscription_contracts where org_id = ${orgId} and customer_id::text = any(${textArray(customerIds)}) and stripe_customer_id is not null
    union select stripe_customer_id from base.cm__customer_payment_methods where org_id = ${orgId} and customer_id::text = any(${textArray(customerIds)})`;
  // A card event is stubbed even while it waits: its body holds the card's name, address, phone and fingerprint. The stub keeps the card's id, so a
  // waiting detached event still revokes the saved card (applyPaymentMethodEvent); a waiting attached or updated one names no customer and saves nothing.
  await tx.update(providerEvents).set({ payload: PAYLOAD_STUB, lastError: ERROR_MARKER }).where(and(eq(providerEvents.orgId, orgId), sql`${providerEvents.type} like 'payment_method.%'`,
    sql`(payload #>> '{data,object,id}' in (${theirCards}) or ${stripeCustomerOfPayload(sql`payload`, "object")} in (${theirStripeCustomers})
      or ${stripeCustomerOfPayload(sql`payload`, "previous_attributes")} in (${theirStripeCustomers}))`));
  // Invoice and subscription events name no address or order: their Stripe customer or subscription says whose they are. A dispute can name only its charge.
  const theirSubscriptions = sql`select stripe_subscription_id from base.cm__subscription_contracts where org_id = ${orgId} and customer_id::text = any(${textArray(customerIds)})`;
  await tx.update(providerEvents).set(unlessWaiting).where(and(eq(providerEvents.orgId, orgId), sql`(
    (${providerEvents.type} like 'invoice.%' and (payload #>> '{data,object,customer}' in (${theirStripeCustomers})
      or coalesce(payload #>> '{data,object,subscription}', payload #>> '{data,object,parent,subscription_details,subscription}') in (${theirSubscriptions})))
    or (${providerEvents.type} like 'customer.subscription.%' and (payload #>> '{data,object,id}' in (${theirSubscriptions}) or payload #>> '{data,object,customer}' in (${theirStripeCustomers})))
    ${stripeIds.length ? sql`or (${providerEvents.type} like 'charge.dispute.%' and payload #>> '{data,object,charge}' = any(${textArray(stripeIds)}))` : sql``})`));
  if (!again) {
    await tx.delete(customerAddresses).where(and(eq(customerAddresses.orgId, orgId), eq(customerAddresses.customerId, customerId)));
    await tx.delete(customerComments).where(and(eq(customerComments.orgId, orgId), eq(customerComments.customerId, customerId)));
    await tx.delete(customerInvites).where(and(eq(customerInvites.orgId, orgId), eq(customerInvites.customerId, customerId)));
    await tx.update(customerTokens).set({ revokedAt: now }).where(and(eq(customerTokens.orgId, orgId), eq(customerTokens.customerId, customerId), isNull(customerTokens.revokedAt)));
    await tx.delete(authCodes).where(and(eq(authCodes.orgId, orgId), eq(authCodes.customerId, customerId)));
    if (addresses.length) await tx.delete(loginCodes).where(and(eq(loginCodes.orgId, orgId), sql`lower(btrim(${loginCodes.email})) = any(${textArray(addresses)}) and ${belongs(sql`${loginCodes.email}`, sql`${loginCodes.createdAt}`)}`));
    await tx.update(customers).set({
      tags: [], note: null, taxExempt: false, taxExemptions: [], accountInvitedAt: null, email: placeholder, firstName: null, lastName: null, phone: null, locale: null, shopifyId: null, acceptsMarketing: false,
      smsMarketingConsent: null, smsMarketingState: "not_subscribed", smsOptInLevel: null, smsConsentSource: null, smsConsentAt: null, emailVerifiedAt: null, redactedAt: now, updatedAt: now,
      version: sql`${customers.version} + 1`,
    }).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId)));
  }

  // The outbox keeps what it was told to say; what it says about this person is removed. An email still waiting to go out is cancelled.
  // Every event whose subject is this person (db/0622), whatever its topic, and, for rows older than that column, every event that names one of their ids or addresses where an owner's id
  // goes: this runs for a customer with no orders too, and for events about their drafts. A rule by owner, not a list of topics.
  // Each candidate query is on its own index: the subject GIN, the address GIN (0623), the recipient, and a draft's id among the draft events. Not one OR over the text of every row.
  // An address matches only a row written while they held it (or before the account that holds it existed): `viaAddress` rows are theirs by that rule, and so are the events of a draft that is wiped.
  const unlabeledOutbox = sql`(subject_customer_ids is null or cardinality(subject_customer_ids) = 0)`;
  const idsOf = async (query: SQL) => new Set((await tx.execute<{ id: string }>(query)).rows.map((r) => r.id));
  const viaAddress = addresses.length ? await idsOf(sql`select id from base.cm__outbox where org_id = ${orgId} and subject_emails && ${textArray(addresses)} and ${unlabeledOutbox}
    and exists (select 1 from unnest(subject_emails) e where ${belongs(sql`e`, sql`created_at`)})`) : new Set<string>();
  const viaRecipient = await idsOf(sql`select id from base.cm__outbox where org_id = ${orgId} and email_recipient = any(${textArray(customerIds)})
    ${addresses.length ? sql`union select id from base.cm__outbox where org_id = ${orgId} and lower(email_recipient) = any(${textArray(addresses)}) and topic not like 'staff\_notifications/%'
      and ${belongs(sql`email_recipient`, sql`created_at`)}` : sql``}`);
  const viaDraft = ownerlessDrafts.length ? await idsOf(sql`select id from base.cm__outbox where org_id = ${orgId} and topic like 'draft_orders/%' and ${unlabeledOutbox}
    and payload ->> 'id' = any(${textArray(ownerlessDrafts.map((d) => d.legacyId.toString()))})`) : new Set<string>();
  const outboxIds = [...new Set([...(await idsOf(sql`select id from base.cm__outbox where org_id = ${orgId} and subject_customer_ids && ${subjects}`)), ...viaAddress, ...viaRecipient, ...viaDraft])];
  const candidates = outboxIds.length
    ? await tx.select({ id: outbox.id, topic: outbox.topic, payload: outbox.payload, snapshot: outbox.snapshot, labels: outbox.subjectCustomerIds, owner: outbox.subjectOwnerId, createdAt: outbox.createdAt })
      .from(outbox).where(and(eq(outbox.orgId, orgId), anyOf(outbox.id, outboxIds))).for("update")
    : [];
  const wholeSubjects = new Set(customerIds);
  const named = candidates.filter((r) => r.labels && r.labels.some((l) => wholeSubjects.has(l)));
  // An event about one of their orders is theirs by the order it names, as db/0623 reads it (an order's own event by its id, another by its order_id), whatever
  // customer its words name: as with the requests above, another customer's id typed into it (a gift's recipient) does not make it that customer's. db/0623
  // recorded the order's customer among its subjects, so it is among the named rows.
  const theirOrderKeys = new Set(orderLegacyIds);
  const aboutTheirOrder = (r: (typeof candidates)[number]) => {
    const p = r.payload as { id?: unknown; order_id?: unknown; order?: { id?: unknown }; fulfillment_order?: { order_id?: unknown }; original_fulfillment_order?: { order_id?: unknown } } | null;
    return [/^orders\//.test(r.topic) ? p?.id : undefined, p?.order_id, p?.order?.id, p?.fulfillment_order?.order_id, p?.original_fulfillment_order?.order_id]
      .some((v) => v !== undefined && v !== null && theirOrderKeys.has(String(v)));
  };
  // Wholly this person's: they own it (its one customer by its own references), every subject recorded for it is them (or someone merged into them), it names nobody and carries an address they held when it was
  // written, it is an event of a draft that is wiped, it is about one of their orders, or it is addressed to them.
  const owned = candidates.filter((r) => viaRecipient.has(r.id) || (named.includes(r) && aboutTheirOrder(r)) || (named.includes(r)
    ? (r.owner !== null && wholeSubjects.has(r.owner)) || r.labels!.every((l) => wholeSubjects.has(l))
    : viaAddress.has(r.id) || viaDraft.has(r.id)));
  // Shared with another customer (a reassigned draft, a transfer, an address in someone else's row): the row is theirs too, so only this person's own values go.
  const shared = named.filter((r) => !owned.includes(r));
  for (const row of owned) {
    const payload = STUBBED_TOPICS.test(row.topic) ? { id: (row.payload as Record<string, unknown>).id ?? null, redacted: true } : scrubPayload(row.payload);
    const snapshot = row.snapshot === null ? null : (STUBBED_TOPICS.test(row.topic) ? { redacted: true } : scrubPayload(row.snapshot));
    await tx.update(outbox).set({ payload: payload as never, snapshot: snapshot as never }).where(and(eq(outbox.orgId, orgId), eq(outbox.id, row.id)));
  }
  for (const row of shared) {
    const snapshot = row.snapshot === null ? null : scrubShared(row.snapshot, ownersAt(row.createdAt));
    await tx.update(outbox).set({ payload: scrubShared(row.payload, ownersAt(row.createdAt)) as never, snapshot: snapshot as never }).where(and(eq(outbox.orgId, orgId), eq(outbox.id, row.id)));
  }
  if (owned.length) {
    const ownedIds = uuidArray(owned.map((r) => r.id));
    // A webhook delivery keeps the body it first sent, so that a retry sends the same bytes. A body about this person is dropped: a retry renders the event again, from the payload above.
    await tx.execute(sql`update base.cm__webhook_deliveries set body = null where org_id = ${orgId} and body is not null and outbox_id = any(${ownedIds})`);
    // An address the row was to be sent to, and what a failed send or delivery said (a bounce quotes the address). An error stays an error, so it still reads as one.
    if (addresses.length) await tx.update(outbox).set({ emailRecipient: null })
      .where(and(eq(outbox.orgId, orgId), sql`id = any(${ownedIds})`, sql`topic not like 'staff\_notifications/%'`, sql`lower(email_recipient) = any(${textArray(addresses)})`));
    await tx.update(outbox).set({ lastError: "[redacted]" }).where(and(eq(outbox.orgId, orgId), sql`id = any(${ownedIds})`, isNotNull(outbox.lastError), ne(outbox.lastError, "customer redacted")));
    await tx.execute(sql`update base.cm__webhook_deliveries set last_error = '[redacted]' where org_id = ${orgId} and last_error is not null and outbox_id = any(${ownedIds})`);
    // What would still be sent to the person themselves is not sent: only an email addressed to them, or about nobody else.
    await tx.update(outbox).set({ deliveredAt: now, lastError: "customer redacted" })
      .where(and(eq(outbox.orgId, orgId), isNull(outbox.deliveredAt), inArray(outbox.topic, cancelledTopics()), sql`id = any(${ownedIds})`));
  }
  if (shared.length) {
    // The stored body of a shared event is dropped only when it holds one of this person's addresses as a value.
    const sharedIds = uuidArray(shared.map((r) => r.id));
    await tx.execute(sql`update base.cm__webhook_deliveries set body = null where org_id = ${orgId} and body is not null and outbox_id = any(${sharedIds})
      and exists (select 1 from unnest(${textArray(addresses)}) a where position('"' || a || '"' in lower(body)) > 0)`);
    // In a shared row's errors, only one that quotes their address is theirs.
    const quoted = sql`last_error is not null and exists (select 1 from unnest(${textArray(addresses)}) a where position(a in lower(last_error)) > 0)`;
    await tx.execute(sql`update base.cm__outbox set last_error = '[redacted]' where org_id = ${orgId} and id = any(${sharedIds}) and ${quoted}`);
    await tx.execute(sql`update base.cm__webhook_deliveries set last_error = '[redacted]' where org_id = ${orgId} and outbox_id = any(${sharedIds}) and ${quoted}`);
  }

  // The collector's and the dispatcher's records: the events of their orders go; every other event of their browsers loses the ids that said whose
  // browser it was (it stays as an anonymous count). A delivery row stays, so nothing is sent twice, but no longer names the order.
  // cm__events is append-only (db/0013); this transaction, and nothing else, may delete and unlink rows (db/0024).
  await tx.execute(sql`select set_config('cm.privacy_erasure', 'on', true)`);
  await tx.delete(events).where(and(eq(events.orgId, orgId), tracking.linkedEvents));
  if (tracking.clients.length) await tx.update(events).set({ clientId: null, sessionId: null, context: {} }).where(and(eq(events.orgId, orgId), anyOf(events.clientId, tracking.clients)));
  await tx.execute(sql`select set_config('cm.privacy_erasure', '', true)`);
  await tx.update(serverEventDeliveries).set({ eventId: sql`'redacted:' || ${serverEventDeliveries.outboxId}::text`, lastError: null })
    .where(and(eq(serverEventDeliveries.orgId, orgId), tracking.linkedDeliveries));

  // A back-in-stock subscription is an address and a product: it goes under every address they hold (db/0892), a sweep included.
  await eraseWaitlistEmails(tx, orgId, [normEmail(customer.email), ...addresses, ...(await mergedEmailsOf(tx, orgId, customerId))]);

  const fraudErasure = await recordFraudErasure(tx, orgId, customerId, orderIds, now);
  const operatorActions = fraudErasure.length ? { operatorActions: fraudErasure.map((f) => ({ kind: "fraud_provider_erasure" as const, ...f })) } : {};
  if (again) return { requestId: first?.id ?? null, redacted: true, alreadyRedacted: true, ordersRedacted: [] as number[], ...operatorActions };
  // Suppression is for the addresses they hold now, and the merged-away ones nobody else holds: an address they gave up earlier is not blocked (a later holder may use it). A staff address
  // they hold is suppressed too: it is theirs as a customer (the shop's own rows and notices keep it).
  const suppressed = [...new Set([normEmail(customer.email), ...heldRows.filter((h) => h.to === null).map((h) => h.email), ...(await mergedEmailsOf(tx, orgId, customerId)).map(normEmail)])]
    .filter((e) => !e.endsWith(`@${REDACTED_DOMAIN}`));
  if (suppressed.length) await tx.insert(redactedEmails).values(suppressed.map((e) => ({ orgId, emailSha256: emailHash(e), redactedAt: now }))).onConflictDoNothing();
  // Their addresses are personal data: the record of who held them goes with them.
  await tx.execute(sql`delete from base.cm__customer_emails where org_id = ${orgId} and customer_id = any(${subjects})`);
  // The merge records no longer need the merged-away emails: they are erased with this customer.
  await tx.update(customerMerges).set({ removedEmail: null }).where(and(eq(customerMerges.orgId, orgId), eq(customerMerges.keptCustomerId, customerId)));
  for (const m of modulePrivacy) await m.redact(moduleContext(tx, orgId, customerId));
  const requestId = randomUUIDv7();
  await tx.insert(privacyRequests).values({ orgId, id: requestId, customerId, kind: "redact", requestedBy: actor.by, reason: actor.reason, requestedAt: now, completedAt: now });
  await queueCustomerEvent(tx, orgId, "customers/redact", {
    customer: { id: Number(customer.legacyId), admin_graphql_api_id: gid("Customer", customer.legacyId) },
    orders_to_redact: theirOrders.map((o) => Number(o.legacyId)), redact_request: { id: requestId },
  });
  return { requestId, redacted: true, alreadyRedacted: false, ordersRedacted: theirOrders.map((o) => Number(o.legacyId)), ...operatorActions };
}
