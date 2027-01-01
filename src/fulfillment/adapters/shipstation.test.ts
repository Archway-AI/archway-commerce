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
import {
  fetchShipStationShipNotify, normalizeShipNotify, parseShipStationWebhook, ShipStationFulfillmentProvider, shipStationShipment, validateShipStationResourceUrl,
  verifyShipStationWebhook, verifyShipStationWebhookToken,
} from "./shipstation.ts";

const KEY = "ss_key_PUBLICISH_1a2b";
const SECRET = "ss_secret_PRIVATE_3c4d";
const AUTH = `Basic ${Buffer.from(`${KEY}:${SECRET}`).toString("base64")}`;

type Order = { orderId: number; orderKey: string; orderNumber: string; orderStatus: string; active: boolean; body: Record<string, unknown> };
type Shipment = { shipmentId: number; orderId: number; orderKey: string; orderNumber: string; trackingNumber: string; carrierCode: string; shipDate: string; createDate: string; voided: boolean };
type Seen = { method: string; url: string; auth: string | undefined; body: unknown };

/**
 * A ShipStation API v1 stand-in, as the real API behaves: createorder upserts on orderKey (overwriting orderStatus and the rest), except that a
 * shipped or cancelled order is locked and the update is refused with a 400; DELETE /orders/{id} is a soft delete that sets `active: false` and
 * leaves orderStatus as it was.
 */
async function shipStationMock() {
  const orders = new Map<number, Order>();
  const shipments: Shipment[] = [];
  const seen: Seen[] = [];
  let next = 50_000;
  let fail: { status: number; body: string } | null = null;
  let hang = false;
  let redirectTo: string | null = null;
  let pageScale = 1; // shrinks ShipStation's page size, so a test can make the key lookup page
  let listMisses = 0; // how many order listings come back empty, as ShipStation's listing lags a write
  let onCreateorder: (() => void) | null = null; // runs before createorder is handled: the warehouse acting between a read and a write
  let afterCreateorder: ((o: Order) => void) | null = null; // runs on the upserted order before it is answered: ShipStation automation acting on it
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body });
    if (hang) return;
    const send = (status: number, payload: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(payload)); };
    if (redirectTo) { res.writeHead(302, { location: redirectTo }); res.end(); return; }
    if (fail) { res.writeHead(fail.status, { "content-type": "application/json" }); res.end(fail.body); return; }
    if (req.headers.authorization !== AUTH) return send(401, { Message: "Unauthorized" });
    const url = new URL(req.url!, "http://mock");
    const view = (o: Order) => ({ ...o.body, orderId: o.orderId, orderKey: o.orderKey, orderNumber: o.orderNumber, orderStatus: o.orderStatus, active: o.active });
    if (req.method === "POST" && url.pathname === "/orders/createorder") {
      onCreateorder?.();
      const existing = [...orders.values()].find((o) => o.orderKey === body.orderKey);
      if (existing && ["shipped", "cancelled"].includes(existing.orderStatus)) return send(400, { Message: `Order ${existing.orderId} is ${existing.orderStatus} and cannot be modified.` });
      const { orderId: _id, active: _active, ...fields } = body;
      const order: Order = existing
        ? Object.assign(existing, { orderStatus: body.orderStatus, body: fields })
        : { orderId: ++next, orderKey: body.orderKey, orderNumber: body.orderNumber, orderStatus: body.orderStatus, active: true, body: fields };
      orders.set(order.orderId, order);
      afterCreateorder?.(order);
      return send(200, view(order));
    }
    if (req.method === "GET" && url.pathname === "/orders") {
      const n = url.searchParams.get("orderNumber");
      const size = Number(url.searchParams.get("pageSize") ?? 100) * pageScale;
      const page = Number(url.searchParams.get("page") ?? 1);
      const all = listMisses > 0 ? (listMisses--, []) : [...orders.values()].filter((o) => !n || o.orderNumber.startsWith(n)).map(view);
      return send(200, { orders: all.slice((page - 1) * size, page * size), total: all.length, page, pages: Math.max(1, Math.ceil(all.length / size)) });
    }
    if (req.method === "GET" && url.pathname === "/shipments") {
      const id = Number(url.searchParams.get("orderId"));
      const list = shipments.filter((s) => s.orderId === id);
      return send(200, { shipments: list, total: list.length, page: 1, pages: 1 });
    }
    if (req.method === "GET" && url.pathname === "/shipnotify") {
      return send(200, { shipments, total: shipments.length, page: 1, pages: 1 });
    }
    const one = /^\/orders\/(\d+)$/.exec(url.pathname);
    const order = one ? orders.get(Number(one[1])) : undefined;
    if (one && !order) return send(404, { Message: "Order not found" });
    if (order && req.method === "GET") return send(200, view(order));
    if (order && req.method === "DELETE") { order.active = false; return send(200, { success: true, message: "The requested order has been deleted." }); }
    send(404, { Message: "no route" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url, orders, shipments, seen,
    set fail(v: { status: number; body: string } | null) { fail = v; },
    set hang(v: boolean) { hang = v; },
    set redirectTo(v: string | null) { redirectTo = v; },
    set pageScale(v: number) { pageScale = v; },
    set listMisses(v: number) { listMisses = v; },
    set onCreateorder(v: (() => void) | null) { onCreateorder = v; },
    set afterCreateorder(v: ((o: Order) => void) | null) { afterCreateorder = v; },
    /** The warehouse ships it: a USPS label (via stamps_com) is bought and the order is marked shipped. */
    ship(ref: string, extra: Partial<Shipment> = {}) {
      const o = orders.get(Number(ref))!;
      o.orderStatus = "shipped";
      shipments.push({
        shipmentId: o.orderId * 10 + shipments.length, orderId: o.orderId, orderKey: o.orderKey, orderNumber: o.orderNumber, trackingNumber: "9400111899223197428490",
        carrierCode: "stamps_com", shipDate: "2026-12-18", createDate: "2026-12-18T09:30:00.0000000", voided: false, ...extra,
      });
    },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

const contractMock = await shipStationMock();
const mocks = [contractMock];
after(async () => { for (const m of mocks) await m.close(); });
const fresh = async () => { const m = await shipStationMock(); mocks.push(m); return m; };
const make = (url: string, extra: { timeoutMs?: number } = {}) => new ShipStationFulfillmentProvider({ apiKey: KEY, apiSecret: SECRET, baseUrl: url, ...extra });

fulfillmentContract("shipstation", () => make(contractMock.url), (_port: FulfillmentPort, ref: string) => contractMock.ship(ref));

const request = (reference: string, extra: Partial<ShipmentRequest> = {}): ShipmentRequest => ({
  reference, orderNumber: 1042, shipTo: mailingAddress({ name: "Ada Lovelace", address1: "1 Main St", city: "Toronto", provinceCode: "ON", zip: "M5V 1A1", countryCode: "CA" }),
  lines: [{ sku: "TEE-S", title: "Tee", variantTitle: "Small", quantity: 2 }], ...extra,
});
const code = (c: string) => (e: unknown) => e instanceof FulfillmentPortError && e.code === c;
const noSecret = (e: unknown) => e instanceof Error && ![SECRET, AUTH.slice(6)].some((s) => e.message.includes(s) || String(e.stack).includes(s));

describe("ShipStation adapter over HTTP", () => {
  test("Basic auth is base64(apiKey:apiSecret), and createorder carries orderKey, orderNumber, addresses and items", async () => {
    const m = await fresh();
    const port = make(m.url);
    port.now = () => new Date("2026-12-18T08:00:00Z");
    const s = await port.createShipment(request("ful_a"));
    assert.equal(s.status, "open");
    assert.ok(m.seen.every((x) => x.auth === `Basic ${Buffer.from(`${KEY}:${SECRET}`).toString("base64")}`));
    const body = m.seen.find((x) => x.method === "POST")!.body as Record<string, any>;
    assert.equal(body.orderKey, "ful_a");
    assert.equal(body.orderNumber, "1042");
    assert.equal(body.orderDate, "2026-12-18T08:00:00.000Z");
    assert.equal(body.orderStatus, "awaiting_shipment");
    assert.deepEqual(body.billTo, { name: "Ada Lovelace" });
    assert.deepEqual(body.shipTo, { name: "Ada Lovelace", company: null, street1: "1 Main St", street2: null, city: "Toronto", state: "ON", postalCode: "M5V 1A1", country: "CA", phone: null });
    assert.deepEqual(body.items, [{ lineItemKey: "ful_a:1", sku: "TEE-S", quantity: 2, name: "Tee - Small" }]);
  });

  test("refuses bad lines and a missing address before calling ShipStation", async () => {
    const m = await fresh();
    const line = { sku: "TEE-S", title: "Tee", variantTitle: "Small", quantity: 1 };
    for (const bad of [request("r", { lines: [] }), request("r", { lines: [{ ...line, quantity: 0 }] }), request("r", { lines: [{ ...line, quantity: 2.5 }] }), request("r", { shipTo: null })]) {
      await assert.rejects(make(m.url).createShipment(bad), code("rejected"));
    }
    assert.equal(m.seen.length, 0);
  });

  test("a repeat of a cancelled or shipped orderKey returns the order as it is, and never puts it back to awaiting_shipment", async () => {
    const m = await fresh();
    const port = make(m.url);
    const a = await port.createShipment(request("ful_c"));
    await port.cancelShipment(a.ref);
    assert.equal((await port.createShipment(request("ful_c"))).status, "cancelled");
    const b = await port.createShipment(request("ful_s"));
    m.ship(b.ref);
    const again = await port.createShipment(request("ful_s"));
    assert.equal(again.status, "success");
    const creates = m.seen.filter((x) => x.method === "POST" && (x.body as { orderStatus?: string }).orderStatus === "awaiting_shipment");
    assert.equal(creates.length, 2, "one createorder per key");
    assert.equal(m.orders.get(Number(b.ref))!.orderStatus, "shipped");
  });

  test("the orderKey lookup reads every page of a \"starts with\" order-number match", async () => {
    const m = await fresh();
    const port = make(m.url);
    for (const n of [10420, 10421, 10422]) await port.createShipment(request(`ful_p${n}`, { orderNumber: n }));
    const first = await port.createShipment(request("ful_p", { orderNumber: 1042 }));
    await port.cancelShipment(first.ref);
    m.pageScale = 1 / 500; // one order per page: ful_p is on page 4
    assert.equal((await port.createShipment(request("ful_p", { orderNumber: 1042 }))).status, "cancelled");
    assert.equal(m.orders.get(Number(first.ref))!.orderStatus, "cancelled");
    assert.ok(m.seen.some((x) => x.url === "/orders?orderNumber=1042&pageSize=500&page=4"));
  });

  test("a shipped order reads its latest live shipment: Shopify's carrier name and page from the carrier code", async () => {
    const m = await fresh();
    const port = make(m.url);
    const s = await port.createShipment(request("ful_t"));
    m.ship(s.ref, { trackingNumber: "1Z999AA10123456784", carrierCode: "ups", createDate: "2026-12-17T09:00:00" , voided: true });
    m.ship(s.ref);
    assert.deepEqual(await port.getShipment(s.ref), {
      ref: s.ref, status: "success", shipmentStatus: "in_transit",
      tracking: { company: "USPS", number: "9400111899223197428490", url: "https://tools.usps.com/go/TrackConfirmAction?tLabels=9400111899223197428490" },
    });
    assert.ok(m.seen.some((x) => x.url === `/shipments?orderId=${s.ref}&includeShipmentItems=false`));
  });

  test("ShipStation's order states map onto Shopify's fulfilment states", () => {
    const st = (orderStatus: string) => shipStationShipment({ orderId: 1, orderStatus }).status;
    assert.deepEqual(["awaiting_payment", "awaiting_shipment", "on_hold", "shipped", "cancelled"].map(st), ["pending", "open", "open", "success", "cancelled"]);
  });

  const cancels = (m: { seen: Seen[] }) => m.seen.filter((x) => x.method === "POST" && x.url === "/orders/createorder" && (x.body as { orderStatus?: string }).orderStatus === "cancelled");

  test("cancel reads first: a stranger is not_found with no write, a cancelled order is returned again, and DELETE is never used", async () => {
    const m = await fresh();
    const port = make(m.url);
    await assert.rejects(port.cancelShipment("424242"), code("not_found"));
    await assert.rejects(port.cancelShipment("nope"), code("not_found"));
    assert.ok(!m.seen.some((x) => x.method !== "GET"));
    const s = await port.createShipment(request("ful_x"));
    assert.deepEqual(await port.cancelShipment(s.ref), { ...s, status: "cancelled", shipmentStatus: null });
    assert.equal(m.orders.get(Number(s.ref))!.orderStatus, "cancelled");
    assert.equal((await port.cancelShipment(s.ref)).status, "cancelled");
    assert.equal(cancels(m).length, 1);
    assert.ok(!m.seen.some((x) => x.method === "DELETE"));
  });

  test("cancel re-posts the order as read back, with its orderKey, through createorder and orderStatus cancelled", async () => {
    const m = await fresh();
    const port = make(m.url);
    port.now = () => new Date("2026-12-18T08:00:00Z");
    const s = await port.createShipment(request("ful_whole"));
    const created = m.orders.get(Number(s.ref))!.body;
    await port.cancelShipment(s.ref);
    const [sent] = cancels(m);
    const body = sent.body as Record<string, unknown>;
    assert.equal(body.orderKey, "ful_whole");
    assert.equal(body.orderStatus, "cancelled");
    for (const field of ["orderNumber", "orderDate", "billTo", "shipTo", "items"]) assert.deepEqual(body[field], created[field], field);
    assert.equal(m.orders.size, 1, "no second order");
  });

  test("an order deleted in ShipStation (active: false, still awaiting_shipment) is cancelled already: no write", async () => {
    const m = await fresh();
    const port = make(m.url);
    const s = await port.createShipment(request("ful_del"));
    m.orders.get(Number(s.ref))!.active = false;
    assert.equal(m.orders.get(Number(s.ref))!.orderStatus, "awaiting_shipment");
    assert.equal((await port.cancelShipment(s.ref)).status, "cancelled");
    assert.equal((await port.getShipment(s.ref))!.status, "cancelled");
    assert.equal(cancels(m).length, 0);
    assert.equal(shipStationShipment({ orderId: 1, orderStatus: "awaiting_shipment", active: false }).status, "cancelled");
  });

  test("an order that ships between the read and the cancel is shipped, not cancelled", async () => {
    const m = await fresh();
    const port = make(m.url);
    const s = await port.createShipment(request("ful_race"));
    m.onCreateorder = () => { m.onCreateorder = null; m.ship(s.ref); };
    await assert.rejects(port.cancelShipment(s.ref), code("shipped"));
    assert.equal(m.orders.get(Number(s.ref))!.orderStatus, "shipped");
  });

  test("a repeat of an on_hold orderKey returns it unchanged, with no createorder to clear the hold", async () => {
    const m = await fresh();
    const port = make(m.url);
    const s = await port.createShipment(request("ful_hold"));
    m.orders.get(Number(s.ref))!.orderStatus = "on_hold";
    const posts = m.seen.filter((x) => x.method === "POST").length;
    assert.equal((await port.createShipment(request("ful_hold"))).ref, s.ref);
    assert.equal(m.seen.filter((x) => x.method === "POST").length, posts);
    assert.equal(m.orders.get(Number(s.ref))!.orderStatus, "on_hold");
  });

  test("when the listing misses a cancelled orderKey, createorder's refusal is followed by a second look, not a reopen", async () => {
    const m = await fresh();
    const port = make(m.url);
    const s = await port.createShipment(request("ful_lag"));
    await port.cancelShipment(s.ref);
    m.listMisses = 1;
    const again = await port.createShipment(request("ful_lag"));
    assert.deepEqual([again.ref, again.status], [s.ref, "cancelled"]);
    assert.equal(m.orders.get(Number(s.ref))!.orderStatus, "cancelled");
  });

  test("createorder's answer is the state returned: on_hold stays held, shipped comes back shipped with its tracking", async () => {
    const m = await fresh();
    const port = make(m.url);
    m.afterCreateorder = (o) => { o.orderStatus = "on_hold"; };
    const held = await port.createShipment(request("ful_ans_hold"));
    assert.equal(held.status, "open");
    assert.equal(m.orders.get(Number(held.ref))!.orderStatus, "on_hold");
    m.afterCreateorder = (o) => m.ship(String(o.orderId));
    const shipped = await port.createShipment(request("ful_ans_ship", { orderNumber: 1043 }));
    assert.equal(shipped.status, "success");
    assert.equal(shipped.tracking.number, "9400111899223197428490");
  });

  for (const [status, expected] of [[400, "rejected"], [401, "rejected"], [403, "rejected"], [429, "unavailable"], [500, "unavailable"], [502, "unavailable"]] as const) {
    test(`HTTP ${status} is ${expected}, and the secret stays out of the error`, async () => {
      const m = await fresh();
      m.fail = { status, body: JSON.stringify({ Message: `bad auth ${AUTH} ${SECRET}` }) };
      await assert.rejects(make(m.url).createShipment(request("ful_err")), (e) => code(expected)(e) && noSecret(e));
      await assert.rejects(make(m.url).getShipment("50001"), (e) => code(expected)(e) && noSecret(e));
    });
  }

  test("a ShipStation that does not answer in time is unavailable", async () => {
    const m = await fresh();
    m.hang = true;
    await assert.rejects(make(m.url, { timeoutMs: 100 }).getShipment("50001"), (e) => code("unavailable")(e) && /within 100 ms/.test((e as Error).message));
  });

  test("key and secret are required", () => {
    assert.throws(() => new ShipStationFulfillmentProvider({ apiKey: "k", apiSecret: "" }));
    assert.throws(() => new ShipStationFulfillmentProvider({ apiKey: "", apiSecret: "s" }));
  });
});

describe("ShipStation SHIP_NOTIFY", () => {
  const HOOK = "shipstation_webhook_secret";
  const raw = JSON.stringify({ resource_url: "https://ssapi.shipstation.com/shipments?batchId=12345&includeShipmentItems=False", resource_type: "SHIP_NOTIFY" });
  const hmac = (body: string, secret = HOOK) => createHmac("sha256", secret).update(body).digest();

  test("a native ShipStation delivery (unsigned) verifies by the ?token= on its callback URL", () => {
    assert.equal(verifyShipStationWebhookToken(HOOK, HOOK), true);
    assert.equal(verifyShipStationWebhook(raw, {}, HOOK, { token: HOOK }), true);
  });

  test("a wrong, missing or empty token, or an empty secret, does not", () => {
    assert.equal(verifyShipStationWebhookToken("shipstation_webhook_secreT", HOOK), false);
    assert.equal(verifyShipStationWebhookToken(`${HOOK}x`, HOOK), false);
    assert.equal(verifyShipStationWebhookToken("", HOOK), false);
    assert.equal(verifyShipStationWebhookToken(null, HOOK), false);
    assert.equal(verifyShipStationWebhookToken("", ""), false);
    assert.equal(verifyShipStationWebhookToken(HOOK, ""), false);
    assert.equal(verifyShipStationWebhook(raw, {}, HOOK, { token: "guess" }), false);
    assert.equal(verifyShipStationWebhook(raw, {}, HOOK), false);
    assert.equal(verifyShipStationWebhook(raw, {}, "", { token: "" }), false);
  });

  test("a signing relay's x-archway-shipping-signature verifies, as hex, base64 or sha256=", () => {
    assert.equal(verifyShipStationWebhook(raw, { "x-archway-shipping-signature": hmac(raw).toString("hex") }, HOOK), true);
    assert.equal(verifyShipStationWebhook(Buffer.from(raw), { "X-Archway-Shipping-Signature": `sha256=${hmac(raw).toString("base64")}` }, HOOK), true);
  });

  test("a tampered body, a wrong secret, another header or a ?signature= in the query do not", () => {
    const sig = hmac(raw).toString("hex");
    assert.equal(verifyShipStationWebhook(raw.replace("12345", "99999"), { "x-archway-shipping-signature": sig }, HOOK), false);
    assert.equal(verifyShipStationWebhook(raw, { "x-archway-shipping-signature": hmac(raw, "other").toString("hex") }, HOOK), false);
    assert.equal(verifyShipStationWebhook(raw, { "x-shipstation-signature": sig }, HOOK), false);
    assert.equal(verifyShipStationWebhook(raw, { "x-archway-shipping-signature": sig }, ""), false);
    assert.equal(verifyShipStationWebhook(raw, {}, HOOK, { signature: sig } as { token?: string }), false);
  });

  test("the webhook body names a SHIP_NOTIFY resource; other types are ignored", () => {
    assert.deepEqual(parseShipStationWebhook(JSON.parse(raw)), { resourceUrl: "https://ssapi.shipstation.com/shipments?batchId=12345&includeShipmentItems=False", resourceType: "SHIP_NOTIFY" });
    assert.equal(parseShipStationWebhook({ resource_type: "ORDER_NOTIFY", resource_url: "https://ssapi.shipstation.com/orders" }), null);
    assert.throws(() => parseShipStationWebhook({ resource_type: "SHIP_NOTIFY" }), code("rejected"));
  });

  test("only https://ssapi.shipstation.com is fetched", () => {
    assert.equal(validateShipStationResourceUrl("https://ssapi.shipstation.com/shipments?batchId=1").href, "https://ssapi.shipstation.com/shipments?batchId=1");
    for (const bad of [
      "http://127.0.0.1/shipments", "http://ssapi.shipstation.com/shipments", "https://evil.example/shipments", "https://ssapi.shipstation.com.evil.com/shipments",
      "https://user:pass@ssapi.shipstation.com/shipments", "https://ssapi.shipstation.com:8443/shipments", "https://169.254.169.254/latest/meta-data", "https://[::1]/x",
      "https://10.0.0.5/shipments", "file:///etc/passwd", "not a url", "https://evil.example@ssapi.shipstation.com.evil.com/",
    ]) assert.throws(() => validateShipStationResourceUrl(bad), code("rejected"), bad);
  });

  test("an allowedOrigin override only relaxes https for loopback; anything else is held to https and a host name", () => {
    assert.equal(validateShipStationResourceUrl("http://127.0.0.1:8080/x", "http://127.0.0.1:8080").host, "127.0.0.1:8080");
    assert.equal(validateShipStationResourceUrl("http://[::1]:8080/x", "http://[::1]:8080").host, "[::1]:8080");
    assert.equal(validateShipStationResourceUrl("http://localhost:8080/x", "http://localhost:8080").host, "localhost:8080");
    for (const [resource, origin] of [
      ["http://169.254.169.254/latest/meta-data", "http://169.254.169.254"], ["https://169.254.169.254/latest/meta-data", "https://169.254.169.254"],
      ["http://10.0.0.5/x", "http://10.0.0.5"], ["http://internal.example/x", "http://internal.example"], ["http://127.0.0.1:9/x", "http://127.0.0.1:8080"],
      ["https://ssapi.shipstation.com/x", "not a url"],
    ]) assert.throws(() => validateShipStationResourceUrl(resource, origin), code("rejected"), `${resource} on ${origin}`);
  });

  test("an SSRF target is refused before any request is made", async () => {
    const m = await fresh();
    for (const bad of [`${m.url}/shipnotify`, "https://evil.example/x", "https://user:pass@ssapi.shipstation.com/shipments"]) {
      await assert.rejects(fetchShipStationShipNotify(bad, { apiKey: KEY, apiSecret: SECRET }), code("rejected"));
    }
    assert.equal(m.seen.length, 0);
  });

  test("a redirect from the resource is refused and not followed", async () => {
    const m = await fresh();
    const target = await fresh();
    m.redirectTo = `${target.url}/shipnotify`;
    await assert.rejects(fetchShipStationShipNotify(`${m.url}/shipnotify`, { apiKey: KEY, apiSecret: SECRET, allowedOrigin: m.url }), (e) => code("rejected")(e) && noSecret(e));
    assert.equal(target.seen.length, 0);
  });

  test("a SHIP_NOTIFY resource becomes one in-transit event per live shipment, with stable ids", async () => {
    const m = await fresh();
    const port = make(m.url);
    const a = await port.createShipment(request("ful_n1"));
    const b = await port.createShipment(request("ful_n2", { orderNumber: 1043 }));
    m.ship(a.ref, { shipmentId: 900, trackingNumber: "123456789012", carrierCode: "fedex" });
    m.ship(b.ref, { shipmentId: 901, voided: true });
    const notes = await fetchShipStationShipNotify(`${m.url}/shipnotify?batchId=1`, { apiKey: KEY, apiSecret: SECRET, allowedOrigin: m.url });
    assert.equal(m.seen.at(-1)!.auth, AUTH);
    assert.equal(notes.length, 1);
    const [n] = notes;
    assert.equal(n.orderKey, "ful_n1");
    assert.equal(n.orderId, a.ref);
    assert.equal(n.orderNumber, "1042");
    assert.deepEqual(n.tracking, { company: "FedEx", number: "123456789012", url: "https://www.fedex.com/fedextrack/?trknbr=123456789012" });
    assert.deepEqual(n.events.map((e) => [e.status, e.externalId]), [["in_transit", "shipstation:900:in_transit"]]);
    assert.deepEqual(normalizeShipNotify({ shipments: m.shipments }), notes, "the same batch normalizes to the same ids");
    assert.throws(() => normalizeShipNotify({ nope: 1 }), code("rejected"));
  });

  test("a SHIP_NOTIFY fetch that fails is mapped like any other call, without the secret", async () => {
    const m = await fresh();
    m.fail = { status: 503, body: SECRET };
    await assert.rejects(fetchShipStationShipNotify(`${m.url}/shipnotify`, { apiKey: KEY, apiSecret: SECRET, allowedOrigin: m.url }), (e) => code("unavailable")(e) && noSecret(e));
    m.fail = null;
    m.hang = true;
    await assert.rejects(fetchShipStationShipNotify(`${m.url}/shipnotify`, { apiKey: KEY, apiSecret: SECRET, allowedOrigin: m.url, timeoutMs: 100 }), code("unavailable"));
  });

  test("oversized responses above 2 MiB are rejected cleanly via Content-Length and chunked streaming", async () => {
    const declaredPort = new ShipStationFulfillmentProvider({
      apiKey: KEY,
      apiSecret: SECRET,
      baseUrl: "https://ssapi.shipstation.com",
      fetch: async () => new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json", "content-length": String(2 * 1024 * 1024 + 1024) },
      }),
    });
    await assert.rejects(declaredPort.getShipment("50001"), code("unavailable"));

    const chunk = new Uint8Array(256 * 1024);
    const streamedFetch: typeof fetch = async () => new Response(new ReadableStream({
      start(controller) {
        for (let i = 0; i < 10; i++) controller.enqueue(chunk);
        controller.close();
      },
    }), { status: 200, headers: { "content-type": "application/json" } });
    const streamedPort = new ShipStationFulfillmentProvider({
      apiKey: KEY,
      apiSecret: SECRET,
      baseUrl: "https://ssapi.shipstation.com",
      fetch: streamedFetch,
    });
    await assert.rejects(streamedPort.getShipment("50002"), code("unavailable"));
  });
});
