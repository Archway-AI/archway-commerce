// The contract-test kit: the checks every adapter of a connector port must pass, written once. A test file hands each kit function a factory that
// builds the adapter on a recording transport; the same call later checks a real adapter on a fake transport. The kit uses node:test, so it is
// imported by test files only.
//
//   every port        a valid call makes the vendor's request and answers ok; bad input is refused before any request; a 5xx, a 429 and a thrown
//                     error are retryable and any other 4xx is not; secrets travel in headers or the URL only, never in a body; with no transport
//                     given nothing is sent and the call still answers ok
//   idempotent ports  the same key or reference twice makes one request and answers the same thing
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ConnectorRequest, Transport } from "./stubs.ts";
import type { ConnectorResult, FulfilmentOrder, FulfilmentPort, MarketingPort, NotificationPort, SupportPort } from "./ports.ts";

export type Harness<P> = {
  port: P;
  /** What the transport saw, in order. */
  requests: ConnectorRequest[];
  /** The next transport call answers this status (or throws, when `"throw"`). */
  failNext: (status: number | "throw") => void;
  /** Strings that must never appear in a request body (the adapter's credentials). */
  secrets: string[];
};
/** Builds an adapter on a recording transport; with `defaultTransport` it is built without one, which must send nothing. */
export type Make<P> = (opts?: { defaultTransport?: boolean }) => Harness<P>;

/** A transport that records, answers 200 with `body`, and can be told to fail the next call. */
export function recordingTransport(answer: (request: ConnectorRequest) => unknown = () => undefined) {
  const requests: ConnectorRequest[] = [];
  let next: number | "throw" | undefined;
  const transport: Transport = async (request) => {
    requests.push(request);
    const planned = next;
    next = undefined;
    if (planned === "throw") throw new Error("socket hang up");
    if (planned !== undefined) return { status: planned };
    return { status: 200, body: answer(request) };
  };
  return { transport, requests, failNext: (s: number | "throw") => { next = s; } };
}

const asOk = (r: ConnectorResult<any>) => { assert.equal(r.ok, true, JSON.stringify(r)); return r as Extract<typeof r, { ok: true }>; };
const asError = (r: ConnectorResult<any>) => { assert.equal(r.ok, false, JSON.stringify(r)); return r as Extract<typeof r, { ok: false }>; };

/** What every port shares, given one valid call and one invalid call. */
function common<P>(make: Make<P>, valid: (p: P) => Promise<ConnectorResult<any>>, invalid: (p: P) => Promise<ConnectorResult<any>>, differ?: (p: P) => Promise<ConnectorResult<any>>) {
  test("a valid call makes one request and answers ok", async () => {
    const h = make();
    asOk(await valid(h.port));
    assert.equal(h.requests.length, 1);
    assert.match(h.requests[0].url, /^https:\/\//, "vendors are called over https");
  });
  test("bad input is refused before anything is sent", async () => {
    const h = make();
    const r = asError(await invalid(h.port));
    assert.equal(r.retryable, false);
    assert.equal(h.requests.length, 0);
  });
  test("a 5xx, a 429 and a thrown error can be retried; another 4xx cannot", async () => {
    for (const [fail, retryable] of [[503, true], [500, true], [429, true], ["throw", true], [400, false], [401, false], [404, false], [422, false]] as const) {
      const h = make();
      h.failNext(fail);
      const r = asError(await valid(h.port));
      assert.equal(r.retryable, retryable, `${fail}`);
      assert.ok(r.error.length > 0);
    }
  });
  test("a failed call is not remembered: the retry is sent", async () => {
    const h = make();
    h.failNext(503);
    asError(await valid(h.port));
    asOk(await valid(h.port));
    assert.equal(h.requests.length, 2);
  });
  test("credentials are not in any body", async () => {
    const h = make();
    await valid(h.port);
    for (const r of h.requests) for (const secret of h.secrets) assert.equal(JSON.stringify(r.body ?? null).includes(secret), false, "a secret is in a body");
  });
  test("with no transport given, nothing is sent and the call still answers ok", async () => {
    const h = make({ defaultTransport: true });
    asOk(await valid(h.port));
  });
  if (differ) {
    test("a repeat of the same call is sent once and answers the same", async () => {
      const h = make();
      const a = await differ(h.port);
      const b = await differ(h.port);
      assert.deepEqual(b, a);
      assert.equal(h.requests.length, 1);
    });
  }
}

const order: FulfilmentOrder = {
  reference: "ord-1001", number: "#1001", currency: "CAD", recipient: { name: "Ada Lovelace", address1: "1 Main St", city: "Toronto", region: "ON", postalCode: "M5V 1A1", countryCode: "CA", email: "ada@example.com" },
  lines: [{ sku: "SKU-1", quantity: 2, title: "Hat", unitPriceMinor: 2500 }],
};

export function fulfilmentContract(label: string, make: Make<FulfilmentPort>) {
  describe(`fulfilment port: ${label}`, () => {
    common(make, (p) => p.submitOrder(order, "key-1"), (p) => p.submitOrder({ ...order, lines: [] }, "key-2"), (p) => p.submitOrder(order, "key-same"));
    test("an order with no address is refused", async () => {
      const h = make();
      asError(await h.port.submitOrder({ ...order, recipient: { ...order.recipient, address1: "" } }, "k"));
      assert.equal(h.requests.length, 0);
    });
    test("an order's id comes back and cancels and reads by that id", async () => {
      const h = make();
      const { externalId } = asOk(await h.port.submitOrder(order, "key-3")) as { externalId: string };
      assert.ok(externalId);
      asOk(await h.port.cancelOrder(externalId, "key-4"));
      const st = asOk(await h.port.status(externalId)) as { status: string };
      assert.ok(["pending", "processing", "fulfilled", "cancelled", "exception"].includes(st.status));
      asError(await h.port.cancelOrder("", "key-5"));
    });
  });
}

export function marketingContract(label: string, make: Make<MarketingPort>) {
  const event = { eventId: "evt-1", name: "Placed Order", email: "ada@example.com", occurredAt: new Date("2026-12-01T10:00:00Z"), valueMinor: 5000, currency: "CAD" };
  describe(`marketing port: ${label}`, () => {
    common(make, (p) => p.trackEvent(event), (p) => p.trackEvent({ ...event, email: "not-an-email" }), (p) => p.trackEvent(event));
    test("consent is sent for a subscribe and an unsubscribe, and refused without an email", async () => {
      const h = make();
      asOk(await h.port.syncConsent({ email: "ada@example.com", state: "subscribed", source: "checkout", at: new Date() }));
      asOk(await h.port.syncConsent({ email: "ada@example.com", state: "unsubscribed", source: "footer", at: new Date() }));
      assert.equal(h.requests.length, 2);
      asError(await h.port.syncConsent({ email: "", state: "subscribed", source: "x", at: new Date() }));
    });
  });
}

export function supportContract(label: string, make: Make<SupportPort>) {
  const ticket = { reference: "case-1", email: "ada@example.com", subject: "Where is my order?", body: "It has been a week.", orderNumber: "#1001" };
  describe(`support port: ${label}`, () => {
    common(make, (p) => p.createTicket(ticket), (p) => p.createTicket({ ...ticket, subject: "" }), (p) => p.createTicket(ticket));
    test("a ticket answers its external id", async () => {
      const h = make();
      assert.ok((asOk(await h.port.createTicket(ticket)) as { externalId: string }).externalId);
    });
  });
}

export function notificationContract(label: string, make: Make<NotificationPort>) {
  const notice = { id: "n-1", title: "A refund needs a person", text: "Order #1001: 120.00 CAD", level: "warning" as const, link: "https://admin.example.com/approvals/1" };
  describe(`notification port: ${label}`, () => {
    common(make, (p) => p.notify(notice), (p) => p.notify({ ...notice, text: "" }), (p) => p.notify(notice));
  });
}
