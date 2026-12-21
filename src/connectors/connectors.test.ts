// Runs the contract kit over every stub adapter, and the shared transport rules over the ports other lanes made.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ga4Adapter, metaAdapter, segmentAdapter, tiktokAdapter } from "../serverevents/adapters.ts";
import type { ServerEvent, ServerEventsAdapter } from "../serverevents/port.ts";
import { stubTaxStatus } from "../tax/status.ts";
import { fulfilmentContract, marketingContract, notificationContract, recordingTransport, supportContract } from "./contract.ts";
import type { Make } from "./contract.ts";
import { gorgiasStub, klaviyoStub, shipBobStub, slackStub } from "./stubs.ts";
import type { Transport } from "./stubs.ts";

const harness = <P>(build: (t: Transport | undefined) => P, secrets: string[], answer?: Parameters<typeof recordingTransport>[0]): Make<P> => (opts) => {
  const rec = recordingTransport(answer);
  return { port: build(opts?.defaultTransport ? undefined : rec.transport), requests: rec.requests, failNext: rec.failNext, secrets };
};

const SHIPBOB = { token: "sb-secret-token", channelId: "1234" };
fulfilmentContract("ShipBob stub", harness((t) => shipBobStub(SHIPBOB, t), [SHIPBOB.token], (r) => (r.url.endsWith("/order") ? { id: 98765 } : { status: "Completed", shipments: [{ tracking: { tracking_number: "1Z999" } }] })));
const KLAVIYO = { apiKey: "pk_klaviyo_secret", listId: "LIST1" };
marketingContract("Klaviyo stub", harness((t) => klaviyoStub(KLAVIYO, t), [KLAVIYO.apiKey]));
const GORGIAS = { domain: "mockshop", email: "agent@example.com", apiKey: "gorgias-secret-key" };
supportContract("Gorgias stub", harness((t) => gorgiasStub(GORGIAS, t), [GORGIAS.apiKey], () => ({ id: 4242 })));
const SLACK = { webhookUrl: "https://hooks.slack.com/services/T000/B000/secretsecret" };
notificationContract("Slack stub", harness((t) => slackStub(SLACK, t), ["secretsecret"]));

describe("the stubs build the requests their vendors document", () => {
  test("ShipBob: POST /2.0/order with the channel header, an idempotency key and DTC lines", async () => {
    const rec = recordingTransport(() => ({ id: 7 }));
    const port = shipBobStub(SHIPBOB, rec.transport);
    const res = await port.submitOrder({ reference: "r1", number: "#1", currency: "CAD", recipient: { name: "A", address1: "1 St", city: "T", region: "ON", postalCode: "M5V", countryCode: "CA" }, lines: [{ sku: "S", quantity: 1, unitPriceMinor: 1250 }] }, "k1");
    assert.deepEqual(res, { ok: true, externalId: "7" });
    const [r] = rec.requests;
    assert.equal(r.url, "https://api.shipbob.com/2.0/order");
    assert.equal(r.headers.shipbob_channel_id, "1234");
    assert.equal(r.headers["idempotency-key"], "k1");
    const body = r.body as any;
    assert.equal(body.type, "DTC");
    assert.equal(body.products[0].unit_price, 12.5);
    assert.equal(body.recipient.address.zip_code, "M5V");
  });

  test("Klaviyo: an event is a JSON:API event with the metric, the profile and a unique id; consent goes to the subscription jobs", async () => {
    const rec = recordingTransport();
    const port = klaviyoStub(KLAVIYO, rec.transport);
    await port.trackEvent({ eventId: "e1", name: "Placed Order", email: "a@example.com", occurredAt: new Date("2026-01-01T00:00:00Z"), valueMinor: 999, currency: "CAD" });
    await port.syncConsent({ email: "a@example.com", state: "subscribed", source: "checkout", at: new Date("2026-01-01T00:00:00Z") });
    await port.syncConsent({ email: "a@example.com", state: "unsubscribed", source: "footer", at: new Date() });
    const [event, sub, unsub] = rec.requests;
    assert.equal(event.url, "https://a.klaviyo.com/api/events");
    assert.match(event.headers.authorization, /^Klaviyo-API-Key /);
    assert.ok(event.headers.revision);
    const attrs = (event.body as any).data.attributes;
    assert.equal(attrs.unique_id, "e1");
    assert.equal(attrs.value, 9.99);
    assert.equal(attrs.metric.data.attributes.name, "Placed Order");
    assert.match(sub.url, /profile-subscription-bulk-create-jobs$/);
    assert.match(unsub.url, /profile-subscription-bulk-delete-jobs$/);
  });

  test("Klaviyo: subscribing without a list is refused", async () => {
    const port = klaviyoStub({ apiKey: "k" }, recordingTransport().transport);
    const r = await port.syncConsent({ email: "a@example.com", state: "subscribed", source: "x", at: new Date() });
    assert.equal(r.ok, false);
  });

  test("Gorgias: a ticket is posted to the shop's own domain with basic auth", async () => {
    const rec = recordingTransport(() => ({ id: 5 }));
    await gorgiasStub(GORGIAS, rec.transport).createTicket({ reference: "c", email: "a@example.com", subject: "s", body: "b" });
    assert.equal(rec.requests[0].url, "https://mockshop.gorgias.com/api/tickets");
    assert.match(rec.requests[0].headers.authorization, /^Basic /);
  });

  test("Slack: only a Slack webhook address is accepted", async () => {
    const rec = recordingTransport();
    const r = await slackStub({ webhookUrl: "https://evil.example.com/hook" }, rec.transport).notify({ id: "1", title: "t", text: "x", level: "info" });
    assert.equal(r.ok, false);
    assert.equal(rec.requests.length, 0);
  });
});

describe("the ports other lanes made keep the same transport rules", () => {
  const event: ServerEvent = { eventId: "purchase_1", name: "purchase", occurredAt: new Date("2026-01-01T00:00:00Z"), orderId: "1", currency: "CAD", amountMinor: 1000 };
  const adapters: [string, (t?: any) => ServerEventsAdapter][] = [
    ["ga4", (t) => ga4Adapter({ measurementId: "G-X", apiSecret: "s" }, t)], ["meta", (t) => metaAdapter({ pixelId: "1", accessToken: "t" }, t)],
    ["tiktok", (t) => tiktokAdapter({ pixelCode: "p", accessToken: "t" }, t)], ["segment", (t) => segmentAdapter({ writeKey: "w" }, t)],
  ];
  for (const [name, make] of adapters) {
    test(`${name}: ok on 2xx, retryable on 5xx and 429, permanent on 4xx, and sends nothing by default`, async () => {
      assert.deepEqual(await make().send(event), { ok: true });
      for (const [status, retryable] of [[503, true], [429, true], [400, false]] as const) {
        const r = await make(async () => ({ status })).send(event);
        assert.deepEqual(r, { ok: false, error: `HTTP ${status}`, retryable });
      }
      const thrown = await make(async () => { throw new Error("boom"); }).send(event);
      assert.equal((thrown as { retryable: boolean }).retryable, true);
    });
  }
  test("tax: the status port answers what it is given", async () => {
    assert.deepEqual(await stubTaxStatus({ configured: false }).read(), { configured: false });
  });
});
