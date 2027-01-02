// Each customer notification row maps to a template handle and to an engine email topic (or none, when it is not sent automatically yet).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CUSTOMER_NOTIFICATION_GROUPS } from "../../src/app/(admin)/settings/notifications/customer/groups.ts";

const engineSource = (file: string) => readFileSync(join(import.meta.dirname, "../../../../src", file), "utf8");
const listed = (source: string, name: string) => [...source.match(new RegExp(`${name} = \\[([^\\]]*)\\]`))![1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);

describe("Customer notification groups", () => {
  it("lists groups from Order processing to Abandoned checkouts", () => {
    expect(CUSTOMER_NOTIFICATION_GROUPS.map((g) => g.title)).toEqual([
      "Order processing", "Order exceptions", "Payments", "Shipping updated", "Local pickup", "Local delivery", "Returns and cancellations",
      "Gift cards and store credit", "Back in stock", "Customer accounts", "Saved payment methods", "Abandoned checkouts",
    ]);
  });

  it("keeps each row's engine email topic", () => {
    const topics = Object.fromEntries(CUSTOMER_NOTIFICATION_GROUPS.flatMap((g) => g.rows.map((r) => [r.name, r.topic])));
    expect(topics).toEqual({
      "Order confirmation": "orders/create",
      "Draft order invoice": "draft_orders/update",
      "Shipping confirmation": "fulfillments/create",
      "Order invoice": "orders/edited",
      "Order status link": "orders/link_sent",
      "Order edited": "orders/edited",
      "Order canceled": "orders/cancelled",
      "Order refund": "refunds/create",
      "Payment error": "checkouts/payment_failed",
      "Payment receipt": "orders/paid",
      "Pending payment succeeded": "orders/paid",
      "Pending payment failed": "orders/cancelled",
      "Payment reminder": "orders/payment_reminder",
      "Shipping update": "fulfillments/update",
      "Out for delivery": "fulfillments/update",
      "Delivered": "fulfillments/update",
      "Ready for pickup": "fulfillments/update",
      "Picked up": "fulfillments/update",
      "Out for local delivery": "fulfillments/update",
      "Local delivery delivered": "fulfillments/update",
      "Local delivery missed": "fulfillments/update",
      "Return received": "returns/receive",
      "Return request confirmation": "returns/request",
      "Return approved": "returns/approve",
      "Return declined": "returns/decline",
      "Return label": "shipping_labels/return_purchased",
      "Exchange created": "returns/approve",
      "New gift card": "gift_cards/create",
      "Gift card receipt": "gift_cards/receipt",
      "Store credit issued": "store_credit/credit",
      "Back in stock": "back_in_stock/notify",
      "Customer account invite": "customer_invites/create",
      "Customer account welcome": "customers/enable",
      "Customer password reset": null,
      "Email change confirmation": "customers/email_changed",
      "Marketing confirmation": "customers/marketing_confirmed",
      "Contact customer": "customers/contacted",
      "Add a payment method": null,
      "Update a payment method": "customer_payment_methods/update_requested",
      "Restore a payment method": null,
      "Abandoned checkout": "checkouts/abandoned",
    });
  });

  it("orders messages within Order processing and Order exceptions", () => {
    const rows = (title: string) => CUSTOMER_NOTIFICATION_GROUPS.find((g) => g.title === title)!.rows.map((r) => r.name);
    expect(rows("Order processing")).toEqual(["Order confirmation", "Draft order invoice", "Shipping confirmation", "Order invoice", "Order status link"]);
    expect(rows("Order exceptions")).toEqual(["Order edited", "Order canceled", "Order refund"]);
    expect(rows("Local delivery")).toEqual(["Out for local delivery", "Local delivery delivered", "Local delivery missed"]);
  });

  it("only names topics the engine sends emails for", () => {
    const source = engineSource("email/topics.ts");
    const engineTopics = [...listed(source, "EMAIL_TOPICS"), ...listed(source, "DISPATCHED_TOPICS"), ...listed(source, "TRIGGERED_TOPICS")];
    expect(engineTopics.length).toBeGreaterThan(5);
    expect(engineTopics).toContain("checkouts/payment_failed");
    for (const g of CUSTOMER_NOTIFICATION_GROUPS) for (const r of g.rows) if (r.topic !== null) expect(engineTopics).toContain(r.topic);
  });

  it("names every customer template in the engine's catalogue exactly once", () => {
    const handles = listed(engineSource("notifications/catalogue.ts"), "NOTIFICATION_HANDLES").filter((h) => !h.startsWith("staff_") && h !== "fulfillment_request_notification");
    const rows = CUSTOMER_NOTIFICATION_GROUPS.flatMap((g) => g.rows.map((r) => r.handle));
    expect(new Set(rows).size).toBe(rows.length);
    expect([...rows].sort()).toEqual([...handles].sort());
  });
});
