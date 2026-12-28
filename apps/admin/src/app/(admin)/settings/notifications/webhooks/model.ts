// Pure logic for Settings > Notifications > Webhooks: the shapes the engine answers with, the plain words and badges the screen shows, the form
// checks, and the one place that turns an operation into an engine request. No React, no fetch and no next/* here, so a test can run all of it.
import type { BadgeTone } from "../../../../../components/ui.tsx";

// ---- what the engine answers with (src/events/routes.ts) ------------------------------------------------------------------

export const FALLBACK_API_VERSION = "2026-10";

export type SubscriptionView = {
  /** Shopify's gid, `gid://shopify/WebhookSubscription/123`. Only its number reaches an address. */
  id: string;
  /** The topic as Shopify's GraphQL enum (`ORDERS_CREATE`). */
  topic: string;
  format: string;
  includeFields: string[];
  metafieldNamespaces: string[];
  filter: string | null;
  name: string | null;
  endpoint: { callbackUrl: string };
  createdAt: string;
  updatedAt: string;
  disabledAt?: string | null;
};

export type CatalogueTopic = { topic: string; enum: string; description: string; status: "emitted" | "reserved" };
export type CatalogueResponse = { version: string; topics: CatalogueTopic[] };
export type SubscriptionsResponse = { webhookSubscriptions: SubscriptionView[] };
export type SubscriptionResponse = { webhookSubscription: SubscriptionView };

export type DeliveryStatus = "delivered" | "retrying" | "failed" | "filtered" | "pending";
export type DeliveryView = {
  eventId: string;
  topic: string;
  attempts: number;
  status: DeliveryStatus;
  responseCode: number | null;
  deliveredAt: string | null;
  lastAttemptAt: string | null;
  nextAttemptAt: string | null;
  createdAt: string | null;
  lastError: string | null;
};
export type DeliveriesResponse = { deliveries: DeliveryView[] };
export type TestResult = { sent: boolean; status: number | null; error: string | null; topic: string; address: string };

// ---- topics ---------------------------------------------------------------------------------------------------------------

/** The topic name (`orders/create`) for a subscription's enum. The catalogue knows every pair; without it the enum is split at its last underscore. */
export function topicNameOf(enumValue: string, catalogue: readonly CatalogueTopic[]): string {
  const known = catalogue.find((entry) => entry.enum === enumValue);
  if (known) return known.topic;
  const lower = enumValue.toLowerCase();
  const cut = lower.lastIndexOf("_");
  return cut > 0 ? `${lower.slice(0, cut)}/${lower.slice(cut + 1)}` : lower;
}

/** "inventory_levels" is "Inventory levels". */
export function areaLabel(area: string): string {
  const text = area.replace(/[_.]/g, " ").trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : area;
}

export type TopicGroup = { area: string; label: string; topics: CatalogueTopic[] };

/** The catalogue grouped by the part of the topic before the slash, groups and topics in name order. */
export function groupTopics(topics: readonly CatalogueTopic[]): TopicGroup[] {
  const groups = new Map<string, CatalogueTopic[]>();
  for (const entry of topics) {
    const area = entry.topic.includes("/") ? entry.topic.slice(0, entry.topic.indexOf("/")) : entry.topic;
    const list = groups.get(area) ?? [];
    list.push(entry);
    groups.set(area, list);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([area, list]) => ({ area, label: areaLabel(area), topics: [...list].sort((a, b) => a.topic.localeCompare(b.topic)) }));
}

/** Filters webhook topics by topic name, area label, or description for the searchable Event selector. */
export function filterTopics(topics: readonly CatalogueTopic[], query: string): CatalogueTopic[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...topics];
  return topics.filter((entry) => {
    const area = entry.topic.includes("/") ? areaLabel(entry.topic.slice(0, entry.topic.indexOf("/"))) : "";
    return (
      entry.topic.toLowerCase().includes(q) ||
      area.toLowerCase().includes(q) ||
      entry.description.toLowerCase().includes(q)
    );
  });
}

// ---- ids and addresses ----------------------------------------------------------------------------------------------------

/** The number at the end of a subscription's gid. It names the subscription in the address and in engine paths. */
export function subscriptionNumber(gid: string): string {
  return /(\d+)$/.exec(gid)?.[1] ?? gid;
}

export const LIST_HREF = "/settings/notifications/webhooks";

/** A subscription's detail view. The number goes in the query, so the page's own path never shows an id. */
export function subscriptionHref(gid: string): string {
  return `${LIST_HREF}?subscription=${subscriptionNumber(gid)}`;
}

export function parseSubscriptionParam(value: string | string[] | undefined): string | null {
  const text = Array.isArray(value) ? value[0] : value;
  return text && /^\d{1,18}$/.test(text) ? text : null;
}

// ---- the form -------------------------------------------------------------------------------------------------------------

export type WebhookFormValues = { topic: string; callbackUrl: string; name: string; includeFields: string; filter: string };
export const EMPTY_FORM: WebhookFormValues = { topic: "", callbackUrl: "", name: "", includeFields: "", filter: "" };

export function formFor(subscription: SubscriptionView, catalogue: readonly CatalogueTopic[]): WebhookFormValues {
  return {
    topic: topicNameOf(subscription.topic, catalogue),
    callbackUrl: subscription.endpoint.callbackUrl,
    name: subscription.name ?? "",
    includeFields: subscription.includeFields.join(", "),
    filter: subscription.filter ?? "",
  };
}

/** Field names from a text box: commas, spaces or new lines between them, blanks and repeats dropped. */
export function parseFieldList(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).map((part) => part.trim()).filter(Boolean))];
}

export type FormErrors = Partial<Record<keyof WebhookFormValues, string>>;

/** What a person can fix before anything is sent. The engine checks the same things again and has the last word (private hosts, filters). */
export function validateForm(values: WebhookFormValues, mode: "create" | "edit"): FormErrors {
  const errors: FormErrors = {};
  if (mode === "create" && !values.topic) errors.topic = "Choose an event.";
  const address = values.callbackUrl.trim();
  if (!address) errors.callbackUrl = "Enter the URL that should receive the notifications.";
  else {
    let url: URL | null = null;
    try {
      url = new URL(address);
    } catch {
      url = null;
    }
    const local = url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (!url || (url.protocol !== "https:" && !(local && url.protocol === "http:"))) errors.callbackUrl = "Enter a public HTTPS address.";
  }
  if (values.name.trim().length > 100) errors.name = "A name can have at most 100 characters.";
  const fields = parseFieldList(values.includeFields);
  if (fields.length > 50) errors.includeFields = "List at most 50 fields.";
  else if (fields.some((field) => !/^[A-Za-z0-9_.-]{1,100}$/.test(field))) errors.includeFields = "Fields can only use letters, numbers, dots, dashes and underscores.";
  return errors;
}

export const hasErrors = (errors: FormErrors): boolean => Object.keys(errors).length > 0;

/** Submit stays disabled while required fields (event on create, URL on create/edit) are blank. */
export function canSubmitWebhookForm(values: WebhookFormValues, mode: "create" | "edit"): boolean {
  if (!values.callbackUrl.trim()) return false;
  if (mode === "create" && !values.topic.trim()) return false;
  return !validateForm(values, mode).callbackUrl;
}

// ---- operations and the engine requests they become -----------------------------------------------------------------------

export type WebhookOp =
  | { kind: "create"; values: WebhookFormValues; idempotencyKey: string }
  | { kind: "update"; id: string; values: WebhookFormValues }
  | { kind: "remove"; id: string }
  | { kind: "test"; id: string }
  | { kind: "retry"; id: string; eventId: string }
  | { kind: "secret" };

export type EngineRequest = { method: "GET" | "POST" | "PATCH" | "DELETE"; path: string; body?: unknown; idempotencyKey?: string };

const NUMBER = /^\d{1,18}$/;
const EVENT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Shopify's WebhookSubscriptionInput for a form: an empty filter or name is sent as null on a change so it clears, and left out on a create. */
export function subscriptionInput(values: WebhookFormValues, mode: "create" | "edit"): Record<string, unknown> {
  const filter = values.filter.trim();
  const name = values.name.trim();
  const base: Record<string, unknown> = { callbackUrl: values.callbackUrl.trim(), includeFields: parseFieldList(values.includeFields) };
  if (mode === "create") {
    base.format = "JSON";
    if (filter) base.filter = filter;
    if (name) base.name = name;
  } else {
    base.filter = filter || null;
    base.name = name || null;
  }
  return base;
}

/** The one place an operation becomes an engine request. An id that is not a number is refused here, so no path is ever built from free text. */
export function requestFor(op: WebhookOp): EngineRequest | { problem: string } {
  switch (op.kind) {
    case "create":
      return { method: "POST", path: "/webhooks", body: { topic: op.values.topic, webhookSubscription: subscriptionInput(op.values, "create") }, idempotencyKey: op.idempotencyKey };
    case "update":
      if (!NUMBER.test(op.id)) return { problem: "That webhook is not valid." };
      return { method: "PATCH", path: `/webhooks/${op.id}`, body: { webhookSubscription: subscriptionInput(op.values, "edit") } };
    case "remove":
      if (!NUMBER.test(op.id)) return { problem: "That webhook is not valid." };
      return { method: "DELETE", path: `/webhooks/${op.id}` };
    case "test":
      if (!NUMBER.test(op.id)) return { problem: "That webhook is not valid." };
      return { method: "POST", path: `/webhooks/${op.id}/test`, body: {} };
    case "retry":
      if (!NUMBER.test(op.id) || !EVENT_ID.test(op.eventId)) return { problem: "That delivery is not valid." };
      return { method: "POST", path: `/webhooks/${op.id}/deliveries/${op.eventId}/retry`, body: {} };
    case "secret":
      return { method: "GET", path: "/webhooks/signing-secret" };
  }
}

// ---- plain words ----------------------------------------------------------------------------------------------------------

/** The engine's refusal in words a merchant can act on: field names become what the form calls them, and no address or setting name shows. */
export function plainWebhookError(status: number, message: string | null): string {
  const text = (message ?? "").trim();
  if (/ARCHWAY_WEBHOOK_KEY|not configured/i.test(text)) return "Webhooks are not set up for this store yet. Ask your Archway contact to turn them on.";
  if (status === 401) return "Your session ended. Sign in again.";
  if (status === 403) return /owner/i.test(text) ? "Only an owner can do this." : text || "Only an owner can do this.";
  if (status >= 500) return "Something went wrong on our side. Try again in a moment.";
  if (/already been taken/i.test(text)) return "This store already sends that event to that URL.";
  if (/at most 100 webhook subscriptions/i.test(text)) return "A store can have at most 100 webhooks. Delete one you no longer use.";
  if (status === 404) return "This webhook no longer exists. It may have been deleted.";
  if (!text) return "That did not work. Try again.";
  const plain = text
    .replace(/\s*\(GET [^)]*\)/g, "")
    .replace(/\bcallbackUrl\b/g, "URL")
    .replace(/\bincludeFields\b/g, "fields to include")
    .replace(/\bmetafieldNamespaces\b/g, "metafield namespaces")
    .replace(/\btopic is not in the event catalogue\b/i, "That event is not available");
  return plain.charAt(0).toUpperCase() + plain.slice(1);
}

export function deliveryBadge(status: DeliveryStatus): { label: string; tone: BadgeTone } {
  switch (status) {
    case "delivered":
      return { label: "Delivered", tone: "success" };
    case "retrying":
      return { label: "Retrying", tone: "warning" };
    case "failed":
      return { label: "Failed", tone: "danger" };
    case "filtered":
      return { label: "Filtered", tone: "neutral" };
    case "pending":
      return { label: "Queued", tone: "info" };
  }
}

/** What the engine recorded for a failed try, as one plain sentence. Empty when there is nothing to say. */
export function plainDeliveryError(status: DeliveryStatus, lastError: string | null): string {
  const text = (lastError ?? "").trim();
  if (!text) return status === "filtered" ? "Skipped by this webhook's filter." : "";
  const http = /^HTTP (\d{3})/.exec(text);
  if (http) return `Your URL answered ${http[1]}.`;
  if (/^render:/i.test(text)) return "We could not build this notification. We will try again.";
  if (/timeout|abort/i.test(text)) return "Your URL did not answer within 5 seconds.";
  if (/redirect/i.test(text)) return "Your URL redirected the request. Redirects are not followed.";
  if (status === "filtered") return "Skipped by this webhook's filter.";
  return "We could not connect to your URL.";
}

export function responseLabel(code: number | null): string {
  return code === null ? "—" : String(code);
}

/** The notice a test notification earns: what the URL answered, in one or two sentences. */
export function describeTest(result: TestResult): { ok: boolean; message: string } {
  if (result.sent) return { ok: true, message: `Test notification sent to ${result.address}. Your URL answered ${result.status ?? 200}.` };
  if (result.status !== null) return { ok: false, message: `The test notification reached your URL, but it answered ${result.status}. A URL must answer 200 to 299 to count as received.` };
  const why = /timeout|abort/i.test(result.error ?? "") ? "It did not answer within 5 seconds." : "We could not connect to it.";
  return { ok: false, message: `The test notification did not arrive at ${result.address}. ${why}` };
}

/** "Orders", "Webhooks": how many of something, with the right noun. */
export function countLabel(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Filter text for a table cell: the first words, so a long expression does not break a narrow row. */
export function shorten(text: string, max = 60): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

export function eventLabel(topic: string) {
  const labels: Record<string, string> = {
    "orders/create": "Order created", "orders/paid": "Order paid", "orders/cancelled": "Order cancelled",
    "orders/updated": "Order updated", "customers/create": "Customer created", "products/create": "Product created",
    "refunds/create": "Refund created", "fulfillments/create": "Fulfillment created",
  };
  return labels[topic] ?? topic.replaceAll(/[_/]/g, " ").replace(/^./, c => c.toUpperCase());
}

export function disabledNotice(at?: string | null): string | null {
  if (!at) return null;
  const date = new Date(at);
  const day = date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  return `Turned off after repeated failures on ${day} at ${date.toISOString().slice(11, 16)} UTC.`;
}
