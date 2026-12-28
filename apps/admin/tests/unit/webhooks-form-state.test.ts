import { describe, expect, it } from "vitest";
import {
  EMPTY_FORM,
  canSubmitWebhookForm,
  filterTopics,
  type CatalogueTopic,
} from "../../src/app/(admin)/settings/notifications/webhooks/model.ts";

const TOPICS: CatalogueTopic[] = [
  { topic: "orders/create", enum: "ORDERS_CREATE", description: "An order was created.", status: "emitted" },
  { topic: "orders/paid", enum: "ORDERS_PAID", description: "An order was paid.", status: "emitted" },
  { topic: "products/update", enum: "PRODUCTS_UPDATE", description: "A product was updated.", status: "emitted" },
  { topic: "inventory_levels/connect", enum: "INVENTORY_LEVELS_CONNECT", description: "Inventory item connected.", status: "reserved" },
];

describe("webhooks form usability and blank-field gating (Item 43)", () => {
  it("disables submit when required fields are blank in create or edit mode", () => {
    expect(canSubmitWebhookForm(EMPTY_FORM, "create")).toBe(false);
    expect(canSubmitWebhookForm({ ...EMPTY_FORM, topic: "products/update" }, "create")).toBe(false);
    expect(canSubmitWebhookForm({ ...EMPTY_FORM, callbackUrl: "https://example.com/hook" }, "create")).toBe(false);
    expect(canSubmitWebhookForm({ ...EMPTY_FORM, topic: "products/update", callbackUrl: "   " }, "create")).toBe(false);
    expect(canSubmitWebhookForm({ ...EMPTY_FORM, topic: "products/update", callbackUrl: "https://example.com/hook" }, "create")).toBe(true);

    expect(canSubmitWebhookForm({ ...EMPTY_FORM, callbackUrl: "" }, "edit")).toBe(false);
    expect(canSubmitWebhookForm({ ...EMPTY_FORM, callbackUrl: "https://example.com/hook" }, "edit")).toBe(true);
  });

  it("filters topics by topic name, area label, or description", () => {
    expect(filterTopics(TOPICS, "").length).toBe(4);
    expect(filterTopics(TOPICS, "products/update").map((t) => t.topic)).toEqual(["products/update"]);
    expect(filterTopics(TOPICS, "inventory levels").map((t) => t.topic)).toEqual(["inventory_levels/connect"]);
    expect(filterTopics(TOPICS, "paid").map((t) => t.topic)).toEqual(["orders/paid"]);
    expect(filterTopics(TOPICS, "does-not-exist")).toEqual([]);
  });
});

it("blocks insecure public destinations and leaves local receiver checks to the engine", () => {
  const allowed = (callbackUrl: string) => canSubmitWebhookForm({ ...EMPTY_FORM, callbackUrl, topic: "orders/create" }, "create");
  expect(allowed("http://connect.example.com/orders")).toBe(false);
  expect(allowed("https://connect.example.com/orders")).toBe(true);
  expect(allowed("not a url")).toBe(false);
  expect(allowed("http://127.0.0.1:4789/hooks")).toBe(true);
});
