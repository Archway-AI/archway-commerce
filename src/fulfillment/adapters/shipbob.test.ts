import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, test } from "node:test";
import { mailingAddress } from "../../orders/address.ts";
import { fulfillmentContract } from "../contract.ts";
import { FulfillmentPortError } from "../port.ts";
import type { FulfillmentPort, ShipmentRequest } from "../port.ts";
import { settingsFromEnv } from "../../shop/settings.ts";
import type { ShopSettings } from "../../shop/settings.ts";
import { fulfillmentPortsFromSettings } from "../shop-ports.ts";
import { parseShipBobWebhook, SHIPBOB_HOSTS, ShipBobFulfillmentProvider, shipBobBaseUrl, shipBobShipment, verifyShipBobWebhook } from "./shipbob.ts";

const TOKEN = "sb_test_token_SECRET_9f8e7d";

type Order = { id: number; reference_id: string; order_number: string; status: string; shipments: Record<string, unknown>[]; body: Record<string, unknown> };
type Seen = { method: string; url: string; auth: string | undefined; channel: string | undefined; body: unknown };

/** A ShipBob API 1.0 stand-in: orders keyed by id, `reference_id` unique (422 on a repeat), cancel refused once shipped. */
async function shipBobMock() {
  const orders = new Map<number, Order>();
  const seen: Seen[] = [];
  let next = 7000;
  let fail: { status: number; body: string } | null = null;
  let hang = false;
  let duplicateStatus = 422;
  let cancelReply: { status: number; body: unknown } | null = null; // a cancel answer that changes nothing, as ShipBob gives for a partial failure
  let referenceListed = true; // false: ShipBob's ReferenceIds search does not list a reference it has (yet)
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, channel: req.headers.shipbob_channel_id as string | undefined, body });
    if (hang) return; // never answers: the client's timeout has to end it
    const send = (status: number, payload: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(payload === undefined ? "" : JSON.stringify(payload)); };
    if (fail) { res.writeHead(fail.status, { "content-type": "application/json" }); res.end(fail.body); return; }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { message: "Authorization has been denied for this request." });
    const url = new URL(req.url!, "http://mock");
    const view = (o: Order) => ({ id: o.id, reference_id: o.reference_id, order_number: o.order_number, status: o.status, shipments: o.shipments });
    if (req.method === "POST" && url.pathname === "/1.0/order") {
      if ([...orders.values()].some((o) => o.reference_id === body.reference_id)) return send(duplicateStatus, { reference_id: [`Order with reference_id ${body.reference_id} already exists`] });
      const id = ++next;
      const order: Order = { id, reference_id: body.reference_id, order_number: body.order_number, status: "Processing", shipments: [{ id: id * 10, order_id: id, status: "Processing", tracking: null }], body };
      orders.set(id, order);
      return send(201, view(order));
    }
    if (req.method === "GET" && url.pathname === "/1.0/order") {
      const refs = (url.searchParams.get("ReferenceIds") ?? "").split(",");
      return send(200, referenceListed ? [...orders.values()].filter((o) => refs.includes(o.reference_id)).map(view) : []);
    }
    const one = /^\/1\.0\/order\/(\d+)(\/cancel)?$/.exec(url.pathname);
    const order = one ? orders.get(Number(one[1])) : undefined;
    if (one && !order) return send(404, { message: "Order not found" });
    if (order && req.method === "GET" && !one![2]) return send(200, view(order));
    if (order && req.method === "POST" && one![2]) {
      if (cancelReply) return send(cancelReply.status, cancelReply.body);
      if (order.status === "Completed" || order.status === "Fulfilled") return send(422, { message: "Order cannot be cancelled because it has already shipped" });
      if (order.status === "Cancelled") return send(422, { message: "Order is already cancelled" });
      order.status = "Cancelled";
      order.shipments = order.shipments.map((s) => ({ ...s, status: "Cancelled" }));
      return send(200, { order_id: order.id, reference_id: order.reference_id, canceled_shipment_results: order.shipments.map((s) => ({ shipment_id: s.id, action: "Cancel", is_success: true })) });
    }
    send(404, { message: "no route" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url, orders, seen,
    set fail(v: { status: number; body: string } | null) { fail = v; },
    set hang(v: boolean) { hang = v; },
    set duplicateStatus(v: number) { duplicateStatus = v; },
    set cancelReply(v: { status: number; body: unknown } | null) { cancelReply = v; },
    set referenceListed(v: boolean) { referenceListed = v; },
    /** The warehouse ships it: the order completes with UPS tracking. */
    ship(ref: string) {
      const o = orders.get(Number(ref))!;
      o.status = "Completed";
      o.shipments = [{ id: o.id * 10, order_id: o.id, status: "Completed", tracking: { carrier: "UPS", tracking_number: "1Z999AA10123456784", tracking_url: "https://ups.example/x", shipping_date: "2026-12-18T10:00:00Z" } }];
    },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

const contractMock = await shipBobMock();
const mocks = [contractMock];
after(async () => { for (const m of mocks) await m.close(); });
const fresh = async () => { const m = await shipBobMock(); mocks.push(m); return m; };

fulfillmentContract("shipbob", () => new ShipBobFulfillmentProvider({ token: TOKEN, channelId: 42, baseUrl: contractMock.url }), (_port: FulfillmentPort, ref: string) => contractMock.ship(ref));

const request = (reference: string, extra: Partial<ShipmentRequest> = {}): ShipmentRequest => ({
  reference, orderNumber: 1042, shipTo: mailingAddress({ name: "Ada Lovelace", address1: "1 Main St", city: "Toronto", provinceCode: "ON", zip: "M5V 1A1", countryCode: "CA", phone: "+14165550100" }),
  lines: [{ sku: "TEE-S", title: "Tee", variantTitle: "Small", quantity: 2 }], ...extra,
});
const code = (c: string) => (e: unknown) => e instanceof FulfillmentPortError && e.code === c;
const noSecret = (e: unknown) => e instanceof Error && !e.message.includes(TOKEN) && !String(e.stack).includes(TOKEN);

describe("ShipBob adapter over HTTP", () => {
  test("sends the order ShipBob expects: bearer token, channel, reference_id, recipient and products", async () => {
    const m = await fresh();
    const port = new ShipBobFulfillmentProvider({ token: TOKEN, channelId: 42, baseUrl: m.url });
    const s = await port.createShipment(request("ful_a"));
    assert.equal(s.status, "open");
    const post = m.seen.find((x) => x.method === "POST")!;
    assert.equal(post.auth, `Bearer ${TOKEN}`);
    assert.equal(post.channel, "42");
    const body = post.body as Record<string, any>;
    assert.equal(body.reference_id, "ful_a");
    assert.equal(body.order_number, "1042");
    assert.deepEqual(body.recipient, { name: "Ada Lovelace", phone_number: "+14165550100", address: { address1: "1 Main St", address2: null, company_name: null, city: "Toronto", state: "ON", country: "CA", zip_code: "M5V 1A1" } });
    assert.deepEqual(body.products, [{ reference_id: "TEE-S", sku: "TEE-S", name: "Tee - Small", quantity: 2 }]);
  });

  test("refuses bad lines and a missing address or SKU before calling ShipBob", async () => {
    const m = await fresh();
    const port = new ShipBobFulfillmentProvider({ token: TOKEN, baseUrl: m.url });
    const line = { sku: "TEE-S", title: "Tee", variantTitle: "Small", quantity: 1 };
    for (const bad of [
      request("r", { lines: [] }), request("r", { lines: [{ ...line, quantity: 0 }] }), request("r", { lines: [{ ...line, quantity: 1.5 }] }),
      request("r", { lines: [{ ...line, sku: null }] }), request("r", { lines: [{ ...line, title: "" }] }), request("r", { shipTo: null }),
    ]) await assert.rejects(port.createShipment(bad), code("rejected"));
    assert.equal(m.seen.length, 0);
  });

  for (const status of [409, 422]) {
    test(`a ${status} for a known reference_id returns the order ShipBob already has, never a second one`, async () => {
      const m = await fresh();
      m.duplicateStatus = status;
      const port = new ShipBobFulfillmentProvider({ token: TOKEN, baseUrl: m.url });
      const a = await port.createShipment(request("ful_dup"));
      const b = await port.createShipment(request("ful_dup"));
      assert.equal(b.ref, a.ref);
      assert.equal(m.orders.size, 1);
      assert.ok(m.seen.some((x) => x.method === "GET" && x.url === "/1.0/order?ReferenceIds=ful_dup"));
    });
  }

  test("a duplicate reference_id that ShipBob does not list yet is unavailable (retry), never rejected", async () => {
    const m = await fresh();
    const port = new ShipBobFulfillmentProvider({ token: TOKEN, baseUrl: m.url });
    await port.createShipment(request("ful_lag"));
    m.referenceListed = false;
    await assert.rejects(port.createShipment(request("ful_lag")), code("unavailable"));
    assert.equal(m.orders.size, 1);
  });

  test("a 422 that is not about the reference is rejected, with no lookup", async () => {
    const m = await fresh();
    m.fail = { status: 422, body: JSON.stringify({ "recipient.address.zip_code": ["invalid"] }) };
    await assert.rejects(new ShipBobFulfillmentProvider({ token: TOKEN, baseUrl: m.url }).createShipment(request("ful_bad")), code("rejected"));
    assert.equal(m.seen.length, 1);
  });

  for (const [status, expected] of [[400, "rejected"], [401, "rejected"], [403, "rejected"], [429, "unavailable"], [500, "unavailable"], [503, "unavailable"]] as const) {
    test(`HTTP ${status} is ${expected}, and the token stays out of the error`, async () => {
      const m = await fresh();
      m.fail = { status, body: JSON.stringify({ message: `echo Bearer ${TOKEN}` }) };
      const port = new ShipBobFulfillmentProvider({ token: TOKEN, baseUrl: m.url });
      await assert.rejects(port.createShipment(request("ful_err")), (e) => code(expected)(e) && noSecret(e));
      await assert.rejects(port.getShipment("7001"), (e) => code(expected)(e) && noSecret(e));
    });
  }

  test("a ShipBob that does not answer in time is unavailable", async () => {
    const m = await fresh();
    m.hang = true;
    const port = new ShipBobFulfillmentProvider({ token: TOKEN, baseUrl: m.url, timeoutMs: 100 });
    await assert.rejects(port.createShipment(request("ful_slow")), (e) => code("unavailable")(e) && noSecret(e) && /within 100 ms/.test((e as Error).message));
  });

  test("a ShipBob that cannot be reached is unavailable", async () => {
    const m = await fresh();
    await m.close();
    await assert.rejects(new ShipBobFulfillmentProvider({ token: TOKEN, baseUrl: m.url }).getShipment("1"), code("unavailable"));
  });

  test("the token is required", () => {
    assert.throws(() => new ShipBobFulfillmentProvider({ token: "  " }));
  });

  test("a shipped order reads as success, in transit, with Shopify's carrier name and page", async () => {
    const m = await fresh();
    const port = new ShipBobFulfillmentProvider({ token: TOKEN, baseUrl: m.url });
    const s = await port.createShipment(request("ful_ship"));
    m.ship(s.ref);
    assert.deepEqual(await port.getShipment(s.ref), {
      ref: s.ref, status: "success", shipmentStatus: "in_transit",
      tracking: { company: "UPS", number: "1Z999AA10123456784", url: "https://www.ups.com/track?loc=en_US&tracknum=1Z999AA10123456784" },
    });
  });

  test("ShipBob's states map onto Shopify's fulfilment states", () => {
    const sh = (status: string, extra: Record<string, unknown> = {}) => ({ id: 1, status, tracking: { carrier: "USPS", tracking_number: "9400111899223197428490" }, ...extra });
    assert.equal(shipBobShipment({ id: 1, status: "Processing", shipments: [{ id: 1, status: "Processing" }] }).status, "open");
    assert.equal(shipBobShipment({ id: 1, status: "Processing", shipments: [{ id: 1, status: "OnHold" }] }).status, "open");
    assert.equal(shipBobShipment({ id: 1, status: "ImportReview", shipments: [] }).status, "pending");
    assert.equal(shipBobShipment({ id: 1, status: "Cancelled", shipments: [] }).status, "cancelled");
    assert.equal(shipBobShipment({ id: 1, status: "Exception", shipments: [{ id: 1, status: "Exception" }] }).status, "failure");
    assert.deepEqual(shipBobShipment({ id: 1, status: "Processing", shipments: [sh("LabeledCreated")] }), {
      ref: "1", status: "success", shipmentStatus: "label_purchased",
      tracking: { company: "USPS", number: "9400111899223197428490", url: "https://tools.usps.com/go/TrackConfirmAction?tLabels=9400111899223197428490" },
    });
    assert.equal(shipBobShipment({ id: 1, status: "Completed", shipments: [sh("Completed", { delivery_date: "2026-12-18T12:00:00Z" })] }).shipmentStatus, "delivered");
    const unknown = shipBobShipment({ id: 1, status: "Completed", shipments: [{ id: 1, status: "Completed", tracking: { carrier: "Pigeon Post", tracking_number: "PP1", tracking_url: "https://pigeon.example/PP1" } }] });
    assert.deepEqual(unknown.tracking, { company: "Pigeon Post", number: "PP1", url: "https://pigeon.example/PP1" });
  });

  test("cancelling an order ShipBob has already cancelled returns it; a stranger is not_found", async () => {
    const m = await fresh();
    const port = new ShipBobFulfillmentProvider({ token: TOKEN, baseUrl: m.url });
    const s = await port.createShipment(request("ful_cx"));
    assert.equal((await port.cancelShipment(s.ref)).status, "cancelled");
    assert.equal((await port.cancelShipment(s.ref)).status, "cancelled");
    await assert.rejects(port.cancelShipment("999999"), code("not_found"));
    assert.ok(m.seen.some((x) => x.url === `/1.0/order/${s.ref}/cancel`));
  });

  test("a 200 cancel whose shipment failed as already shipped, on an order still Completed, is shipped", async () => {
    const m = await fresh();
    const port = new ShipBobFulfillmentProvider({ token: TOKEN, baseUrl: m.url });
    const s = await port.createShipment(request("ful_cx_shipped"));
    m.ship(s.ref);
    m.cancelReply = { status: 200, body: { order_id: Number(s.ref), canceled_shipment_results: [{ shipment_id: Number(s.ref) * 10, action: "Cancel", is_success: false, reason: "already shipped" }] } };
    await assert.rejects(port.cancelShipment(s.ref), code("shipped"));
    assert.equal(m.orders.get(Number(s.ref))!.status, "Completed");
  });

  test("a 200 cancel with a shipment that failed for another reason is rejected, not cancelled", async () => {
    const m = await fresh();
    const port = new ShipBobFulfillmentProvider({ token: TOKEN, baseUrl: m.url });
    const s = await port.createShipment(request("ful_cx_partial"));
    m.cancelReply = { status: 200, body: { order_id: Number(s.ref), canceled_shipment_results: [{ shipment_id: Number(s.ref) * 10, action: "Cancel", is_success: false, reason: "Shipment is being picked" }] } };
    await assert.rejects(port.cancelShipment(s.ref), (e) => code("rejected")(e) && /being picked/.test((e as Error).message));
    m.cancelReply = { status: 200, body: { order_id: Number(s.ref), canceled_shipment_results: [{ shipment_id: Number(s.ref) * 10, is_success: false }] } };
    await assert.rejects(port.cancelShipment(s.ref), (e) => code("rejected")(e) && /did not cancel all shipments/.test((e as Error).message));
  });

  test("a 200 cancel that reports nothing, on an order still open, is never read as cancelled", async () => {
    const m = await fresh();
    const port = new ShipBobFulfillmentProvider({ token: TOKEN, baseUrl: m.url });
    const s = await port.createShipment(request("ful_cx_silent"));
    m.cancelReply = { status: 200, body: { order_id: Number(s.ref) } };
    await assert.rejects(port.cancelShipment(s.ref), code("unavailable"));
    assert.equal((await port.getShipment(s.ref))!.status, "open");
  });
});

describe("ShipBob webhooks", () => {
  const SECRET = "shipbob_webhook_secret";
  const shipped = {
    topic: "order.shipped", id: 7001, reference_id: "ful_1", order_number: "1042", status: "Completed",
    shipments: [{ id: 70010, order_id: 7001, status: "Completed", tracking: { carrier: "FedEx", tracking_number: "123456789012", shipping_date: "2026-12-18T10:00:00Z" } }],
  };
  const raw = JSON.stringify(shipped);
  const hmac = (body: string, secret = SECRET) => createHmac("sha256", secret).update(body).digest();

  test("a body signed with the secret is ShipBob's, as hex, base64 or sha256=", () => {
    assert.equal(verifyShipBobWebhook(raw, { "shipbob-signature": hmac(raw).toString("hex") }, SECRET), true);
    assert.equal(verifyShipBobWebhook(raw, { "Shipbob-Signature": hmac(raw).toString("base64") }, SECRET), true);
    assert.equal(verifyShipBobWebhook(new TextEncoder().encode(raw), { "shipbob-signature": `sha256=${hmac(raw).toString("hex")}` }, SECRET), true);
  });

  test("a tampered body, a wrong secret, a missing or malformed signature are not", () => {
    const sig = hmac(raw).toString("hex");
    assert.equal(verifyShipBobWebhook(raw.replace("ful_1", "ful_2"), { "shipbob-signature": sig }, SECRET), false);
    assert.equal(verifyShipBobWebhook(raw, { "shipbob-signature": hmac(raw, "other").toString("hex") }, SECRET), false);
    assert.equal(verifyShipBobWebhook(raw, {}, SECRET), false);
    assert.equal(verifyShipBobWebhook(raw, { "shipbob-signature": "not-a-signature!" }, SECRET), false);
    assert.equal(verifyShipBobWebhook(raw, { "shipbob-signature": sig.slice(0, 40) }, SECRET), false);
    assert.equal(verifyShipBobWebhook(raw, { "shipbob-signature": sig }, ""), false);
  });

  test("the Standard Webhooks form is checked with its id and timestamp, and a stale one is refused", () => {
    const key = Buffer.from("standard-webhooks-key-0123456789");
    const secret = `whsec_${key.toString("base64")}`;
    const now = Date.UTC(2026, 11, 18, 12);
    const ts = String(now / 1000);
    const sig = createHmac("sha256", key).update(`msg_1.${ts}.${raw}`).digest("base64");
    const headers = { "webhook-id": "msg_1", "webhook-timestamp": ts, "webhook-signature": `v1,${sig}` };
    assert.equal(verifyShipBobWebhook(raw, headers, secret, { now }), true);
    assert.equal(verifyShipBobWebhook(raw, { ...headers, "webhook-id": "msg_2" }, secret, { now }), false);
    assert.equal(verifyShipBobWebhook(raw, headers, secret, { now: now + 10 * 60_000 }), false);
  });

  test("order.shipped is an in-transit event per shipment, with the carrier's tracking", () => {
    const parsed = parseShipBobWebhook(shipped)!;
    assert.equal(parsed.topic, "order.shipped");
    assert.equal(parsed.referenceId, "ful_1");
    assert.equal(parsed.providerRef, "7001");
    assert.deepEqual(parsed.tracking, { company: "FedEx", number: "123456789012", url: "https://www.fedex.com/fedextrack/?trknbr=123456789012" });
    assert.equal(parsed.events.length, 1);
    assert.equal(parsed.events[0].status, "in_transit");
    assert.equal(parsed.events[0].externalId, "shipbob:70010:in_transit");
    assert.equal(parsed.events[0].happenedAt?.toISOString(), "2026-12-18T10:00:00.000Z");
    assert.deepEqual(parseShipBobWebhook(shipped), parsed, "the same delivery parses to the same ids");
  });

  test("whsec_ with an empty or non-base64 key fails closed, even against a signature made with the empty key", () => {
    const now = Date.UTC(2026, 11, 18, 12);
    const ts = String(now / 1000);
    const sig = createHmac("sha256", Buffer.alloc(0)).update(`msg_1.${ts}.${raw}`).digest("base64");
    const headers = { "webhook-id": "msg_1", "webhook-timestamp": ts, "webhook-signature": `v1,${sig}` };
    assert.equal(verifyShipBobWebhook(raw, headers, "whsec_", { now }), false);
    assert.equal(verifyShipBobWebhook(raw, headers, "whsec_!!!!", { now }), false);
  });

  test("order.shipped marks only shipments that have left: a Processing or OnHold sibling is not in transit", () => {
    const multi = {
      ...shipped,
      shipments: [
        shipped.shipments[0],
        { id: 70011, order_id: 7001, status: "Processing", tracking: null },
        { id: 70012, order_id: 7001, status: "OnHold", tracking: { carrier: null, tracking_number: "" } },
        { id: 70013, order_id: 7001, status: "Cancelled", tracking: { carrier: "UPS", tracking_number: "1Z999AA10123456784" } },
        { id: 70014, order_id: 7001, status: "Processing", tracking: { carrier: "UPS", tracking_number: "1Z999AA10123456785" } },
      ],
    };
    const parsed = parseShipBobWebhook(multi)!;
    assert.deepEqual(parsed.events.map((e) => e.externalId), ["shipbob:70010:in_transit", "shipbob:70014:in_transit"]);
  });

  test("order.shipment.delivered and order.shipment.exception are one event each; cancelled is none", () => {
    const shipment = { id: 70010, order_id: 7001, reference_id: "ful_1", tracking: { carrier: "UPS", tracking_number: "1Z999AA10123456784" } };
    const delivered = parseShipBobWebhook({ ...shipment, status: "Completed", delivery_date: "2026-12-19T15:00:00Z" }, "order.shipment.delivered")!;
    assert.equal(delivered.providerRef, "7001");
    assert.deepEqual(delivered.events.map((e) => [e.status, e.externalId, e.happenedAt?.toISOString()]), [["delivered", "shipbob:70010:delivered", "2026-12-19T15:00:00.000Z"]]);
    const exception = parseShipBobWebhook({ topic: "shipment_exception", ...shipment, status: "Exception", status_details: [{ name: "OutOfStock", description: "Out of stock" }] })!;
    assert.equal(exception.topic, "order.shipment.exception");
    assert.deepEqual(exception.events.map((e) => [e.status, e.message, e.externalId]), [["failure", "Out of stock", "shipbob:70010:failure"]]);
    assert.deepEqual(parseShipBobWebhook({ topic: "order.shipment.cancelled", ...shipment })!.events, []);
  });

  test("an unknown topic is ignored; a malformed body is rejected", () => {
    assert.equal(parseShipBobWebhook({ topic: "product.created", id: 1 }), null);
    assert.throws(() => parseShipBobWebhook("nope"), code("rejected"));
    assert.throws(() => parseShipBobWebhook({ topic: "order.shipped" }), code("rejected"));
    assert.throws(() => parseShipBobWebhook({ topic: "order.shipment.delivered" }), code("rejected"));
  });
});

describe("ShipBob environment", () => {
  const hostOf = async (port: FulfillmentPort, seen: string[]) => {
    await port.getShipment("7");
    return seen.pop();
  };
  const recorder = () => {
    const seen: string[] = [];
    const fetch: typeof globalThis.fetch = async (input) => {
      seen.push(String(input));
      return Response.json({ id: 7, status: "Processing", shipments: [] });
    };
    return { seen, fetch };
  };

  test("production is the default host; sandbox targets sandbox-api.shipbob.com; a caller's baseUrl wins over both", async () => {
    assert.equal(shipBobBaseUrl(undefined), "https://api.shipbob.com");
    assert.equal(shipBobBaseUrl("production"), "https://api.shipbob.com");
    assert.equal(shipBobBaseUrl("sandbox"), "https://sandbox-api.shipbob.com");
    for (const other of ["Sandbox", "test", ""]) assert.equal(shipBobBaseUrl(other), SHIPBOB_HOSTS.production);
    const r = recorder();
    assert.equal(await hostOf(new ShipBobFulfillmentProvider({ token: TOKEN, fetch: r.fetch }), r.seen), "https://api.shipbob.com/1.0/order/7");
    assert.equal(await hostOf(new ShipBobFulfillmentProvider({ token: TOKEN, environment: "production", fetch: r.fetch }), r.seen), "https://api.shipbob.com/1.0/order/7");
    assert.equal(await hostOf(new ShipBobFulfillmentProvider({ token: TOKEN, environment: "sandbox", fetch: r.fetch }), r.seen), "https://sandbox-api.shipbob.com/1.0/order/7");
    assert.equal(await hostOf(new ShipBobFulfillmentProvider({ token: TOKEN, environment: "sandbox", baseUrl: "http://127.0.0.1:9/", fetch: r.fetch }), r.seen), "http://127.0.0.1:9/1.0/order/7");
  });

  test("a shop's shipping.shipbobEnvironment picks the host; existing shops without it stay on production", async () => {
    const r = recorder();
    const settings = (shipping: ShopSettings["shipping"]): ShopSettings => ({ ...settingsFromEnv({}), shipping });
    const cases: [ShopSettings["shipping"], string][] = [
      [{ shipbobToken: "t" }, "https://api.shipbob.com/1.0/order/7"],
      [{ shipbobToken: "t", shipbobEnvironment: "production" }, "https://api.shipbob.com/1.0/order/7"],
      [{ shipbobToken: "t", shipbobEnvironment: "sandbox" }, "https://sandbox-api.shipbob.com/1.0/order/7"],
    ];
    for (const [shipping, url] of cases) {
      const port = fulfillmentPortsFromSettings(settings(shipping), { fetch: r.fetch }).shipbob!;
      assert.equal(await hostOf(port, r.seen), url);
    }
    const local = fulfillmentPortsFromSettings(settings({ shipbobToken: "t", shipbobEnvironment: "sandbox" }), { fetch: r.fetch, baseUrls: { shipbob: "http://127.0.0.1:9" } }).shipbob!;
    assert.equal(await hostOf(local, r.seen), "http://127.0.0.1:9/1.0/order/7");
  });

  test("oversized responses above 2 MiB are rejected cleanly via Content-Length and chunked streaming", async () => {
    const declaredPort = new ShipBobFulfillmentProvider({
      token: TOKEN,
      fetch: async () => new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json", "content-length": String(2 * 1024 * 1024 + 1024) },
      }),
    });
    await assert.rejects(declaredPort.getShipment("7"), code("unavailable"));

    const chunk = new Uint8Array(256 * 1024);
    const streamedPort = new ShipBobFulfillmentProvider({
      token: TOKEN,
      fetch: async () => new Response(new ReadableStream({
        start(controller) {
          for (let i = 0; i < 10; i++) controller.enqueue(chunk);
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "application/json" } }),
    });
    await assert.rejects(streamedPort.getShipment("7"), code("unavailable"));
  });
});
