// Each customer notification row maps to an engine email topic.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CUSTOMER_NOTIFICATION_GROUPS } from "../../src/app/(admin)/settings/notifications/customer/groups.ts";

describe("Customer notification groups", () => {
  it("lists groups from Order processing to Abandoned checkouts", () => {
    expect(CUSTOMER_NOTIFICATION_GROUPS.map((g) => g.title)).toEqual([
      "Order processing", "Order exceptions", "Shipping updated", "Returns and cancellations", "Gift cards", "Abandoned checkouts",
    ]);
  });

  it("keeps each row's engine email topic", () => {
    const topics = Object.fromEntries(CUSTOMER_NOTIFICATION_GROUPS.flatMap((g) => g.rows.map((r) => [r.name, r.topic])));
    expect(topics).toEqual({
      "Order confirmation": "orders/create",
      "Draft order invoice": "draft_orders/update",
      "Shipping confirmation": "fulfillments/create",
      "Order edited": "orders/edited",
      "Order canceled": "orders/cancelled",
      "Order refund": "refunds/create",
      "Shipping update": "fulfillments/update",
      "Return received": "returns/receive",
      "New gift card": "gift_cards/create",
      "Abandoned checkout": "checkouts/abandoned",
    });
  });

  it("orders messages within Order processing and Order exceptions", () => {
    const rows = (title: string) => CUSTOMER_NOTIFICATION_GROUPS.find((g) => g.title === title)!.rows.map((r) => r.name);
    expect(rows("Order processing")).toEqual(["Order confirmation", "Draft order invoice", "Shipping confirmation"]);
    expect(rows("Order exceptions")).toEqual(["Order edited", "Order canceled", "Order refund"]);
  });

  it("only names topics the engine sends emails for", () => {
    const source = readFileSync(join(import.meta.dirname, "../../../../src/email/topics.ts"), "utf8");
    const engineTopics = [...source.match(/EMAIL_TOPICS = \[([^\]]*)\]/)![1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(engineTopics.length).toBeGreaterThan(5);
    for (const g of CUSTOMER_NOTIFICATION_GROUPS) for (const r of g.rows) expect(engineTopics).toContain(r.topic);
  });
});
