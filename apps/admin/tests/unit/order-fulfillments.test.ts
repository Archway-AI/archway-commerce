import { expect, test } from "vitest";
import { fulfillmentCards, fulfillmentTimeline, locationNames, remainingLines, shippingLocations, type FulfillmentLike } from "../../src/lib/order-fulfillments.ts";

const lines = [
  { id: "a", productTitle: "Tee", variantTitle: "Large", quantity: 3, fulfilledQuantity: 2 },
  { id: "b", productTitle: "Mug", variantTitle: "Default Title", quantity: 1, fulfilledQuantity: 1 },
  { id: "c", productTitle: "Cap", variantTitle: "", quantity: 2 },
];
const f = (over: Partial<FulfillmentLike>): FulfillmentLike => ({
  id: "f1", status: "success", shipmentStatus: null, created: "2026-12-07T15:00:00.000Z", cancelledAt: null, notifyCustomer: true, emailSent: true,
  tracking: { company: "Canada Post", number: "RN123", url: "https://track.example/RN123" }, lines: [{ orderLineId: "a", quantity: 2 }], ...over,
});

test("what is left to ship is what the order has less what shipped; a line with no shipments is wholly left", () => {
  expect(remainingLines(lines)).toEqual([
    { id: "a", title: "Tee", variantTitle: "Large", remaining: 1 },
    { id: "c", title: "Cap", variantTitle: "", remaining: 2 },
  ]);
});

test("numbers shipment cards by date and shows items, carrier and tracking link", () => {
  const cards = fulfillmentCards(1001, lines, [f({ id: "f2", created: "2026-12-08T15:00:00.000Z", tracking: { company: null, number: null, url: null }, lines: [{ orderLineId: "c", quantity: 1 }] }), f({})]);
  expect(cards.map((c) => c.name)).toEqual(["#1001-F1", "#1001-F2"]);
  expect(cards[0]).toMatchObject({ tracking: { company: "Canada Post", number: "RN123", url: "https://track.example/RN123" }, items: [{ title: "Tee", variantTitle: "Large", quantity: 2 }], notified: true, cancelled: false });
  expect(cards[1]).toMatchObject({ tracking: null, items: [{ title: "Cap", quantity: 1 }] });
});

test("a tracking link is shown only for http(s) addresses", () => {
  const [card] = fulfillmentCards(1, lines, [f({ tracking: { company: "X", number: "1", url: "javascript:alert(1)" } })]);
  expect(card?.tracking).toEqual({ company: "X", number: "1", url: null });
});

test("the timeline says what shipped, with whom and the tracking number, a cancellation, and customer notified only when the engine reports the email was sent", () => {
  const entries = fulfillmentTimeline(1001, lines, [f({}), f({ id: "f2", created: "2026-12-08T15:00:00.000Z", notifyCustomer: true, emailSent: false, tracking: { company: null, number: null, url: null }, cancelledAt: "2026-12-09T10:00:00.000Z", lines: [{ orderLineId: "c", quantity: 2 }] })]);
  // The box was ticked for the second shipment, but the engine did not say the email went: the timeline says nothing about the customer.
  expect(entries).toEqual([
    { at: "2026-12-07T15:00:00.000Z", label: "Fulfilled #1001-F1", detail: "2 × Tee (Large) · Canada Post RN123 · customer notified" },
    { at: "2026-12-08T15:00:00.000Z", label: "Fulfilled #1001-F2", detail: "2 × Cap" },
    { at: "2026-12-09T10:00:00.000Z", label: "Fulfillment #1001-F2 cancelled", detail: "2 × Cap" },
  ]);
});

const places = [
  { id: "L2", name: "Warehouse", active: true, isDefault: false },
  { id: "L1", name: "Shop location", active: true, isDefault: true },
  { id: "L3", name: "Closed depot", active: false, isDefault: false },
];

test("the places an order can ship from are the active locations, the default first", () => {
  expect(shippingLocations(places).map((l) => l.name)).toEqual(["Shop location", "Warehouse"]);
  expect(shippingLocations([])).toEqual([]);
});

test("a shipment card and its timeline entry name the location it left from, a closed one too", () => {
  const names = locationNames(places);
  const [card] = fulfillmentCards(1001, lines, [f({ locationId: "L3" })], names);
  expect(card?.location).toBe("Closed depot");
  const [entry] = fulfillmentTimeline(1001, lines, [f({ locationId: "L2" })], names);
  expect(entry?.detail).toBe("2 × Tee (Large) · from Warehouse · Canada Post RN123 · customer notified");
  // Without the location list (the engine did not answer) nothing is invented.
  expect(fulfillmentCards(1001, lines, [f({ locationId: "L2" })])[0]?.location).toBeNull();
});

test("a fulfilment the engine does not report an email for says nothing about telling the customer", () => {
  const bare = f({});
  delete bare.emailSent;
  const [entry] = fulfillmentTimeline(1001, lines, [bare]);
  expect(entry?.detail).toBe("2 × Tee (Large) · Canada Post RN123");
  expect(entry?.detail).not.toMatch(/notified/);
});

test("a shipment card says the shipment email was requested until the engine reports it sent", () => {
  const [asked] = fulfillmentCards(1001, lines, [f({ emailSent: false })]);
  expect(asked).toMatchObject({ notified: false, emailRequested: true });
  expect(fulfillmentCards(1001, lines, [f({})])[0]).toMatchObject({ notified: true, emailRequested: false });
  expect(fulfillmentCards(1001, lines, [f({ notifyCustomer: false, emailSent: false })])[0]).toMatchObject({ emailRequested: false });
});
