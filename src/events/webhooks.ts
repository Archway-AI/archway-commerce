// Webhook subscriptions: an app asks to be told about a topic of the event catalogue and Archway posts each matching outbox row to its address.
// The shapes are Shopify's: a `webhookSubscription` with a topic (as the GraphQL enum), a format, `includeFields` and `metafieldNamespaces` and an
// endpoint `callbackUrl`; each delivery carries the X-Shopify-* headers and an X-Shopify-Hmac-Sha256 of the exact body bytes.
//
// How a row travels: a write queues its outbox row (the other half of the transaction). `fanOut` copies each outbox row created after a
// subscription into cm__webhook_deliveries, one per matching subscription, so a new subscription never replays history. `deliverWebhooks`
// claims due deliveries with FOR UPDATE SKIP LOCKED (two runners never send one row twice at once), posts them outside any transaction,
// DELIVERY_CONCURRENCY at a time (the cron route's `drainWebhooks` claims again and again until the queue is empty or its deadline), and on a
// failure puts the next try out on Shopify's schedule: 8 retries over 4 hours after the first try (RETRY_DELAYS_MS), so MAX_ATTEMPTS is 9. A try
// that gets no 2xx answer within 5 seconds fails. After the last try the row stays, with its last error, and is no longer tried; and when the
// subscription has had no success since before the window opened (`failing_since`, db/0025), it is deleted, as Shopify deletes a subscription whose
// deliveries keep failing. A 410 Gone answer ends the subscription at once (Shopify does the same). The storefront revalidation outbox
// (src/webhooks/outbox.ts) keeps its own schedule.
//
// The signing secret is not stored. A subscription an app made is signed with the app's client secret. Any other subscription is signed with the shop's
// secret, derived from the server's ARCHWAY_WEBHOOK_KEY and the shop's id (`signingSecret`), the same for all of the shop's subscriptions; only an owner
// may read it (GET /webhooks/signing-secret), and a subscribe answer does not carry it. Without the key no subscription can be made. An address must be https (http only when
// ARCHWAY_WEBHOOKS_ALLOW_HTTP=1, for a local receiver) and may not name a private or loopback host; deliveries never follow a redirect, and each one resolves the name itself and connects only to a public address (src/events/egress.ts).
import { createHash, createHmac, randomUUIDv7 } from "node:crypto";
import { isIP } from "node:net";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { waitUntil } from "@vercel/functions";
import { allocateLegacyIds } from "../admin/catalog.ts";
import { WriteError } from "../admin/input.ts";
import type { UserErrorEntry } from "../admin/input.ts";
import { editorialResource, publicEditorialFields, type EditorialResource } from "../catalog/editorial-notice.ts";
import { orderStatusLink } from "../customer/crypto.ts";
import { withTx } from "../db/client.ts";
import { boundTo } from "../db/org-scope.ts";
import type { Db, Tx } from "../db/client.ts";
import { dbNow } from "../db/clock.ts";
import { orders, outbox, shops, webhookDeliveries, webhookSubscriptions } from "../db/schema.ts";
import type { ResponseCategory } from "../db/schema.ts";
import { shopDomainOf } from "../shop/domain.ts";
import { appClientSecretOf } from "../apps/secrets.ts";
import { inboundGid, gid } from "../format.ts";
import { redactWebhookPayload } from "../governance/pii.ts";
import { logger } from "../ops/log.ts";
import { outboxConfigFromEnv, printableHeader, signBody } from "../webhooks/outbox.ts";
import { drainCoalesced } from "../webhooks/coalesce.ts";
import { pickDue } from "../webhooks/claim.ts";
import { topicEnum } from "./catalogue.ts";
import { parseFilter, passes } from "./shopify/filter.ts";
import { pickFields } from "./shopify/fields.ts";
import { isOrderResourceTopic } from "./shopify/orders.ts";
import { SAMPLES } from "./shopify/samples.ts";
import "./shopify/register.ts";
import { hasRenderer, renderPayload, ResourceGone } from "./shopify/render.ts";
import type { RenderContext } from "./shopify/render.ts";
import { isComplianceTopic, resolveTopic, shopifyTopicName } from "./shopify/topics.ts";
import { isLiveDeployment } from "../ops/deployment.ts";
import { deploymentWebhookKey, settingsFromEnv } from "../shop/settings.ts";
import { EgressRefused, pinnedFetch } from "./egress.ts";
import type { Resolver } from "./egress.ts";

export { pickFields };
export const WEBHOOK_API_VERSION = "2026-10";
/**
 * Shopify's schedule (shopify.dev, "Troubleshoot webhooks"): a failed delivery is retried 8 times over the next 4 hours. The wait before retry n is
 * RETRY_DELAYS_MS[n - 1], counted from the failure of the try before it: 1, 5, 15, 35, 65, 110, 170 and 240 minutes after the first failure.
 */
export const RETRY_DELAYS_MS = [1, 4, 10, 20, 30, 45, 60, 70].map((minutes) => minutes * 60_000);
/** The first try and the 8 retries. */
export const MAX_ATTEMPTS = 1 + RETRY_DELAYS_MS.length;
/** The whole schedule: a subscription that has failed for this long and still fails is deleted. */
export const RETRY_WINDOW_MS = RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);
/** How long to wait after the `attempts`th try failed before the next one. */
export const retryDelayMs = (attempts: number) => RETRY_DELAYS_MS[Math.min(Math.max(attempts, 1), RETRY_DELAYS_MS.length) - 1];
const MAX_AGE_MS = 7 * 24 * 3_600_000;
const LEASE_MS = 60_000;
const LEASE_SAFETY_MARGIN_MS = 10_000;
/** Most deliveries one claim takes. */
export const BATCH = 100;
export const DELIVERY_CONCURRENCY = 50;
export const PER_SUBSCRIPTION_CONCURRENCY = 25;
const FAN_OUT_INTERVAL_MS = 500;
const PERIODIC_FANOUT_LOOKBACK_MS = 60_000;
/** Most deliveries one claim takes when a write asks for an inline send (deliverWebhooksInBackground): the request path keeps its old, small claims. */
const INLINE_BATCH = 25;
/** How long the cron drain runs when the caller names no deadline, and how many claims it makes at most. */
export const DRAIN_BUDGET_MS = 45_000;
export const MAX_DRAIN_BATCHES = 100;
/**
 * What makes a delivery claimable, as literal SQL: the predicate of cm__webhook_deliveries_tryable_ix (db/0482). A bound parameter here
 * (attempts < $1) would keep a generic plan from proving it.
 */
const CLAIM_PREDICATE = sql.raw(`delivered_at is null and suppressed_at is null and attempts < ${MAX_ATTEMPTS}`);
/** Shopify gives a receiver 5 seconds in all to answer. */
export const REQUEST_TIMEOUT_MS = 5_000;
const MAX_SUBSCRIPTIONS = 100;

export type EventsConfig = {
  onlyOrgId?: string;
  /** Applies only to the shop named by onlyOrgId. Set for shops that opt in to sending order status links. */
  orderStatusLinks?: { secret: string; publicUrl: string };
  /** The server key the signing secrets derive from. Without it no subscription can be made and nothing is sent. */
  key?: string;
  /**
   * The key platform apps' one shared client secret derives from (GR-19): the environment's ARCHWAY_WEBHOOK_KEY, never a shop's own stored
   * signing key, so every shop signs a platform app's deliveries and redirects with the same secret and no merchant's key can produce it.
   */
  platformKey?: string;
  /** Lets an address be http and name a private host. For a local receiver and the tests. */
  allowInsecure: boolean;
  /** Not read any more: each delivery names its own shop (shopDomainOf). Kept so existing configs still type. */
  shopDomain?: string;
  /** False: a write does not send what it queued; only the cron route and explicit calls do. The tests set it so no send happens behind their back. */
  inline?: boolean;
  /** The transport. Absent: `pinnedFetch`, which connects only to public addresses (finding M10). Tests inject their own. */
  fetch?: typeof fetch;
  /** The name lookup `pinnedFetch` uses; the system resolver when absent. Tests inject it. */
  resolve?: Resolver;
};
export const eventsConfigFromEnv = (env: NodeJS.ProcessEnv, settings = settingsFromEnv(env)): EventsConfig => ({
  key: settings.webhooks.signingKey || undefined,
  platformKey: deploymentWebhookKey(env),
  allowInsecure: env.ARCHWAY_WEBHOOKS_ALLOW_HTTP === "1" && !isLiveDeployment(env, settings),
  shopDomain: outboxConfigFromEnv(env, settings).shopDomain,
});

/**
 * The secret that signs the deliveries of every subscription an app did not make (a person's or an agent's): one per shop, as Shopify shows one
 * in Settings > Notifications > Webhooks. An app's own subscriptions are signed with its client secret.
 */
export const signingSecret = (key: string, orgId: string) => `whsec_${createHmac("sha256", key).update(`webhook-shop:${orgId}`).digest("base64url")}`;

// ---- input ------------------------------------------------------------------------------------

const userError = (field: string[], message: string, code = "INVALID"): UserErrorEntry => ({ field, message, code });
export class SubscriptionInvalid extends WriteError {
  constructor(status: 400 | 403 | 404 | 409, errors: UserErrorEntry[]) { super(status, errors.map((x) => x.message).join("; "), errors); }
}

const PRIVATE_V4 = [/^0\./, /^10\./, /^127\./, /^169\.254\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./];
const privateHost = (host: string) => {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || !h.includes(".") && isIP(h) === 0) return true;
  if (isIP(h) === 4) return PRIVATE_V4.some((re) => re.test(h));
  if (isIP(h) === 6) return h === "::1" || h === "::" || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith("::ffff:");
  return false;
};

/**
 * The address as stored, or the reason it is refused. Shopify also delivers to Google Cloud Pub/Sub (`pubsub://project:topic`) and Amazon EventBridge
 * (`arn:aws:events:...`); Archway sends to https addresses only, and says so.
 */
export function checkCallbackUrl(value: unknown, allowInsecure: boolean): { url: string } | { problem: string } {
  if (typeof value !== "string" || !value.trim()) return { problem: "callbackUrl is required" };
  if (value.length > 2048) return { problem: "callbackUrl is too long" };
  if (/^pubsub:\/\//i.test(value) || /^arn:aws:events:/i.test(value)) return { problem: "Google Cloud Pub/Sub and Amazon EventBridge destinations are not supported; use an https address" };
  let url: URL;
  try { url = new URL(value); } catch { return { problem: "callbackUrl is not a URL" }; }
  if (url.protocol !== "https:" && !(allowInsecure && url.protocol === "http:")) return { problem: "callbackUrl must be an https address" };
  if (url.username || url.password) return { problem: "callbackUrl may not carry a user name or password" };
  if (!allowInsecure && privateHost(url.hostname)) return { problem: "callbackUrl may not name a private or local host" };
  url.hash = "";
  return { url: url.toString() };
}

export type SubscriptionInput = { topic: string; callbackUrl: string; includeFields: string[]; metafieldNamespaces: string[]; filter: string | null; name: string | null };

const stringList = (value: unknown, field: string, errors: UserErrorEntry[]): string[] => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 50 || value.some((v) => typeof v !== "string" || !/^[A-Za-z0-9_.-]{1,100}$/.test(v))) {
    errors.push(userError(["webhookSubscription", field], `${field} must be a list of at most 50 names`));
    return [];
  }
  return [...new Set(value as string[])];
};

/** The filter as stored, after the checks Shopify makes when a subscription is made or changed. */
export function checkFilter(topic: string | undefined, filter: unknown, includeFields: string[], errors: UserErrorEntry[]): string | null {
  const metaobjectTopic = topic !== undefined && /^metaobjects\//.test(topic);
  if (filter === undefined || filter === null || (typeof filter === "string" && !filter.trim())) {
    if (metaobjectTopic) errors.push(userError(["webhookSubscription", "filter"], "Metaobject topics require a filter on the definition's type (type:<definition type>)"));
    return null;
  }
  if (typeof filter !== "string") { errors.push(userError(["webhookSubscription", "filter"], "filter must be a string")); return null; }
  const parsed = parseFilter(filter);
  if ("problem" in parsed) { errors.push(userError(["webhookSubscription", "filter"], parsed.problem)); return null; }
  if (includeFields.length) {
    const missing = parsed.filter.fields.filter((f) => !includeFields.some((inc) => f === inc || f.startsWith(`${inc}.`)));
    if (missing.length) errors.push(userError(["webhookSubscription", "filter"], `Every field in the filter must also be in includeFields (missing: ${missing.join(", ")})`));
  }
  if (metaobjectTopic && !parsed.filter.fields.includes("type")) errors.push(userError(["webhookSubscription", "filter"], "Metaobject topics require a filter on the definition's type (type:<definition type>)"));
  return filter.trim();
}

const checkName = (value: unknown, errors: UserErrorEntry[]): string | null => {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 100 || !/^[\x20-\x7e]+$/.test(value)) { errors.push(userError(["webhookSubscription", "name"], "name must be 1 to 100 printable ASCII characters")); return null; }
  return value.trim() || null;
};

/** Reads Shopify's webhookSubscriptionCreate arguments: `topic` and `webhookSubscription` (WebhookSubscriptionInput). */
export function subscriptionInput(body: Record<string, unknown>, config: Pick<EventsConfig, "allowInsecure">): SubscriptionInput {
  const errors: UserErrorEntry[] = [];
  const topic = resolveTopic(body.topic);
  if (!topic) errors.push(userError(["topic"], "topic is not in the event catalogue (GET /events/catalogue lists the topics)"));
  const sub = body.webhookSubscription;
  if (!sub || typeof sub !== "object" || Array.isArray(sub)) {
    errors.push(userError(["webhookSubscription"], "webhookSubscription is required"));
    throw new SubscriptionInvalid(400, errors);
  }
  const input = sub as Record<string, unknown>;
  const destinationField = input.uri !== undefined || input.callbackUrl === undefined ? "uri" : "callbackUrl";
  const checked = checkCallbackUrl(input[destinationField], config.allowInsecure);
  if ("problem" in checked) errors.push(userError(["webhookSubscription", destinationField], checked.problem.replace("callbackUrl", destinationField)));
  if (input.format !== undefined && input.format !== "JSON") errors.push(userError(["webhookSubscription", "format"], "format must be JSON"));
  const includeFields = stringList(input.includeFields, "includeFields", errors);
  const metafieldNamespaces = stringList(input.metafieldNamespaces, "metafieldNamespaces", errors);
  const filter = checkFilter(topic, input.filter, includeFields, errors);
  const name = checkName(input.name, errors);
  if (errors.length) throw new SubscriptionInvalid(400, errors);
  return { topic: topic!, callbackUrl: (checked as { url: string }).url, includeFields, metafieldNamespaces, filter, name };
}

// ---- the subscription's shape and its writes ---------------------------------------------------

type Row = typeof webhookSubscriptions.$inferSelect;
/**
 * Shopify's webhookSubscription. `uuid` is Archway's own id for the row. `reveal`: whether the reader may see where the events go and what they are filtered on, which an address
 * with a token in it and a filter on a customer's email both say something about the people the events carry. It is the reader's right to read personal data (`mayReadPersonalData`);
 * the one who has just supplied the address (a subscribe) and an app reading its own subscription see it too. Without it the two fields are null, whoever else reads the row.
 * `showFlag`: whether the reader may see `personalData`, which is the reader's right to read personal data and nothing more (a subscribe shows it to a key that holds the right).
 */
export const subscriptionView = (r: Row, reveal: boolean, showFlag = reveal) => ({
  id: gid("WebhookSubscription", r.legacyId), uuid: r.id, topic: topicEnum(r.topic), format: r.format, includeFields: r.includeFields, metafieldNamespaces: r.metafieldNamespaces,
  filter: reveal ? r.filter : null, name: r.name,
  endpoint: { __typename: "WebhookHttpEndpoint", callbackUrl: reveal ? r.callbackUrl : null }, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
  // Archway's own field, for a reader who may read personal data: whether each event is sent with customers' personal data in (true) or emptied (false). A person turns it on (see `subscriptionPatch`).
  ...(showFlag ? { personalData: r.personalData } : {}),
});

const queue = (tx: Tx, orgId: string, topic: string, r: Row) =>
  tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic, payload: { id: gid("WebhookSubscription", r.legacyId), topic: r.topic, callbackUrl: r.callbackUrl } });

/**
 * `personalData`: whether the caller may read customers' personal data (an agent without the customer_pii scope may not); false empties the personal fields of every delivery.
 * `installationId`: the app installation that makes the subscription (src/apps/executors.ts); its deliveries are signed with that app's client secret.
 */
export async function createSubscription(tx: Tx, orgId: string, config: EventsConfig, input: SubscriptionInput, personalData: boolean, installationId?: string) {
  if (config.onlyOrgId && config.onlyOrgId !== orgId) throw new WriteError(409, "Subscriber webhooks are configured for a different shop");
  // A platform app's subscription (GR-19) is signed with the deployment's key; every other with the shop's. Refuse one this server could never sign.
  if (!(installationId && await isPlatformInstallation(tx, orgId, installationId) ? config.platformKey : config.key)) throw notConfigured();
  const [shop] = await tx.select({ id: shops.orgId }).from(shops).where(eq(shops.orgId, orgId)).for("update");
  if (!shop) throw new WriteError(404, "Shop not found");
  // Uniqueness and the limit are per owner, as Shopify's are per app: an app is never told that another app, or the shop, already has an address.
  const have = await tx.select({ id: webhookSubscriptions.id, topic: webhookSubscriptions.topic, url: webhookSubscriptions.callbackUrl }).from(webhookSubscriptions)
    .where(and(eq(webhookSubscriptions.orgId, orgId), installationId ? eq(webhookSubscriptions.installationId, installationId) : isNull(webhookSubscriptions.installationId)));
  if (have.some((s) => s.topic === input.topic && s.url === input.callbackUrl)) {
    throw new SubscriptionInvalid(409, [userError(["webhookSubscription", "callbackUrl"], "Address for this topic has already been taken", "TAKEN")]);
  }
  if (have.length >= MAX_SUBSCRIPTIONS) throw new SubscriptionInvalid(409, [userError([], `A shop or an app may have at most ${MAX_SUBSCRIPTIONS} webhook subscriptions`, "LIMIT")]);
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const [row] = await tx.insert(webhookSubscriptions).values({
    orgId, id: randomUUIDv7(), legacyId, topic: input.topic, callbackUrl: input.callbackUrl, includeFields: input.includeFields, metafieldNamespaces: input.metafieldNamespaces,
    filter: input.filter, name: input.name, personalData,
    ...(installationId ? { installationId } : {}),
  }).returning();
  await queue(tx, orgId, "webhook_subscriptions/create", row);
  // The caller has just said where the events go, so the answer repeats it.
  return { webhookSubscription: subscriptionView(row, true, personalData), signingSecret: config.key ? signingSecret(config.key, orgId) : null, userErrors: [] };
}

async function isPlatformInstallation(tx: Tx, orgId: string, installationId: string): Promise<boolean> {
  const { rows } = await tx.execute<{ platform: boolean }>(sql`
    select a.platform_app_id is not null as platform from base.cm__app_installations i join base.cm__apps a on a.org_id = i.org_id and a.id = i.app_id
    where i.org_id = ${orgId} and i.id = ${installationId}`);
  return rows[0]?.platform === true;
}

/** Shopify's webhookSubscriptionUpdate: the address, `includeFields`, `metafieldNamespaces`, `filter` and `name` change; the topic does not. */
export type SubscriptionPatch = Partial<Pick<SubscriptionInput, "callbackUrl" | "includeFields" | "metafieldNamespaces" | "filter" | "name">> & { personalData?: boolean };

/**
 * Reads the `webhookSubscription` of an update: only the fields present are changed. `personalData` is Archway's own field: `true` sends the subscription's events with customers' personal data
 * in, so only a person may set it (`mayTurnOnPersonalData`, which the caller works out from who asked); `false` only takes data away, so anyone who may update may set it.
 */
export function subscriptionPatch(topic: string, input: Record<string, unknown>, config: Pick<EventsConfig, "allowInsecure">, current: Pick<Row, "includeFields" | "filter">, mayTurnOnPersonalData = false): SubscriptionPatch {
  const errors: UserErrorEntry[] = [];
  const patch: SubscriptionPatch = {};
  if (input.personalData !== undefined) {
    if (typeof input.personalData !== "boolean") errors.push(userError(["webhookSubscription", "personalData"], "personalData must be true or false"));
    else if (input.personalData && !mayTurnOnPersonalData) throw new SubscriptionInvalid(403, [userError(["webhookSubscription", "personalData"], "Only a person may turn on personal data for a subscription", "ACCESS_DENIED")]);
    else patch.personalData = input.personalData;
  }
  if (input.callbackUrl !== undefined) {
    const checked = checkCallbackUrl(input.callbackUrl, config.allowInsecure);
    if ("problem" in checked) errors.push(userError(["webhookSubscription", "callbackUrl"], checked.problem)); else patch.callbackUrl = checked.url;
  }
  if (input.format !== undefined && input.format !== "JSON") errors.push(userError(["webhookSubscription", "format"], "format must be JSON"));
  if (input.includeFields !== undefined) patch.includeFields = stringList(input.includeFields, "includeFields", errors);
  if (input.metafieldNamespaces !== undefined) patch.metafieldNamespaces = stringList(input.metafieldNamespaces, "metafieldNamespaces", errors);
  // The filter is checked against the includeFields it will live with, whichever of the two the caller changed.
  if (input.filter !== undefined) patch.filter = checkFilter(topic, input.filter, patch.includeFields ?? current.includeFields, errors);
  else if (patch.includeFields && current.filter) checkFilter(topic, current.filter, patch.includeFields, errors);
  if (input.name !== undefined) patch.name = checkName(input.name, errors);
  if (errors.length) throw new SubscriptionInvalid(400, errors);
  return patch;
}

/**
 * Where a subscription's events go and what they are filtered on decide who learns what they carry: an address names the receiver, and a filter on an email, tried against the
 * deliveries log, spells out which events carry it. So a requester who may not read personal data may not set either on a subscription that is sent personal data. The test is that the
 * field is in the request, never that it differs from what is stored: a refusal that depends on the stored value would itself say what it is. An `includeFields` change is refused only
 * while a filter exists, because its check would name the fields that filter uses; that holds whether or not the subscription is sent personal data, since the filter is hidden from such a
 * reader either way (when it is not, a new filter in the same request lifts the refusal: the sender wrote that filter and may be told what it lacks). An app's own subscription (`installationId` set) is
 * visible to that app alone, so nothing is hidden from it and the refusal does not apply. Every route that changes a subscription calls this, and so does `updateSubscription` (a request
 * held before the route refused it, and approved later, is stopped here). `change` is the patch, or the fields a caller sent.
 */
export function refuseDestinationChange(row: Pick<Row, "personalData" | "filter" | "installationId">, change: { callbackUrl?: unknown; filter?: unknown; includeFields?: unknown }, readsPersonalData: boolean): void {
  if (readsPersonalData) return;
  if (!row.personalData) {
    // The subscription is not sent personal data, so its address and filter may change; but a reader who may not see the filter is not told what it holds either, and the includeFields check
    // would name its fields. The refusal does not depend on what includeFields holds, so it cannot be probed field by field. Sent together with a new filter, includeFields is checked against that filter, which the sender wrote.
    if (change.includeFields !== undefined && change.filter === undefined && row.filter !== null && row.installationId === null) {
      throw new SubscriptionInvalid(403, [userError(["webhookSubscription"], "This subscription has a filter that needs the customer_pii scope to read, so its includeFields can change only in the same request as a new filter", "ACCESS_DENIED")]);
    }
    return;
  }
  const touched = [change.callbackUrl !== undefined && "address", change.filter !== undefined && "filter", change.includeFields !== undefined && row.filter !== null && "includeFields"].filter(Boolean);
  if (!touched.length) return;
  throw new SubscriptionInvalid(403, [userError(["webhookSubscription"], "This subscription is sent customers' personal data, so changing its address or its filter needs the customer_pii scope", "ACCESS_DENIED")]);
}

/** `readsPersonalData`: whether the requester may read customers' personal data (see `refuseDestinationChange`); each caller states it, so none can forget. */
export async function updateSubscription(tx: Tx, orgId: string, id: string, patch: SubscriptionPatch, readsPersonalData: boolean) {
  const [current] = await tx.select().from(webhookSubscriptions).where(and(eq(webhookSubscriptions.orgId, orgId), eq(webhookSubscriptions.id, id))).for("update");
  if (!current) throw new SubscriptionInvalid(404, [userError(["id"], "Webhook subscription does not exist", "NOT_FOUND")]);
  refuseDestinationChange(current, patch, readsPersonalData);
  if (patch.callbackUrl !== undefined && patch.callbackUrl !== current.callbackUrl) {
    const [taken] = await tx.select({ id: webhookSubscriptions.id }).from(webhookSubscriptions).where(and(eq(webhookSubscriptions.orgId, orgId), eq(webhookSubscriptions.topic, current.topic), eq(webhookSubscriptions.callbackUrl, patch.callbackUrl), current.installationId ? eq(webhookSubscriptions.installationId, current.installationId) : isNull(webhookSubscriptions.installationId)));
    if (taken) throw new SubscriptionInvalid(409, [userError(["webhookSubscription", "callbackUrl"], "Address for this topic has already been taken", "TAKEN")]);
  }
  const set = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
  const [row] = await tx.update(webhookSubscriptions).set({ ...set, updatedAt: new Date() }).where(and(eq(webhookSubscriptions.orgId, orgId), eq(webhookSubscriptions.id, id))).returning();
  // Personal data going off drops the bodies stored while it was on, in this transaction, whoever turned it off: a later retry, or a delivery still on its schedule, would send those bytes (to an address that may since have moved).
  if (patch.personalData === false && current.personalData) await dropStoredBodies(tx, orgId, id);
  // The address changed: a delivery that was failing for the old one says nothing about the new one.
  if (patch.callbackUrl !== undefined && patch.callbackUrl !== current.callbackUrl) await tx.update(webhookSubscriptions).set({ failingSince: null }).where(and(eq(webhookSubscriptions.orgId, orgId), eq(webhookSubscriptions.id, id)));
  return { webhookSubscription: subscriptionView(row, readsPersonalData), userErrors: [] };
}

/**
 * A subscription that was sent personal data is not any more (its app lost read_customers): the flag goes false, and every stored body of its deliveries is dropped, because a retry
 * (the schedule's, or a manual one) sends the stored bytes again and those were rendered with the personal fields in. The next send renders again, with them empty.
 */
export async function setNoPersonalData(tx: Tx, orgId: string, subscriptionId: string): Promise<void> {
  await tx.update(webhookSubscriptions).set({ personalData: false }).where(and(eq(webhookSubscriptions.orgId, orgId), eq(webhookSubscriptions.id, subscriptionId)));
  await dropStoredBodies(tx, orgId, subscriptionId);
}

/** Empties every stored delivery body of a subscription; the next send renders again under the subscription's flag as it then is. */
async function dropStoredBodies(tx: Tx, orgId: string, subscriptionId: string): Promise<void> {
  await tx.execute(sql`update base.cm__webhook_deliveries set body = null where org_id = ${orgId} and subscription_id = ${subscriptionId} and body is not null`);
}

export async function deleteSubscription(tx: Tx, orgId: string, id: string) {
  const [row] = await tx.delete(webhookSubscriptions).where(and(eq(webhookSubscriptions.orgId, orgId), eq(webhookSubscriptions.id, id))).returning();
  if (!row) throw new SubscriptionInvalid(404, [userError(["id"], "Webhook subscription does not exist", "NOT_FOUND")]);
  await queue(tx, orgId, "webhook_subscriptions/delete", row);
  return { deletedWebhookSubscriptionId: gid("WebhookSubscription", row.legacyId), userErrors: [] };
}

/** The subscription a path names: Shopify's gid, its numeric id, or the row's uuid. */
export async function findSubscription(db: Db | Tx, orgId: string, ref: string): Promise<Row | undefined> {
  const numeric = /^gid:\/\/shopify\/WebhookSubscription\/(\d+)$/.exec(inboundGid(ref))?.[1] ?? (/^\d{1,18}$/.test(ref) ? ref : undefined);
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(ref) ? ref.toLowerCase() : undefined;
  if (!numeric && !uuid) return undefined;
  const [row] = await db.select().from(webhookSubscriptions).where(and(eq(webhookSubscriptions.orgId, orgId), numeric ? eq(webhookSubscriptions.legacyId, BigInt(numeric)) : eq(webhookSubscriptions.id, uuid!)));
  return row;
}

/**
 * Whether a caller may see and change a subscription. An app (`installationId` given) sees only its own, and never the compliance subscriptions Archway
 * makes from its configuration. The shop's staff and agents see only the shop's own subscriptions: one an app made is signed with the app's client secret,
 * and re-pointing it would send the app's events to a stranger.
 */
export const visibleTo = (row: Row, installationId?: string | null) =>
  !isComplianceTopic(row.topic) && (installationId ? row.installationId === installationId : row.installationId === null);

/** `findSubscription`, but only a subscription this caller may see (`visibleTo`). */
export async function findVisibleSubscription(db: Db | Tx, orgId: string, ref: string, installationId?: string | null): Promise<Row | undefined> {
  const row = await findSubscription(db, orgId, ref);
  return row && visibleTo(row, installationId) ? row : undefined;
}

export const listSubscriptions = async (db: Db, orgId: string, reveal: boolean) =>
  (await db.select().from(webhookSubscriptions).where(and(eq(webhookSubscriptions.orgId, orgId), isNull(webhookSubscriptions.installationId))).orderBy(webhookSubscriptions.legacyId)).map((r) => subscriptionView(r, reveal));

// ---- delivery ---------------------------------------------------------------------------------

/** Copies each recent outbox row into a delivery for every subscription of its topic made before it. Idempotent. */
export async function fanOut(db: Db, now = new Date(), orgId?: string, lookbackMs = MAX_AGE_MS): Promise<number> {
  const since = new Date(now.getTime() - lookbackMs);
  const res = await db.execute(sql`
    insert into base.cm__webhook_deliveries (org_id, subscription_id, outbox_id, next_attempt_at, created_at)
    select candidate.org_id, candidate.subscription_id, candidate.outbox_id, candidate.due_at, clock_timestamp()
    from (
      select o.org_id, s.id as subscription_id, o.id as outbox_id,
        -- shop/redact is owed 48 hours after the uninstall (shopify.dev, "Privacy law compliance").
        case when o.topic = 'shop/redact' then o.created_at + interval '48 hours' else now() end as due_at
      from base.cm__outbox o join base.cm__webhook_subscriptions s on s.org_id = o.org_id and s.topic = o.topic
      where ${orgId ? sql`o.org_id = ${orgId} and` : sql``} o.created_at >= s.created_at and o.created_at > ${since}
        and (o.audience_installation_id is null or o.audience_installation_id = s.installation_id)
      -- Keep both keys together before checking delivery history. With stale statistics a flattened
      -- anti-join can scan the subscriber's earlier deliveries for every event.
      offset 0
    ) candidate
    where not exists (
      select 1 from base.cm__webhook_deliveries d
      where d.org_id = candidate.org_id and d.subscription_id = candidate.subscription_id and d.outbox_id = candidate.outbox_id
    )
    order by candidate.outbox_id, candidate.subscription_id
    on conflict do nothing`);
  return res.rowCount ?? 0;
}

const uuidFrom = (text: string) => { const h = createHash("sha256").update(text).digest("hex"); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`; };
/** Shopify's X-Shopify-Triggered-At: UTC with microseconds. The outbox keeps milliseconds. */
export const triggeredAt = (at: Date) => `${at.toISOString().slice(0, 23)}000Z`;

/** The headers of one delivery (shopify.dev, "Webhook delivery"). Retries of a delivery send the same `webhookId`. */
export function deliveryHeaders(o: { topic: string; body: string; secret: string; shopDomain: string; webhookId: string; eventId: string; triggeredAt: Date; name?: string | null }): Record<string, string> {
  return {
    "content-type": "application/json", "user-agent": "Archway-Commerce-Webhooks/1",
    "x-shopify-topic": shopifyTopicName(o.topic), "x-shopify-hmac-sha256": signBody(o.body, o.secret), "x-shopify-shop-domain": printableHeader(o.shopDomain),
    "x-shopify-api-version": WEBHOOK_API_VERSION,
    // The webhook id names one delivery and is the same on each retry, so a receiver can drop a repeat; the event id names the event and is shared by every subscriber.
    "x-shopify-webhook-id": o.webhookId, "x-shopify-event-id": o.eventId, "x-shopify-triggered-at": triggeredAt(o.triggeredAt),
    ...(o.name ? { "x-shopify-name": printableHeader(o.name) } : {}),
  };
}

/** `deadline` (epoch ms): a claimed delivery not yet sent by then is given back unsent, and no try waits past it. */
export type DeliverOptions = { now?: Date; limit?: number; fetch?: typeof fetch; deadline?: number };
export type DrainOptions = DeliverOptions & { maxBatches?: number; reserveRequestWindow?: boolean };
export type DeliverResult = { fannedOut: number; claimed: number; delivered: number; failed: number; gone: number; removed: number; filtered: number };

type Claimed = {
  due_at: Date; org_id: string; subscription_id: string; outbox_id: string; attempts: number; topic: string; payload: Record<string, unknown>; created_at: Date; callback_url: string;
  include_fields: string[]; metafield_namespaces: string[]; filter: string | null; name: string | null; body: string | null;
  installation_id: string | null; retire_after_delivery: boolean; app_id: string | null; secret_version: number | null; personal_data: boolean;
  /** The platform app the subscribing app installs (GR-19): its one shared secret signs the delivery. */
  platform_app_id: string | null; platform_secret_version: number | null;
};

/** The body of a delivery: Shopify's resource JSON for the row, cut to `includeFields`; null when the subscription's filter says no. */
async function bodyFor(db: Db, row: Claimed, shopDomain: string, editorial: EditorialResource | undefined, memo: RenderContext["memo"]): Promise<string | null> {
  let payload = row.payload;
  let privateEditorial = false;
  if (editorial) {
    const { id } = row.payload;
    const fields = await publicEditorialFields(db, row.org_id, editorial, id);
    const scheduled = row.topic.endsWith("/update") && typeof row.payload.published_at === "string";
    privateEditorial = !fields;
    if (privateEditorial && scheduled) return null;
    payload = fields ? {
      id, handle: fields.handle, title: fields.title, admin_graphql_api_id: gid(editorial, String(id)),
      ...(fields.blogHandle === undefined ? {} : { blog_handle: fields.blogHandle }),
      ...(scheduled ? { published_at: fields.publishedAt?.toISOString() } : {}),
    } : { id };
  }
  const resource = await renderPayload({ db, orgId: row.org_id, topic: row.topic, shopDomain, metafieldNamespaces: row.metafield_namespaces, at: new Date(row.created_at), memo }, payload);
  // A subscription whose maker may not read customers' personal data is sent the body with those fields emptied. This comes before the filter, so a filter on an email cannot
  // tell such a subscriber which events carry it.
  const rendered = row.personal_data ? resource : redactWebhookPayload(row.topic, resource, hasRenderer(row.topic));
  if (row.filter) {
    const parsed = parseFilter(row.filter);
    if ("problem" in parsed) return null;
    // A negative filter on withheld metadata could otherwise start matching private items.
    if (privateEditorial && parsed.filter.fields.some((field) => field !== "id")) return null;
    if (!passes(parsed.filter, rendered)) return null;
  }
  return JSON.stringify(pickFields(rendered, row.include_fields));
}

async function orderStatusDeliveryBody(db: Db, config: EventsConfig, row: Claimed, body: string): Promise<string> {
  const signing = config.orderStatusLinks;
  if (!signing || config.onlyOrgId !== row.org_id || !row.personal_data || !isOrderResourceTopic(row.topic)) return body;
  if (row.include_fields.length && !row.include_fields.includes("order_status_url")) return body;
  const projected = JSON.parse(body);
  if (projected.order_status_url !== null) return body;
  const [order] = await db.select({ orgId: orders.orgId, legacyId: orders.legacyId, statusLinkEpoch: orders.statusLinkEpoch })
    .from(orders).where(and(eq(orders.orgId, row.org_id), eq(orders.legacyId, BigInt(String(row.payload.id)))));
  return order
    ? JSON.stringify({ ...projected, order_status_url: orderStatusLink(signing.publicUrl, signing.secret, order) })
    : body;
}

async function receiverError(res: Response): Promise<string | null> {
  await res.body?.cancel().catch(() => {});
  return res.ok ? null : `HTTP ${res.status}`;
}

/**
 * The bounded category of a finished try (db/0834 first_response_category): `status` is the receiver's HTTP status (0 when none came back) and
 * `error` what receiverError or transportError made of it. Only the status class and the transport error's name are used, never a body or an address.
 */
export function responseCategory(status: number, error: string | null): ResponseCategory {
  if (status === 0) return error === "AbortError" || error === "TimeoutError" ? "timeout" : "network_error";
  if (error === null && status >= 200 && status < 300) return "http_2xx";
  if (status === 410) return "http_410";
  if (status === 429) return "http_429";
  if (status >= 300 && status < 400) return "http_3xx";
  if (status >= 400 && status < 500) return "http_4xx";
  if (status >= 500 && status < 600) return "http_5xx";
  return "http_other";
}

function transportError(error: unknown): string {
  if (error instanceof EgressRefused) return "EgressRefused";
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) return error.name;
  return "Error";
}

/**
 * A claim is a snapshot of the subscription: its address and whether it is sent personal data. Both can change while the worker renders or waits, and a body made under the old flag
 * must neither be stored (a retry would send it to an address that has since moved) nor sent. So before a body is stored, or a stored one sent, the subscription is read again under a
 * share lock, which a change of the flag (it locks the row, drops the stored bodies and commits) cannot pass: either the change commits first and the worker sees it, or the worker's write
 * commits first and the change then drops it. When the flag or the address differs, the claim is given back, unsent and uncounted, and the next run claims it again with the subscription as it is.
 * `body` is written in the same transaction (a body to store); with none the stored one is about to be sent. False: the caller sends nothing. The lock is held for this read and write only, never across the HTTP call.
 */
async function claimStillHolds(db: Db, row: Claimed, key: SQL, body?: string): Promise<boolean> {
  return withTx(db, async (tx) => {
    const [s] = await tx.select({ personalData: webhookSubscriptions.personalData, callbackUrl: webhookSubscriptions.callbackUrl }).from(webhookSubscriptions)
      .where(and(eq(webhookSubscriptions.orgId, row.org_id), eq(webhookSubscriptions.id, row.subscription_id))).for("share");
    if (s && s.personalData === row.personal_data && s.callbackUrl === row.callback_url) {
      return body === undefined || Boolean((await tx.execute(sql`update base.cm__webhook_deliveries set body = ${body} where ${key}`)).rowCount);
    }
    await tx.execute(sql`update base.cm__webhook_deliveries set next_attempt_at = clock_timestamp() where ${key}`);
    return false;
  }, { orgId: row.org_id });
}

/** A stored body keeps the base payload stable on retry. Any signed order status link is added for each attempt. */
export const BODY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** Drops the stored body of deliveries last tried more than BODY_RETENTION_MS ago. A later manual retry then renders the resource again. */
async function pruneBodies(db: Db, now: Date): Promise<void> {
  await db.execute(sql`
    update base.cm__webhook_deliveries set body = null
    where (org_id, subscription_id, outbox_id) in (
      select org_id, subscription_id, outbox_id from base.cm__webhook_deliveries where body is not null and last_attempt_at < ${new Date(now.getTime() - BODY_RETENTION_MS)} limit 500)`);
}

const madeProgress = (result: DeliverResult) => result.delivered + result.filtered + result.gone > 0;
const emptyResult = (): DeliverResult => ({ fannedOut: 0, claimed: 0, delivered: 0, failed: 0, gone: 0, removed: 0, filtered: 0 });

class DeliverySlots {
  private active = 0;
  private counts = new Map<string, number>();
  private waiting: { key: string; start: () => void }[] = [];

  private pump() {
    while (this.active < DELIVERY_CONCURRENCY) {
      const index = this.waiting.findIndex(({ key }) => (this.counts.get(key) ?? 0) < PER_SUBSCRIPTION_CONCURRENCY);
      if (index < 0) return;
      const { key, start } = this.waiting.splice(index, 1)[0]!;
      this.active++;
      this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
      start();
    }
  }

  async acquire(subscriptionKey: string): Promise<() => void> {
    await new Promise<void>((start) => {
      this.waiting.push({ key: subscriptionKey, start });
      this.pump();
    });
    return () => {
      this.active--;
      const remaining = this.counts.get(subscriptionKey)! - 1;
      if (remaining) this.counts.set(subscriptionKey, remaining);
      else this.counts.delete(subscriptionKey);
      this.pump();
    };
  }
}

const deliverySlots = new WeakMap<Db, DeliverySlots>();

function deliverySlotsFor(db: Db) {
  let slots = deliverySlots.get(db);
  if (!slots) {
    slots = new DeliverySlots();
    deliverySlots.set(db, slots);
  }
  return slots;
}

async function settleAllOrThrow(work: Promise<void>[]) {
  const results = await Promise.allSettled(work);
  for (const result of results) if (result.status === "rejected") throw result.reason;
}

/** One fan-out and one claim. Bound to `config.onlyOrgId` when the deployment serves one shop (org-scope.ts boundTo). */
export function deliverWebhooks(db: Db, config: EventsConfig, opts: DeliverOptions = {}): Promise<DeliverResult> {
  return boundTo(config.onlyOrgId, async () => {
    if (!config.key && !config.platformKey) return emptyResult();
    const now = opts.now ?? new Date();
    const fannedOut = await fanOut(db, now, config.onlyOrgId);
    await pruneBodies(db, now);
    const batch = await claimBatch(db, config, opts, now);
    await batch.done;
    return { ...batch.result, fannedOut };
  });
}

/**
 * The cron route's drain: fan out periodically, prune once and claim until the queue empties, the next attempt cannot fit, `maxBatches` claims have
 * been made, or a claim got nothing through (a receiver that is down: its rows already wait for their next try, so claiming again would only spin).
 * When the fanned-out rows are drained it fans out once more, for what writes queued meanwhile. The counts are summed over every claim.
 */
export function drainWebhooks(db: Db, config: EventsConfig, opts: DrainOptions = {}): Promise<DeliverResult> {
  return boundTo(config.onlyOrgId, async () => {
    const total = emptyResult();
    if (!config.key && !config.platformKey) return total;
    const deadline = opts.deadline ?? Date.now() + DRAIN_BUDGET_MS;
    // The scheduled route reserves the full receiver timeout. Direct callers can request a shorter deadline.
    const minimumMs = opts.reserveRequestWindow ? REQUEST_TIMEOUT_MS : 1;
    const latestStart = deadline - minimumMs;
    const maxBatches = opts.maxBatches ?? MAX_DRAIN_BATCHES;
    const limit = opts.limit ?? BATCH;
    const now = () => opts.now ?? new Date();
    if (opts.reserveRequestWindow && Date.now() > latestStart) return total;
    total.fannedOut = await fanOut(db, now(), config.onlyOrgId);
    let lastFanOutAt = Date.now();
    // Other drains can share the slot pool without sharing a persistence failure.
    const run = { failed: false };
    const running = () => !run.failed && Date.now() <= latestStart;
    if (opts.reserveRequestWindow && Date.now() > latestStart) return total;
    await pruneBodies(db, now());

    async function scan(lookbackMs = MAX_AGE_MS): Promise<number> {
      const count = await fanOut(db, now(), config.onlyOrgId, lookbackMs);
      total.fannedOut += count;
      lastFanOutAt = Date.now();
      return count;
    }

    async function awaitWithPeriodicFanOut(work: Promise<void>) {
      let fannedOut = 0;
      while (running()) {
        const delay = Math.max(0, lastFanOutAt + FAN_OUT_INTERVAL_MS - Date.now());
        let timer: ReturnType<typeof setTimeout> | undefined;
        const tick = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), delay); });
        const elapsed = await Promise.race([work, tick]).finally(() => clearTimeout(timer));
        if (!elapsed || !running()) break;
        fannedOut += await scan(PERIODIC_FANOUT_LOOKBACK_MS);
      }
      await work;
      return fannedOut;
    }

    const claim = async (excludeSubscription?: Claimed) => {
      const batch = await claimBatch(db, config, { ...opts, limit, deadline }, now(), minimumMs, excludeSubscription, run);
      const done = batch.done.then(() => {
        for (const k of ["claimed", "delivered", "failed", "gone", "removed", "filtered"] as const) total[k] += batch.result[k];
      });
      return { ...batch, done };
    };

    function shouldProbeOtherSubscriptions(batches: number, full: boolean) {
      return batches === 0 && full && limit >= PER_SUBSCRIPTION_CONCURRENCY && maxBatches > 2 && running();
    }

    let inFlight: Promise<void> | undefined;
    try {
      for (let batches = 0; batches < maxBatches && running(); batches++) {
        if (Date.now() - lastFanOutAt >= FAN_OUT_INTERVAL_MS) {
          await scan(PERIODIC_FANOUT_LOOKBACK_MS);
          if (!running()) break;
        }
        const batch = await claim();
        const full = batch.result.claimed === limit;
        const prior = inFlight;
        inFlight = prior ? settleAllOrThrow([prior, batch.done]) : batch.done;
        if (batch.soleSubscription && shouldProbeOtherSubscriptions(batches, full)) {
          batches++;
          const probe = claim(batch.soleSubscription).then(other => other.done);
          inFlight = settleAllOrThrow([batch.done, probe]);
          await awaitWithPeriodicFanOut(inFlight);
          if (!madeProgress(total)) break;
          continue;
        }
        // Leave room for one settled claim. A retry can become due while an earlier receiver finishes.
        const ready = full && batches + 2 < maxBatches
          ? Promise.race([inFlight, prior ? prior.then(() => batch.progress) : batch.progress])
          : inFlight;
        const fannedWhileWaiting = await awaitWithPeriodicFanOut(ready);
        inFlight = full ? batch.done : undefined;
        if (run.failed || (batch.result.claimed === 0 && !prior)) break;
        if (batch.result.claimed > 0 && !madeProgress(batch.result)) break;
        if (!full) {
          if (Date.now() > latestStart) break;
          const finalCount = await scan();
          // An overlapping claim can miss an existing delivery. Fan-out counts inserts only.
          if (!prior && fannedWhileWaiting + finalCount === 0) break;
        }
      }
    } finally {
      await inFlight;
    }
    return total;
  });
}

/** Claims up to `limit` due deliveries and sends them, DELIVERY_CONCURRENCY at a time. No fan-out: the callers do that. */
async function claimBatch(db: Db, config: EventsConfig, opts: DeliverOptions, now: Date, minimumMs = 1, excludeSubscription?: Claimed, run = { failed: false }) {
  const { deadline } = opts;
  const fetcher = opts.fetch ?? config.fetch ?? pinnedFetch({ allowInsecure: config.allowInsecure, resolve: config.resolve });
  const result = emptyResult();
  const dueAt = dbNow(opts.now);
  // A claim leases the row until leaseUntil and counts the try only when it is written back: every write below names the lease, so a worker whose
  // lease ran out (and whose row another worker claimed) changes nothing.
  const leaseUntil = new Date(now.getTime() + LEASE_MS);
  const finishedAt = () => opts.now ?? new Date();
  const other = excludeSubscription ? sql` and (org_id, subscription_id) <> (${excludeSubscription.org_id}, ${excludeSubscription.subscription_id})` : sql``;
  const eligible = sql`${CLAIM_PREDICATE} and next_attempt_at <= ${dueAt}${signableOnly(config)}${other}`;
  const claimed = await db.execute<Claimed>(sql`
    with picked as materialized (${pickDue(webhookDeliveries, eligible, opts.limit ?? BATCH, config.onlyOrgId)}),
    due as (
      update base.cm__webhook_deliveries w set next_attempt_at = ${leaseUntil}
      from picked where w.org_id = picked.org_id and w.subscription_id = picked.subscription_id and w.outbox_id = picked.outbox_id
      returning w.org_id, w.subscription_id, w.outbox_id, w.attempts + 1 as attempts, w.body, picked.next_attempt_at as due_at)
    select d.due_at, d.org_id, d.subscription_id, d.outbox_id, d.attempts, d.body, o.topic, o.payload, o.created_at, s.callback_url, s.include_fields, s.metafield_namespaces, s.filter, s.name,
      s.installation_id, s.retire_after_delivery, s.personal_data, a.id as app_id, a.secret_version, p.id as platform_app_id, p.secret_version as platform_secret_version
    from due d join base.cm__outbox o on o.org_id = d.org_id and o.id = d.outbox_id join base.cm__webhook_subscriptions s on s.org_id = d.org_id and s.id = d.subscription_id
    left join base.cm__app_installations i on i.org_id = s.org_id and i.id = s.installation_id
    left join base.cm__apps a on a.org_id = i.org_id and a.id = i.app_id
    left join base.cm__platform_apps p on p.id = a.platform_app_id`);
  result.claimed = claimed.rows.length;
  const domains = new Map<string, Promise<string>>();
  const domainOf = (orgId: string) => { if (!domains.has(orgId)) domains.set(orgId, shopDomainOf(db, orgId)); return domains.get(orgId)!; };
  // A resource that several of these deliveries render (one order's subscribers and topics) is read once for this run (render.ts `once`).
  const memo: RenderContext["memo"] = new Map();

  const send = async (row: Claimed) => {
    const key = sql`org_id = ${row.org_id} and subscription_id = ${row.subscription_id} and outbox_id = ${row.outbox_id}
      and next_attempt_at = ${leaseUntil} and attempts = ${row.attempts - 1} and delivered_at is null`;
    const tried = sql`attempts = ${row.attempts}`;
    // db/0834: the first finished try's category is written once (later tries leave it); a lease given back untried never sets it.
    const firstCategory = (category: ResponseCategory) => sql`first_response_category = coalesce(first_response_category, ${category})`;
    const line = { orgId: row.org_id, subscriptionId: row.subscription_id, outboxId: row.outbox_id, topic: row.topic, attempt: row.attempts };
    // Gives an untried lease back. Nothing was sent, so a failed write is no failed try: no attempt is counted and the subscription is not marked
    // failing; the row comes back when its lease runs out.
    const giveBack = async (dueAt: SQL | Date) => {
      try { await db.execute(sql`update base.cm__webhook_deliveries set next_attempt_at = ${dueAt} where ${key}`); } catch (e) {
        logger.warn("webhook.lease_release_failed", { ...line, error: (e as Error).message });
      }
    };
    // Too little time to start this row: the lease is given back at the row's old due time, untried, so the next run takes it first.
    if (run.failed || (deadline !== undefined && deadline - Date.now() < minimumMs)) return giveBack(row.due_at);
    const shopDomain = await domainOf(row.org_id);
    // Editorial retries recheck visibility because the item or its parent may have been unpublished since the last attempt.
    const editorial = editorialResource(row.topic);
    let body = editorial ? null : row.body;
    let bodyToStore: string | undefined;
    if (body === null) {
      try { body = await bodyFor(db, row, shopDomain, editorial, memo); } catch (e) {
        if (e instanceof ResourceGone) {
          if (!(await db.execute(sql`update base.cm__webhook_deliveries set ${tried}, suppressed_at = ${now}, last_error = ${e.message.slice(0, 500)} where ${key}`)).rowCount) return;
          result.filtered++;
          logger.info("webhook.delivery", { ...line, outcome: "resource_gone" });
          return;
        }
        if (!(await db.execute(sql`update base.cm__webhook_deliveries set ${tried}, next_attempt_at = ${new Date(now.getTime() + retryDelayMs(row.attempts))}, last_error = ${`render: ${(e as Error).message}`.slice(0, 500)}, last_attempt_at = ${finishedAt()}, ${firstCategory("render_failed")} where ${key}`)).rowCount) return;
        result.failed++;
        logger.warn("webhook.delivery", { ...line, outcome: "render_failed", error: (e as Error).message });
        return;
      }
      if (body === null) {
        if (!(await db.execute(sql`update base.cm__webhook_deliveries set ${tried}, suppressed_at = ${now}, last_error = null where ${key}`)).rowCount) return;
        result.filtered++;
        logger.info("webhook.delivery", { ...line, outcome: "filtered" });
        return;
      }
      bodyToStore = body;
    }
    // An app's deliveries are signed with its client secret, as Shopify's are; anyone else's with the shop's signing secret.
    const secret = row.app_id ? appClientSecretOf(config, {
      orgId: row.org_id, id: row.app_id, secretVersion: row.secret_version!,
      platform: row.platform_app_id ? { id: row.platform_app_id, secretVersion: row.platform_secret_version! } : null,
    }) : config.key ? signingSecret(config.key, row.org_id) : undefined;
    let error: string | null = null;
    let status = 0;
    let prepareFailed = false;
    let deliveryBody = body;
    try {
      if (!secret) throw new Error(unsignedReason(row.platform_app_id !== null));
      deliveryBody = await orderStatusDeliveryBody(db, config, row, body);
      if (!(await claimStillHolds(db, row, key, bodyToStore))) return;
    } catch (e) {
      error = transportError(e);
      prepareFailed = true;
    }
    // `secret` is set whenever preparation succeeded (an unsignable row fails it above); the check narrows it for the send.
    if (error === null && secret) {
      // Preparation (domain, render, signed link, recheck) can run past the deadline: then nothing is sent, and the lease is given back untried and due at once.
      // The give-back stays outside the send's try: its own failure is never counted as a failed send.
      const remaining = deadline !== undefined ? deadline - Date.now() : REQUEST_TIMEOUT_MS;
      if (run.failed) return giveBack(row.due_at);
      if (deadline !== undefined && remaining < minimumMs) return giveBack(sql`least(next_attempt_at, clock_timestamp())`);
      // A try never waits past the caller's deadline, so a slow receiver cannot hold the cron run over its budget.
      const timeoutMs = deadline !== undefined ? Math.min(REQUEST_TIMEOUT_MS, remaining) : REQUEST_TIMEOUT_MS;
      const leaseRemainingMs = leaseUntil.getTime() - (opts.now?.getTime() ?? Date.now());
      if (leaseRemainingMs < timeoutMs + LEASE_SAFETY_MARGIN_MS) return giveBack(row.due_at);
      try {
        const res = await fetcher(row.callback_url, {
          method: "POST", redirect: "manual", signal: AbortSignal.timeout(timeoutMs),
          headers: deliveryHeaders({
            topic: row.topic, body: deliveryBody, secret, shopDomain, webhookId: uuidFrom(`${row.subscription_id}:${row.outbox_id}`), eventId: row.outbox_id,
            triggeredAt: new Date(row.created_at), name: row.name,
          }),
          body: deliveryBody,
        });
        status = res.status;
        error = await receiverError(res);
      } catch (e) {
        error = transportError(e);
      }
    }
    // Read once the HTTP call has returned (or failed), not at the batch's start: a batch runs many sends, each up to REQUEST_TIMEOUT_MS. With `opts.now`
    // (a fixed clock) it is that time. Retry scheduling and the failing window keep the batch's `now`.
    const completedAt = finishedAt();
    const category = prepareFailed ? "prepare_failed" : responseCategory(status, error);
    const seen = sql`response_code = ${status || null}, last_attempt_at = ${completedAt}, ${firstCategory(category)}`;
    if (error === null) {
      if (!(await db.execute(sql`update base.cm__webhook_deliveries set ${tried}, delivered_at = ${completedAt}, acked_at = ${completedAt}, last_error = null, ${seen} where ${key}`)).rowCount) return;
      await db.execute(sql`update base.cm__webhook_subscriptions set failing_since = null where org_id = ${row.org_id} and id = ${row.subscription_id} and failing_since is not null`);
      result.delivered++;
      logger.info("webhook.delivery", { ...line, outcome: "delivered" });
      // An uninstalled app's last subscription (app/uninstalled) ends once the app has been told.
      if (row.retire_after_delivery) await removeSubscription(db, row.org_id, row.subscription_id);
    } else if (status === 410) {
      // The receiver says the address is gone for good: the subscription ends, as Shopify's does.
      if (!(await db.execute(sql`update base.cm__webhook_deliveries set ${tried}, last_error = ${error}, ${seen} where ${key}`)).rowCount) return;
      await removeSubscription(db, row.org_id, row.subscription_id, "the address answered 410 Gone");
      result.gone++;
      logger.warn("webhook.delivery", { ...line, outcome: "gone" });
    } else {
      const last = row.attempts >= MAX_ATTEMPTS;
      const saved = await db.execute(sql`update base.cm__webhook_deliveries set ${tried}, last_error = ${error}, ${seen},
        next_attempt_at = ${last ? leaseUntil : new Date(now.getTime() + retryDelayMs(row.attempts))} where ${key}`);
      if (!saved.rowCount) return;
      const failingSince = (await db.execute<{ failing_since: Date }>(sql`
        update base.cm__webhook_subscriptions set failing_since = coalesce(failing_since, ${now}) where org_id = ${row.org_id} and id = ${row.subscription_id}
        returning failing_since`)).rows[0]?.failing_since;
      result.failed++;
      logger.warn("webhook.delivery", { ...line, outcome: "failed", error });
      // The last try failed and nothing has got through since the schedule began: the subscription ends.
      if (last && failingSince && new Date(failingSince).getTime() <= now.getTime() - RETRY_WINDOW_MS) {
        if (await removeSubscription(db, row.org_id, row.subscription_id, "its deliveries kept failing for more than four hours")) result.removed++;
        logger.warn("webhook.subscription_removed", { ...line, reason: "deliveries kept failing", failingSince: new Date(failingSince).toISOString() });
      }
    }
  };
  const slots = deliverySlotsFor(db);
  const progress = Promise.withResolvers<void>();
  const done = settleAllOrThrow(claimed.rows.map(async (row) => {
    const release = await slots.acquire(row.org_id + "/" + row.subscription_id);
    try {
      await send(row);
    } catch (error) {
      // Keep the lease on an uncertain send. Stop queued work before releasing this slot.
      run.failed = true;
      throw error;
    } finally {
      release();
    }
    if (madeProgress(result)) progress.resolve();
  }));
  const first = claimed.rows[0];
  const soleSubscription = first && claimed.rows.every((r) => r.org_id === first.org_id && r.subscription_id === first.subscription_id) ? first : undefined;
  return { result, progress: progress.promise, done, soleSubscription };
}

/**
 * Ends a subscription once, however many of its deliveries ask in the same run: the row is locked, and a subscription that is already gone is left alone.
 * With a `reason` (the receiver failed it or said it is gone) the shop's people are told, as Shopify tells an app's developer: one e-mail row per
 * address of the shop's staff notification list and its contact address, in the same transaction.
 */
async function removeSubscription(db: Db, orgId: string, id: string, reason?: string): Promise<boolean> {
  return withTx(db, async (tx) => {
    const [s] = await tx.select().from(webhookSubscriptions).where(and(eq(webhookSubscriptions.orgId, orgId), eq(webhookSubscriptions.id, id))).for("update");
    if (!s) return false;
    await deleteSubscription(tx, orgId, s.id);
    if (reason) {
      const [shop] = await tx.select({ staff: shops.staffNotificationAddresses, contact: shops.contactEmail }).from(shops).where(eq(shops.orgId, orgId));
      const to = [...new Set([...(shop?.staff ?? []), ...(shop?.contact ? [shop.contact] : [])].map((a) => a.trim().toLowerCase()).filter(Boolean))];
      for (const recipient of to) {
        await tx.insert(outbox).values({
          orgId, id: randomUUIDv7(), topic: "staff_notifications/webhook_removed", emailRecipient: recipient,
          payload: { id: Number(s.legacyId), admin_graphql_api_id: gid("WebhookSubscription", s.legacyId), topic: shopifyTopicName(s.topic), address: s.callbackUrl, reason },
        });
      }
    }
    return true;
  }, { orgId });
}

/**
 * Claims only deliveries this server holds the key to sign. A platform app's (GR-19) needs `platformKey`; every other needs the shop's `key`. A
 * deployment that serves platform apps without a shop signing key still sends them, and leaves the rest queued, untried, until its key is set:
 * a missing key is the server's configuration, not the receiver's failure, so it never counts against a subscription.
 */
function signableOnly(config: EventsConfig) {
  if (config.key && config.platformKey) return sql``;
  const platform = sql`exists (select 1 from base.cm__webhook_subscriptions s
    join base.cm__app_installations i on i.org_id = s.org_id and i.id = s.installation_id
    join base.cm__apps a on a.org_id = i.org_id and a.id = i.app_id
    where s.org_id = base.cm__webhook_deliveries.org_id and s.id = base.cm__webhook_deliveries.subscription_id and a.platform_app_id is not null)`;
  return config.key ? sql` and not ${platform}` : sql` and ${platform}`;
}

const unsignedReason = (platform: boolean): string => platform
  ? "ARCHWAY_WEBHOOK_KEY is not set in this server's environment, so a platform app's delivery cannot be signed"
  : "This server has no shop webhook signing key, so a subscription that is not a platform app's cannot be signed";

// ---- test notification and manual retry -----------------------------------------------------------

/** The secret that signs a subscription's deliveries: its app's client secret, else the shop's. */
async function secretOf(db: Db | Tx, config: EventsConfig, orgId: string, sub: Row): Promise<string> {
  const { key } = config;
  const shopSecret = () => { if (!key) throw notConfigured(); return signingSecret(key, orgId); };
  if (!sub.installationId) return shopSecret();
  const { rows } = await db.execute<{ id: string; secret_version: number; platform_app_id: string | null; platform_secret_version: number | null }>(sql`
    select a.id, a.secret_version, p.id as platform_app_id, p.secret_version as platform_secret_version
    from base.cm__app_installations i join base.cm__apps a on a.org_id = i.org_id and a.id = i.app_id
    left join base.cm__platform_apps p on p.id = a.platform_app_id
    where i.org_id = ${orgId} and i.id = ${sub.installationId}`);
  const [app] = rows;
  if (!app) return shopSecret();
  const secret = appClientSecretOf(config, {
    orgId, id: app.id, secretVersion: app.secret_version,
    platform: app.platform_app_id ? { id: app.platform_app_id, secretVersion: app.platform_secret_version! } : null,
  });
  if (!secret) throw notConfigured();
  return secret;
}

const notConfigured = () => new WriteError(409, "Webhook subscriptions need ARCHWAY_WEBHOOK_KEY on this server", [userError([], "Webhook subscriptions are not configured on this server", "NOT_CONFIGURED")]);

export type TestNotification = { sent: boolean; status: number | null; error: string | null; topic: string; address: string | null };

/**
 * Settings > Notifications > Webhooks > Send test notification: posts the topic's synthetic sample payload to the subscription's address, signed as a
 * real delivery is. Nothing is queued. The result reports the HTTP status or transport error class.
 */
export async function sendTestNotification(db: Db, config: EventsConfig, orgId: string, sub: Row, opts: { fetch?: typeof fetch; reveal: boolean }): Promise<TestNotification> {
  if (!config.key && !config.platformKey) throw notConfigured();
  const fetcher = opts.fetch ?? config.fetch ?? pinnedFetch({ allowInsecure: config.allowInsecure, resolve: config.resolve });
  // Resolved before the try: a key this server lacks is a 409 for the caller, not a failed send to the receiver.
  const secret = await secretOf(db, config, orgId, sub);
  const name = shopifyTopicName(sub.topic);
  const sample = SAMPLES[name] ?? { id: 0, topic: name, note: "Test notification: this topic has no sample payload" };
  const body = JSON.stringify(pickFields(sample, sub.includeFields));
  const id = randomUUIDv7();
  const result: TestNotification = { sent: false, status: null, error: null, topic: name, address: sub.callbackUrl };
  try {
    const res = await fetcher(sub.callbackUrl, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: deliveryHeaders({ topic: sub.topic, body, secret, shopDomain: await shopDomainOf(db, orgId), webhookId: id, eventId: id, triggeredAt: new Date(), name: sub.name }),
      body,
    });
    result.status = res.status;
    result.error = await receiverError(res);
    result.sent = result.error === null;
  } catch (e) {
    result.error = transportError(e);
  }
  return opts.reveal ? result : { ...result, address: null, error: result.error === null ? null : "The test did not succeed" };
}

/** Requeue the delivery. first_response_category preserves its first attempt across manual retries. */
export async function retryDelivery(tx: Tx, orgId: string, subscriptionId: string, outboxId: string) {
  const res = await tx.execute(sql`
    update base.cm__webhook_deliveries set attempts = 0,
      next_attempt_at = case when attempts = 0 and delivered_at is null and suppressed_at is null then next_attempt_at else clock_timestamp() end,
      delivered_at = null, acked_at = null, response_code = null, last_error = null, suppressed_at = null
    where org_id = ${orgId} and subscription_id = ${subscriptionId} and outbox_id = ${outboxId}`);
  if (!res.rowCount) throw new SubscriptionInvalid(404, [userError(["id"], "Delivery does not exist", "NOT_FOUND")]);
  return { retried: true, eventId: outboxId, userErrors: [] };
}

const pending = new Set<Promise<unknown>>();
/**
 * Sends what a write just queued without holding up its response; a failure is logged and the cron route retries. Asks that arrive while a
 * send runs join it (src/webhooks/coalesce.ts), which then claims again until the queue is drained.
 */
export function deliverWebhooksInBackground(db: Db, config: EventsConfig | undefined, onlyOrgId = config?.onlyOrgId): void {
  if (!(config?.key || config?.platformKey) || config.inline === false) return;
  const job = drainCoalesced(db, config, onlyOrgId, async () => {
    const scoped = config.onlyOrgId === onlyOrgId ? config : { ...config, onlyOrgId };
    return (await deliverWebhooks(db, scoped, { limit: INLINE_BATCH })).claimed >= INLINE_BATCH;
  },
    (error) => logger.error("webhook.inline_delivery_failed", error));
  if (pending.has(job)) return;
  pending.add(job);
  void job.finally(() => pending.delete(job));
  if (process.env.VERCEL) waitUntil(job);
}
/** Waits for every background delivery started so far (tests). */
export async function settleWebhookDeliveries(): Promise<void> {
  while (pending.size) await Promise.allSettled([...pending]);
}
