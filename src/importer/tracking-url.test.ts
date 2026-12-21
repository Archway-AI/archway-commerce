// An imported fulfillment's tracking URL becomes a link in the admin's order page: it takes what the fulfillment API takes, an http or https URL.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WriteError } from "../admin/input.ts";
import type { fulfillments } from "../db/schema.ts";
import { fulfillmentView } from "../orders/views.ts";
import { orderImportInput } from "./input.ts";

type FulfillmentRow = typeof fulfillments.$inferSelect;

const order = (trackingUrl: unknown) => orderImportInput({
  sourceIdentifier: "s1", currency: "USD", processedAt: "2026-01-01T00:00:00Z", financialStatus: "PAID",
  lineItems: [{ title: "Item", quantity: 1, priceMinor: 100 }], totalMinor: 100,
  fulfillments: [{ sourceId: "f1", trackingNumber: "1Z999", trackingUrl, lineItems: [{ lineIndex: 0, quantity: 1 }] }],
});

test("an imported tracking URL may be an http or https URL, empty or absent", () => {
  for (const url of ["https://www.ups.com/track?tracknum=1Z999", "http://carrier.example/t/1Z999"]) {
    assert.equal(order(url).fulfillments![0].trackingUrl, url);
  }
  assert.equal(order(null).fulfillments![0].trackingUrl, null);
  assert.equal(order("").fulfillments![0].trackingUrl, "");
});

test("an imported tracking URL of another scheme is refused", () => {
  for (const url of ["javascript:alert(document.domain)", "data:text/html,<script>alert(1)</script>", "mailto:a@example.com", "/track/1Z999"]) {
    assert.throws(() => order(url), (e) => e instanceof WriteError && e.status === 400, url);
  }
});

test("a stored tracking URL of another scheme is not handed to the admin as a link", () => {
  const row = (url: string) => ({ id: "f", legacyId: 1n, orderId: "o", fulfillmentOrderId: null, locationId: "l", status: "success", shipmentStatus: null, provider: null, providerRef: null,
    notifyCustomer: false, trackingCompany: "UPS", trackingNumber: "1Z999", trackingUrl: url, createdAt: new Date(0), updatedAt: new Date(0), cancelledAt: null, version: 1 }) as unknown as FulfillmentRow;
  assert.equal(fulfillmentView(row("javascript:alert(document.domain)")).tracking.url, null);
  assert.equal(fulfillmentView(row("https://www.ups.com/track?tracknum=1Z999")).tracking.url, "https://www.ups.com/track?tracknum=1Z999");
});
