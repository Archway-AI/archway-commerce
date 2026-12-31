import { describe, expect, it } from "vitest";
import {
  EMPTY_FORM,
  areaLabel,
  countLabel,
  deliveryBadge,
  disabledNotice,
  describeTest,
  formFor,
  groupTopics,
  hasErrors,
  parseFieldList,
  parseSubscriptionParam,
  plainDeliveryError,
  plainWebhookError,
  requestFor,
  shorten,
  subscriptionHref,
  subscriptionInput,
  subscriptionNumber,
  topicNameOf,
  validateForm,
} from "../../src/app/(admin)/settings/notifications/webhooks/model.ts";
import { breadcrumbsForPath } from "../../src/lib/nav.ts";
import type { CatalogueTopic, SubscriptionView, WebhookFormValues } from "../../src/app/(admin)/settings/notifications/webhooks/model.ts";

const topic = (name: string, status: CatalogueTopic["status"] = "emitted"): CatalogueTopic => ({
  topic: name,
  enum: name.toUpperCase().replace("/", "_"),
  description: `${name} happened.`,
  status,
});
const CATALOGUE = [topic("orders/create"), topic("orders/paid"), topic("inventory_levels/connect"), topic("products/update", "reserved"), topic("app/uninstalled")];

const sub = (over: Partial<SubscriptionView> = {}): SubscriptionView => ({
  id: "gid://shopify/WebhookSubscription/7001",
  topic: "ORDERS_CREATE",
  format: "JSON",
  includeFields: [],
  metafieldNamespaces: [],
  filter: null,
  name: null,
  endpoint: { callbackUrl: "https://hooks.example.com/orders" },
  createdAt: "2026-12-06T10:00:00.000Z",
  updatedAt: "2026-12-06T10:00:00.000Z",
  ...over,
});

const form = (over: Partial<WebhookFormValues> = {}): WebhookFormValues => ({ ...EMPTY_FORM, topic: "orders/create", callbackUrl: "https://hooks.example.com/orders", ...over });

describe("topics", () => {
  it("turns a subscription's enum back into the topic name through the catalogue", () => {
    expect(topicNameOf("ORDERS_CREATE", CATALOGUE)).toBe("orders/create");
    expect(topicNameOf("INVENTORY_LEVELS_CONNECT", CATALOGUE)).toBe("inventory_levels/connect");
  });

  it("splits an enum the catalogue does not list at its last underscore", () => {
    expect(topicNameOf("CARTS_UPDATE", [])).toBe("carts/update");
    expect(topicNameOf("INVENTORY_LEVELS_CONNECT", [])).toBe("inventory_levels/connect");
    expect(topicNameOf("PLAIN", [])).toBe("plain");
  });

  it("names an area in words", () => {
    expect(areaLabel("inventory_levels")).toBe("Inventory levels");
    expect(areaLabel("orders")).toBe("Orders");
  });

  it("groups the catalogue by area, in name order", () => {
    const groups = groupTopics(CATALOGUE);
    expect(groups.map((g) => g.area)).toEqual(["app", "inventory_levels", "orders", "products"]);
    expect(groups.find((g) => g.area === "orders")?.topics.map((t) => t.topic)).toEqual(["orders/create", "orders/paid"]);
    expect(groups.find((g) => g.area === "orders")?.label).toBe("Orders");
  });
});

describe("addresses", () => {
  it("keeps only the number of a gid, and puts it in the query", () => {
    expect(subscriptionNumber("gid://shopify/WebhookSubscription/7001")).toBe("7001");
    expect(subscriptionHref("gid://shopify/WebhookSubscription/7001")).toBe("/settings/notifications/webhooks?subscription=7001");
    expect(subscriptionHref("gid://shopify/WebhookSubscription/7001")).not.toMatch(/gid|WebhookSubscription/);
  });

  it("reads the subscription parameter as a number or not at all", () => {
    expect(parseSubscriptionParam("7001")).toBe("7001");
    expect(parseSubscriptionParam(["7001", "9"])).toBe("7001");
    expect(parseSubscriptionParam("7001/../x")).toBeNull();
    expect(parseSubscriptionParam("abc")).toBeNull();
    expect(parseSubscriptionParam("")).toBeNull();
    expect(parseSubscriptionParam(undefined)).toBeNull();
  });
});

describe("the page's place in the admin", () => {
  it("names the webhooks crumb in words", () => {
    expect(breadcrumbsForPath("/settings/notifications/webhooks").at(-1)).toEqual({ label: "Webhooks" });
  });
});

describe("the form", () => {
  it("lists fields from commas, spaces and lines, without repeats", () => {
    expect(parseFieldList("id, title\nupdated_at  id,")).toEqual(["id", "title", "updated_at"]);
    expect(parseFieldList("   ")).toEqual([]);
  });

  it("accepts a complete form", () => {
    expect(hasErrors(validateForm(form(), "create"))).toBe(false);
    expect(hasErrors(validateForm(form({ name: "Orders to the ERP", includeFields: "id, line_items.title", filter: "status:active" }), "create"))).toBe(false);
  });

  it("asks for the event and the URL, in plain words", () => {
    const errors = validateForm(EMPTY_FORM, "create");
    expect(errors.topic).toBe("Choose an event.");
    expect(errors.callbackUrl).toMatch(/Enter the URL/);
  });

  it("does not ask for the event on an edit, where it cannot change", () => {
    expect(validateForm({ ...EMPTY_FORM, callbackUrl: "https://a.example.com/x" }, "edit")).toEqual({});
  });

  it("refuses a URL that is not a web address", () => {
    expect(validateForm(form({ callbackUrl: "hooks.example.com" }), "create").callbackUrl).toBe("Enter a public HTTPS address.");
    expect(validateForm(form({ callbackUrl: "ftp://hooks.example.com" }), "create").callbackUrl).toBe("Enter a public HTTPS address.");
    expect(validateForm(form({ callbackUrl: "pubsub://project:topic" }), "create").callbackUrl).toBe("Enter a public HTTPS address.");
  });

  it("checks the name and the field list", () => {
    expect(validateForm(form({ name: "x".repeat(101) }), "create").name).toMatch(/100/);
    expect(validateForm(form({ includeFields: "id, bad field!" }), "create").includeFields).toMatch(/letters, numbers/);
    expect(validateForm(form({ includeFields: Array.from({ length: 51 }, (_, i) => `f${i}`).join(",") }), "create").includeFields).toMatch(/at most 50/);
  });

  it("fills the form from a subscription", () => {
    expect(formFor(sub({ name: "ERP", includeFields: ["id", "name"], filter: "status:open" }), CATALOGUE)).toEqual({
      topic: "orders/create",
      callbackUrl: "https://hooks.example.com/orders",
      name: "ERP",
      includeFields: "id, name",
      filter: "status:open",
    });
  });
});

describe("engine requests", () => {
  it("builds Shopify's webhookSubscriptionCreate arguments, leaving out what is empty", () => {
    const request = requestFor({ kind: "create", values: form({ callbackUrl: "  https://hooks.example.com/orders " }), idempotencyKey: "k-1" });
    expect(request).toEqual({
      method: "POST",
      path: "/webhooks",
      body: { topic: "orders/create", webhookSubscription: { callbackUrl: "https://hooks.example.com/orders", includeFields: [], format: "JSON" } },
      idempotencyKey: "k-1",
    });
  });

  it("sends the name, the fields and the filter on a create when they are set", () => {
    const input = subscriptionInput(form({ name: " ERP ", includeFields: "id,name", filter: " status:open " }), "create");
    expect(input).toEqual({ callbackUrl: "https://hooks.example.com/orders", includeFields: ["id", "name"], format: "JSON", filter: "status:open", name: "ERP" });
  });

  it("clears an emptied filter and name on an edit, and never changes the event or the format", () => {
    const request = requestFor({ kind: "update", id: "7001", values: form({ topic: "orders/paid" }) });
    expect(request).toEqual({
      method: "PATCH",
      path: "/webhooks/7001",
      body: { webhookSubscription: { callbackUrl: "https://hooks.example.com/orders", includeFields: [], filter: null, name: null } },
    });
  });

  it("maps the other operations to the engine's routes", () => {
    const eventId = "0198a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
    expect(requestFor({ kind: "remove", id: "7001" })).toEqual({ method: "DELETE", path: "/webhooks/7001" });
    expect(requestFor({ kind: "test", id: "7001" })).toEqual({ method: "POST", path: "/webhooks/7001/test", body: {} });
    expect(requestFor({ kind: "retry", id: "7001", eventId })).toEqual({ method: "POST", path: `/webhooks/7001/deliveries/${eventId}/retry`, body: {} });
    expect(requestFor({ kind: "secret" })).toEqual({ method: "GET", path: "/webhooks/signing-secret" });
  });

  it("refuses an id that is not a number or a delivery that is not an id, so no path is built from free text", () => {
    expect(requestFor({ kind: "remove", id: "7001/../approvals" })).toEqual({ problem: "That webhook is not valid." });
    expect(requestFor({ kind: "update", id: "abc", values: form() })).toEqual({ problem: "That webhook is not valid." });
    expect(requestFor({ kind: "test", id: "" })).toEqual({ problem: "That webhook is not valid." });
    expect(requestFor({ kind: "retry", id: "7001", eventId: "../x" })).toEqual({ problem: "That delivery is not valid." });
  });
});

describe("plain words", () => {
  it("rewrites the engine's refusals without field names or routes", () => {
    expect(plainWebhookError(400, "callbackUrl must be an https address")).toBe("URL must be an https address");
    expect(plainWebhookError(400, "callbackUrl may not name a private or local host")).toBe("URL may not name a private or local host");
    expect(plainWebhookError(400, "topic is not in the event catalogue (GET /events/catalogue lists the topics)")).toBe("That event is not available");
    expect(plainWebhookError(400, "Every field in the filter must also be in includeFields (missing: id)")).toBe("Every field in the filter must also be in fields to include (missing: id)");
    expect(plainWebhookError(409, "Address for this topic has already been taken")).toBe("This store already sends that event to that URL.");
    expect(plainWebhookError(409, "A shop may have at most 100 webhook subscriptions")).toMatch(/at most 100 webhooks/);
    expect(plainWebhookError(409, "Webhook subscriptions need ARCHWAY_WEBHOOK_KEY on this server")).toMatch(/not set up for this store/);
    expect(plainWebhookError(403, "Only an owner can read the webhook signing secret")).toBe("Only an owner can do this.");
    expect(plainWebhookError(404, "Webhook subscription does not exist")).toMatch(/no longer exists/);
    expect(plainWebhookError(401, "x")).toMatch(/Sign in again/);
    expect(plainWebhookError(503, "Commerce engine is unreachable.")).toMatch(/Something went wrong/);
    expect(plainWebhookError(400, null)).toBe("That did not work. Try again.");
  });

  it("badges each delivery state", () => {
    expect(deliveryBadge("delivered")).toEqual({ label: "Delivered", tone: "success" });
    expect(deliveryBadge("retrying")).toEqual({ label: "Retrying", tone: "warning" });
    expect(deliveryBadge("failed")).toEqual({ label: "Failed", tone: "danger" });
    expect(deliveryBadge("filtered")).toEqual({ label: "Filtered", tone: "neutral" });
    expect(deliveryBadge("pending").label).toBe("Queued");
  });

  it("says what went wrong with a delivery in one sentence", () => {
    expect(plainDeliveryError("retrying", "HTTP 500: boom")).toBe("Your URL answered 500.");
    expect(plainDeliveryError("failed", "TimeoutError: The operation was aborted")).toBe("Your URL did not answer within 5 seconds.");
    expect(plainDeliveryError("retrying", "TypeError: fetch failed")).toBe("We could not connect to your URL.");
    expect(plainDeliveryError("retrying", "render: bad payload")).toMatch(/could not build/);
    expect(plainDeliveryError("filtered", null)).toBe("Skipped by this webhook's filter.");
    expect(plainDeliveryError("delivered", null)).toBe("");
  });

  it("describes a test notification by what the URL did", () => {
    const base = { topic: "orders/create", address: "https://hooks.example.com/orders", error: null };
    expect(describeTest({ ...base, sent: true, status: 200 })).toEqual({ ok: true, message: "Test notification sent to https://hooks.example.com/orders. Your URL answered 200." });
    expect(describeTest({ ...base, sent: false, status: 500, error: "HTTP 500: x" })).toMatchObject({ ok: false, message: expect.stringContaining("answered 500") });
    expect(describeTest({ ...base, sent: false, status: null, error: "TimeoutError: aborted" }).message).toMatch(/did not answer within 5 seconds/);
    expect(describeTest({ ...base, sent: false, status: null, error: "TypeError: fetch failed" }).message).toMatch(/could not connect/);
  });

  it("counts and shortens", () => {
    expect(countLabel(1, "field", "fields")).toBe("1 field");
    expect(countLabel(3, "field", "fields")).toBe("3 fields");
    expect(shorten("short")).toBe("short");
    expect(shorten("x".repeat(80), 10)).toBe("xxxxxxxxx…");
  });
});

it("explains an automatic shutdown at its recorded time only while disabled", () => {
  expect(disabledNotice(null)).toBeNull();
  expect(disabledNotice("2026-12-22T09:42:00Z")).toBe("Turned off after repeated failures on 22 Dec 2026 at 09:42 UTC.");
});
