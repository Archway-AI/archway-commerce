import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUIDv7 } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { seedShop } from "../checkout/test-support.ts";
import { Mailbox } from "../customer/test-support.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { fulfillmentEvents, fulfillments, orders, shopSecrets, shops } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { MAX_WEBHOOK_BODY_BYTES } from "../http/query-budget.ts";
import { providerTracking } from "../fulfillment/service.ts";
import { createShopApp } from "../server.ts";

test("signed tracking uses the addressed shop's sealed key, advances once and mails each arrival once under RLS", async t => {
  const old = process.env.ARCHWAY_SECRETS_KEY;
  process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
  t.after(() => {
    if (old === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
    else process.env.ARCHWAY_SECRETS_KEY = old;
  });
  const { admin, app } = await restrictedTestDatabase(t, "shipping_hooks");
  const db = admin.db;
  const mailbox = new Mailbox();
  const server = await createShopApp(app.db, {
    env: {},
    forShop(_orgId, _checkout, ops) {
      ops.email = { transport: mailbox, from: "orders@example.test", allowedRecipients: null, publicUrl: "https://example.test" };
    },
  });
  t.after(settleBackgroundEmails);
  const setup = async () => {
    const { orgId, locationId } = await seedShop(db);
    const owner = testKey(orgId);
    await seedKey(db, orgId, owner);
    const settings = `/admin/v1/orgs/${orgId}/settings`;
    const headers = { authorization: `Bearer ${owner}`, "content-type": "application/json" };
    const secret = randomBytes(32).toString("hex");
    const name = "shipping.easypostWebhookSecret";
    const response = await server.request(settings + "/secrets", {
      method: "POST", headers, body: JSON.stringify({ name, value: secret }),
    });
    assert.equal(response.status, 200);
    assert.ok(!(await response.text()).includes(secret));
    const read = await server.request(settings, { headers });
    assert.equal(read.status, 200);
    const shown = await read.json();
    assert.equal(shown.secrets[name], true);
    assert.ok(!JSON.stringify(shown).includes(secret));
    const stored = await db.select().from(shopSecrets).where(eq(shopSecrets.orgId, orgId));
    assert.equal(stored.length, 1);
    assert.equal(stored[0].name, name);
    assert.ok(!JSON.stringify(stored).includes(secret));
    const orderId = randomUUIDv7();
    await db.insert(orders).values({
      orgId, id: orderId, number: 4501, legacyId: 4501n, email: "buyer@example.test", placedAt: new Date(),
      currency: "CAD", subtotalMinor: 1031n, totalMinor: 1031n, stripeAmountTotalMinor: 1031n, capturedMinor: 1031n,
      financialStatus: "paid", stripeCheckoutSessionId: "cs_test_" + orderId,
    });
    const shipment = {
      orgId, id: randomUUIDv7(), orderId, locationId, status: "success" as const, notifyCustomer: true,
      trackingCompany: "UPS", trackingNumber: "1Z 999-AA10123456784",
    };
    await db.insert(fulfillments).values(shipment);
    const status = async () => (await db.select().from(fulfillments).where(eq(fulfillments.id, shipment.id)))[0].shipmentStatus;
    return { orgId, secret, shipment, status, path: "/webhooks/shipping/easypost/" + orgId };
  };
  const a = await setup();
  const b = await setup();
  const detail = (status: string, hour: number) => ({
    status, datetime: new Date(Date.now() + hour * 3_600_000).toISOString(), message: status,
  });
  const tracker = (tracking_details: ReturnType<typeof detail>[], tracking_code = "1Z999AA10123456784") => ({
    description: "tracker.updated", result: { tracking_code, carrier: "UPS", tracking_details },
  });
  const post = (path: string, payload: unknown, key: string) => {
    const body = JSON.stringify(payload);
    const signature = "hmac-sha256-hex=" + createHmac("sha256", key).update(body).digest("hex");
    return server.request(path, { method: "POST", headers: { "X-Hmac-Signature": signature }, body });
  };
  const push = async (payload: unknown) => {
    const res = await post(a.path, payload, a.secret);
    assert.equal(res.status, 200);
    await settleBackgroundEmails();
    return res.json();
  };
  const transit = detail("in_transit", -4);
  const batch = tracker([detail("delivered", 1), transit]);
  assert.equal((await post(b.path, batch, a.secret)).status, 401);
  assert.equal((await post("/webhooks/shipping/shipengine/" + a.orgId, batch, a.secret)).status, 401);
  assert.equal((await server.request(a.path, { method: "POST", body: "{}" })).status, 401);
  assert.equal((await post(a.path, "x".repeat(MAX_WEBHOOK_BODY_BYTES), a.secret)).status, 413);
  assert.deepEqual(await push({ description: "batch.updated" }), { ok: true, ignored: true, recorded: 0 });
  assert.deepEqual(await push(tracker([transit], "unknown")), { ok: true, ignored: true, recorded: 0 });
  const mismatch = tracker([transit]);
  mismatch.result.carrier = "FedEx";
  assert.deepEqual(await push(mismatch), { ok: true, ignored: true, recorded: 0 });
  assert.equal(await a.status(), null);
  // A different carrier can reuse the number without making the UPS match ambiguous.
  await db.insert(fulfillments).values({ ...a.shipment, id: randomUUIDv7(), trackingCompany: "FedEx" });
  assert.equal((await push(batch)).recorded, 1);
  assert.equal(await a.status(), "in_transit");
  const out = detail("out_for_delivery", -2);
  assert.equal((await push(tracker([transit, out]))).recorded, 1);
  assert.equal(await a.status(), "out_for_delivery");
  const delivered = tracker([transit, out, detail("delivered", -1)]);
  assert.equal((await push(delivered)).recorded, 1);
  assert.equal(await a.status(), "delivered");
  assert.equal((await push(delivered)).recorded, 0);
  assert.equal((await push(tracker([detail("in_transit", -3)]))).recorded, 1);
  assert.equal(await a.status(), "delivered");
  assert.deepEqual(mailbox.sent.map(m => m.subject), ["Order #4501 is out for delivery", "Order #4501 has been delivered"]);
  assert.equal(await b.status(), null);

  await db.insert(fulfillments).values({ ...a.shipment, id: randomUUIDv7() });
  assert.deepEqual(await push(tracker([detail("failure", 0)])), { ok: true, ambiguous: true, recorded: 0 });
  const history = await db.select().from(fulfillmentEvents);
  assert.equal(history.length, 4);
  assert.ok(history.every(e => e.fulfillmentId === a.shipment.id && e.source === "ups"));
  await db.update(shops).set({ disabledAt: new Date() }).where(eq(shops.orgId, b.orgId));
  assert.equal((await post(b.path, batch, b.secret)).status, 404);
  assert.equal((await post("/webhooks/shipping/easypost/" + randomUUIDv7(), batch, b.secret)).status, 404);
});

// ---- 3PLs: ShipBob and ShipStation ---------------------------------------------------------------------

/** A shop app under the restricted role with each shop's mail caught, and helpers to seal settings and seed a 3PL's fulfilment. */
async function threePl(t: import("node:test").TestContext, tag: string, shipstationOrigin?: string) {
  const old = process.env.ARCHWAY_SECRETS_KEY;
  process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
  t.after(() => {
    if (old === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
    else process.env.ARCHWAY_SECRETS_KEY = old;
  });
  const { admin, app } = await restrictedTestDatabase(t, tag);
  const db = admin.db;
  const mailbox = new Mailbox();
  const server = await createShopApp(app.db, {
    env: {},
    forShop(_orgId, _checkout, ops) {
      ops.email = { transport: mailbox, from: "orders@example.test", allowedRecipients: null, publicUrl: "https://example.test" };
      if (shipstationOrigin) ops.shipping = { webhooks: { shipstationOrigin } };
    },
  });
  t.after(settleBackgroundEmails);
  let number = 6000;
  const shop = async (secrets: Record<string, string>) => {
    const { orgId, locationId } = await seedShop(db);
    const owner = testKey(orgId);
    await seedKey(db, orgId, owner);
    const headers = { authorization: `Bearer ${owner}`, "content-type": "application/json" };
    for (const [name, value] of Object.entries(secrets)) {
      const res = await server.request(`/admin/v1/orgs/${orgId}/settings/secrets`, { method: "POST", headers, body: JSON.stringify({ name, value }) });
      assert.equal(res.status, 200, name);
    }
    const fulfillment = async (provider: string, extra: Partial<typeof fulfillments.$inferInsert> = {}) => {
      const orderId = randomUUIDv7();
      const n = ++number;
      await db.insert(orders).values({
        orgId, id: orderId, number: n, legacyId: BigInt(n), email: "buyer@example.test", placedAt: new Date(),
        currency: "CAD", subtotalMinor: 1031n, totalMinor: 1031n, stripeAmountTotalMinor: 1031n, capturedMinor: 1031n,
        financialStatus: "paid", stripeCheckoutSessionId: "cs_test_" + orderId,
      });
      const row = { orgId, id: randomUUIDv7(), orderId, locationId, status: "open" as const, notifyCustomer: true, provider, ...extra };
      await db.insert(fulfillments).values(row);
      return { ...row, number: n };
    };
    return { orgId, fulfillment };
  };
  const read = async (id: string) => (await db.select().from(fulfillments).where(eq(fulfillments.id, id)))[0];
  const history = async (id: string) => (await db.select().from(fulfillmentEvents).where(eq(fulfillmentEvents.fulfillmentId, id)));
  return { db, pool: admin.pool, server, mailbox, shop, read, history };
}

test("ShipBob's signed deliveries move the shop's own ShipBob fulfilment, update its tracking and mail delivery once under RLS", async t => {
  const { server, mailbox, shop, read, history } = await threePl(t, "shipbob_hooks");
  const secretA = randomBytes(32).toString("hex");
  const secretB = randomBytes(32).toString("hex");
  const a = await shop({ "shipping.shipbobWebhookSecret": secretA });
  const b = await shop({ "shipping.shipbobWebhookSecret": secretB });
  const unset = await shop({});
  const fa = await a.fulfillment("shipbob", { providerRef: "9001" });
  const manual = await a.fulfillment("manual", { providerRef: "9002" });
  const fb = await b.fulfillment("shipbob", { providerRef: "9001" });
  const post = (orgId: string, topic: string, payload: unknown, secret: string, headers: Record<string, string> = {}) => {
    const body = JSON.stringify(payload);
    const signature = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
    return server.request("/webhooks/shipping/shipbob/" + orgId, { method: "POST", headers: { "shipbob-topic": topic, "shipbob-signature": signature, ...headers }, body });
  };
  const shipped = (reference_id: string, id = 9001) => ({
    id, reference_id, shipments: [{ id: 77, status: "Completed", tracking: { carrier: "UPS", tracking_number: "1Z999AA10123456784", shipping_date: new Date(Date.now() - 3_600_000).toISOString() } }],
  });
  const delivered = (reference_id: string) => ({
    id: 77, order_id: 9001, reference_id, delivery_date: new Date(Date.now() - 60_000).toISOString(),
    // The same number as ShipBob formats it elsewhere: no tracking change.
    tracking: { carrier: "UPS", tracking_number: "1Z 999-AA10123456784" },
  });

  // Refused: no secret set, another shop's secret, a bad signature, nothing signed.
  assert.equal((await post(unset.orgId, "order.shipped", shipped(fa.id), secretA)).status, 401);
  assert.equal((await post(b.orgId, "order.shipped", shipped(fa.id), secretA)).status, 401);
  assert.equal((await post(a.orgId, "order.shipped", shipped(fa.id), secretB)).status, 401);
  assert.equal((await server.request("/webhooks/shipping/shipbob/" + a.orgId, { method: "POST", headers: { "shipbob-topic": "order.shipped" }, body: "{}" })).status, 401);
  assert.equal((await post(a.orgId, "order.shipped", "x".repeat(MAX_WEBHOOK_BODY_BYTES), secretA)).status, 413);
  // A followed topic with a malformed body is a 400; a topic Commerce does not follow, or an order it does not have, is ignored.
  assert.equal((await post(a.orgId, "order.shipped", { shipments: [] }, secretA)).status, 400);
  assert.deepEqual(await (await post(a.orgId, "order.created", { id: 1 }, secretA)).json(), { ok: true, ignored: true, recorded: 0 });
  assert.deepEqual(await (await post(a.orgId, "order.shipped", shipped(randomUUIDv7(), 1234), secretA)).json(), { ok: true, ignored: true, recorded: 0 });
  // Another shop's fulfilment is invisible, even named by its id with a valid signature of the addressed shop.
  assert.deepEqual(await (await post(b.orgId, "order.shipped", shipped(fa.id, 5555), secretB)).json(), { ok: true, ignored: true, recorded: 0 });
  // ShipBob's order id alone never reaches a fulfilment another provider ships.
  assert.deepEqual(await (await post(a.orgId, "order.shipped", shipped("", 9002), secretA)).json(), { ok: true, ignored: true, recorded: 0 });
  assert.equal((await read(manual.id)).shipmentStatus, null);

  const first = await post(a.orgId, "order.shipped", shipped(fa.id), secretA);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { ok: true, recorded: 1, trackingUpdated: true });
  await settleBackgroundEmails();
  let row = await read(fa.id);
  assert.equal(row.trackingNumber, "1Z999AA10123456784");
  assert.equal(row.trackingCompany, "UPS");
  assert.ok(row.trackingUrl?.startsWith("https://"));
  assert.equal(row.shipmentStatus, "in_transit");
  assert.equal(row.notifyCustomer, true);
  // A replay changes nothing.
  assert.deepEqual(await (await post(a.orgId, "order.shipped", shipped(fa.id), secretA)).json(), { ok: true, recorded: 0, trackingUpdated: false });

  // Standard Webhooks signing, matched by ShipBob's order id when the reference is missing.
  const body = JSON.stringify(delivered(""));
  const id = "msg_" + randomUUIDv7();
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac("sha256", secretA).update(`${id}.${ts}.${body}`).digest("base64");
  const res = await server.request("/webhooks/shipping/shipbob/" + a.orgId, {
    method: "POST", headers: { "shipbob-topic": "order.shipment.delivered", "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": "v1," + sig }, body,
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, recorded: 1, trackingUpdated: false });
  await settleBackgroundEmails();
  row = await read(fa.id);
  assert.equal(row.shipmentStatus, "delivered");
  assert.deepEqual(await (await post(a.orgId, "order.shipment.delivered", delivered(fa.id), secretA)).json(), { ok: true, recorded: 0, trackingUpdated: false });
  await settleBackgroundEmails();
  assert.deepEqual(mailbox.sent.filter(m => m.subject.includes("delivered")).map(m => m.subject), [`Order #${fa.number} has been delivered`]);
  assert.deepEqual((await history(fa.id)).map(e => [e.status, e.source]).sort(), [["delivered", "shipbob"], ["in_transit", "shipbob"]]);
  assert.equal((await read(fb.id)).shipmentStatus, null);
  assert.deepEqual(await history(fb.id), []);
});

test("a verified ShipBob delivery survives a person's concurrent edit, and its tracking is held to the URL and length rules (GATE-SHIPPING-S2B L1, L2)", async t => {
  const { pool, server, shop, read, history } = await threePl(t, "shipbob_race");
  const secret = randomBytes(32).toString("hex");
  const a = await shop({ "shipping.shipbobWebhookSecret": secret });
  const post = (topic: string, payload: unknown) => {
    const body = JSON.stringify(payload);
    return server.request("/webhooks/shipping/shipbob/" + a.orgId, { method: "POST", headers: { "shipbob-topic": topic, "shipbob-signature": "sha256=" + createHmac("sha256", secret).update(body).digest("hex") }, body });
  };
  const shipped = (reference_id: string, tracking: Record<string, unknown>) => ({
    id: 9100, reference_id, shipments: [{ id: 88, status: "Completed", tracking: { shipping_date: new Date(Date.now() - 3_600_000).toISOString(), ...tracking } }],
  });

  // L1: a person's edit holds the fulfilment's row (and bumps its version) while the delivery arrives. The delivery waits for the lock and is
  // applied on the version the lock reads, not turned away as "changed under us".
  const raced = await a.fulfillment("shipbob");
  const before = (await read(raced.id)).version;
  const person = await pool.connect();
  try {
    await person.query("begin");
    await person.query("update base.cm__fulfillments set version = version + 1, tracking_company = 'Typed by staff' where id = $1", [raced.id]);
    const pending = post("order.shipped", shipped(raced.id, { carrier: "UPS", tracking_number: "1Z999AA10123456784" }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    await person.query("commit");
    const res = await pending;
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, recorded: 1, trackingUpdated: true });
  } finally {
    person.release();
  }
  const row = await read(raced.id);
  assert.equal(row.trackingNumber, "1Z999AA10123456784");
  assert.equal(row.trackingCompany, "UPS");
  assert.equal(row.shipmentStatus, "in_transit");
  // The person's edit, then the delivery's tracking (and its event's status) on top of it.
  assert.ok(row.version >= before + 2, `version ${row.version} after ${before}`);
  assert.deepEqual((await history(raced.id)).map((e) => e.status), ["in_transit"]);

  // L2: a provider's javascript: page is never stored; its verified status still counts.
  const unsafe = await a.fulfillment("shipbob");
  const res = await post("order.shipped", shipped(unsafe.id, { carrier: "Acme Freight", tracking_number: "ACME-12345", tracking_url: "javascript:alert(document.cookie)" }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, recorded: 1, trackingUpdated: true });
  const stored = await read(unsafe.id);
  assert.equal(stored.trackingNumber, "ACME-12345");
  assert.ok(stored.trackingUrl === null || /^https?:\/\//.test(stored.trackingUrl), String(stored.trackingUrl));
  assert.equal(stored.shipmentStatus, "in_transit");
  // A tracking number or company over 200 characters is dropped, not stored.
  const long = await a.fulfillment("shipbob");
  const out = await post("order.shipped", shipped(long.id, { carrier: "C".repeat(250), tracking_number: "9".repeat(250) }));
  assert.equal(out.status, 200);
  assert.deepEqual(await out.json(), { ok: true, recorded: 1, trackingUpdated: false });
  const capped = await read(long.id);
  assert.deepEqual([capped.trackingNumber, capped.trackingCompany], [null, null]);
  await settleBackgroundEmails();
});

test("a verified ShipBob delivery for a fulfilment cancelled while it waited is acknowledged, and records nothing (S2b-R2 low: the WriteError 409)", async t => {
  const { pool, server, shop, read, history } = await threePl(t, "shipbob_cancel_race");
  const secret = randomBytes(32).toString("hex");
  const a = await shop({ "shipping.shipbobWebhookSecret": secret });
  const body = (reference_id: string) => JSON.stringify({
    id: 9200, reference_id, shipments: [{ id: 89, status: "Completed", tracking: { shipping_date: new Date(Date.now() - 3_600_000).toISOString(), carrier: "UPS", tracking_number: "1Z999AA10123456784" } }],
  });
  const raced = await a.fulfillment("shipbob");
  // The delivery reads the fulfilment as a candidate, then waits for its lock while a person cancels it. Under the lock it is no longer shipping:
  // updateFulfillment refuses with a WriteError 409, which used to escape as a 500 (and a provider retry storm).
  const person = await pool.connect();
  try {
    await person.query("begin");
    await person.query("update base.cm__fulfillments set status = 'cancelled', version = version + 1 where id = $1", [raced.id]);
    const payload = body(raced.id);
    const pending = server.request("/webhooks/shipping/shipbob/" + a.orgId, {
      method: "POST", headers: { "shipbob-topic": "order.shipped", "shipbob-signature": "sha256=" + createHmac("sha256", secret).update(payload).digest("hex") }, body: payload,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await person.query("commit");
    const res = await pending;
    assert.equal(res.status, 200, await res.clone().text());
    const json = await res.json() as { recorded?: number; trackingUpdated?: boolean };
    assert.equal(json.recorded ?? 0, 0);
    assert.notEqual(json.trackingUpdated, true);
  } finally {
    person.release();
  }
  const row = await read(raced.id);
  assert.equal(row.status, "cancelled");
  assert.equal(row.trackingNumber, null);
  assert.deepEqual(await history(raced.id), []);
});

test("providerTracking keeps only http(s) pages of at most 2048 characters and text of at most 200", () => {
  assert.deepEqual(providerTracking({ company: " UPS ", number: "1Z1", url: "https://ups.example/t?n=1" }), { company: "UPS", number: "1Z1", url: "https://ups.example/t?n=1" });
  for (const url of ["javascript:alert(1)", "data:text/html,<b>x</b>", "not a url", "ftp://x.example/t", `https://x.example/${"a".repeat(2048)}`]) {
    assert.equal(providerTracking({ company: null, number: "1", url }).url, null, url.slice(0, 40));
  }
  assert.equal(providerTracking({ company: null, number: "1", url: `https://x.example/${"a".repeat(2000)}` }).url?.length, 2018);
  assert.deepEqual(providerTracking({ company: "c".repeat(201), number: "n".repeat(201), url: null }), { company: null, number: null, url: null });
});

test("ShipStation SHIP_NOTIFY verifies by callback token or relay HMAC, never cross-accepts them, and fetches only ShipStation's origin", async t => {
  const fetched: { url: string; auth: string | undefined }[] = [];
  let reply: unknown = { shipments: [] };
  let status = 200;
  const api = createServer((req, res) => {
    fetched.push({ url: req.url ?? "", auth: req.headers.authorization });
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(reply));
  });
  await new Promise<void>(resolve => api.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => api.close(() => resolve())));
  const origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  const { server, mailbox, shop, read, history } = await threePl(t, "shipstation_hooks", origin);
  const keys = { key: "ss-key-" + randomUUIDv7(), secret: "ss-secret-" + randomUUIDv7(), token: randomBytes(24).toString("hex"), relay: randomBytes(32).toString("hex") };
  const a = await shop({
    "shipping.shipstationApiKey": keys.key, "shipping.shipstationApiSecret": keys.secret,
    "shipping.shipstationWebhookToken": keys.token, "shipping.shipstationWebhookSecret": keys.relay,
  });
  const otherToken = randomBytes(24).toString("hex");
  const b = await shop({ "shipping.shipstationApiKey": "b-key", "shipping.shipstationApiSecret": "b-secret", "shipping.shipstationWebhookToken": otherToken });
  const tokenOnly = await shop({ "shipping.shipstationWebhookToken": keys.token });
  const byKey = await a.fulfillment("shipstation");
  const byNumber = await a.fulfillment("shipstation", { trackingNumber: "9400 1000 0000 0000 0000 00", trackingCompany: "USPS" });
  const fb = await b.fulfillment("shipstation");
  const hook = (resource_url = origin + "/shipments?batchId=1") => JSON.stringify({ resource_url, resource_type: "SHIP_NOTIFY" });
  const post = (orgId: string, body: string, query = "", headers: Record<string, string> = {}) =>
    server.request(`/webhooks/shipping/shipstation/${orgId}${query}`, { method: "POST", headers, body });
  const sign = (body: string, secret: string) => ({ "x-archway-shipping-signature": "sha256=" + createHmac("sha256", secret).update(body).digest("hex") });
  const shipment = (orderKey: string | null, trackingNumber: string, shipmentId: number) => ({
    shipmentId, orderId: 500 + shipmentId, orderKey, orderNumber: String(shipmentId), trackingNumber, carrierCode: trackingNumber.startsWith("1Z") ? "ups" : "usps",
    createDate: new Date(Date.now() - 600_000).toISOString(), voided: false,
  });

  // Refused before anything is fetched.
  const refused = [
    await post(a.orgId, hook()),
    await post(a.orgId, hook(), "?token=wrong"),
    await post(a.orgId, hook(), "?token=" + keys.relay),
    await post(a.orgId, hook(), "", sign(hook(), keys.token)),
    await post(a.orgId, hook(), "?token=" + otherToken),
    await post(b.orgId, hook(), "?token=" + keys.token),
    await post(tokenOnly.orgId, hook(), "?token=" + keys.token),
  ];
  assert.deepEqual(refused.map(r => r.status), [401, 401, 401, 401, 401, 401, 401]);
  assert.equal(fetched.length, 0);
  // A resource on any other origin is never fetched.
  for (const url of ["https://ssapi.shipstation.com.evil.example/shipments", "http://169.254.169.254/latest", `http://user:pw@${origin.slice(7)}/shipments`]) {
    assert.equal((await post(a.orgId, hook(url), "?token=" + keys.token)).status, 400, url);
  }
  assert.equal(fetched.length, 0);
  assert.deepEqual(await (await post(a.orgId, JSON.stringify({ resource_type: "ITEM_ORDER_NOTIFY", resource_url: origin }), "?token=" + keys.token)).json(), { ok: true, ignored: true, recorded: 0 });

  // By the callback token: fetched with the shop's own Basic credentials; matched by orderKey; another shop's fulfilment is never touched.
  reply = { shipments: [shipment(byKey.id, "1Z999AA10123456784", 1), shipment(fb.id, "1Z999AA10123456785", 2), shipment(null, "unknown-number", 3)] };
  const first = await post(a.orgId, hook(), "?token=" + keys.token);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { ok: true, recorded: 1, trackingUpdated: 1 });
  assert.equal(fetched.at(-1)?.auth, "Basic " + Buffer.from(`${keys.key}:${keys.secret}`).toString("base64"));
  assert.equal(fetched.at(-1)?.url, "/shipments?batchId=1");
  await settleBackgroundEmails();
  const row = await read(byKey.id);
  assert.equal(row.trackingNumber, "1Z999AA10123456784");
  assert.equal(row.shipmentStatus, "in_transit");
  assert.equal((await read(fb.id)).trackingNumber, null);
  assert.deepEqual(await history(fb.id), []);
  assert.deepEqual(await (await post(a.orgId, hook(), "?token=" + keys.token)).json(), { ok: true, recorded: 0, trackingUpdated: 0 });

  // By the relay's HMAC: matched by tracking number.
  reply = { shipments: [shipment(null, "9400100000000000000000", 4)] };
  const relayed = await post(a.orgId, hook(), "", sign(hook(), keys.relay));
  assert.equal(relayed.status, 200);
  assert.deepEqual(await relayed.json(), { ok: true, recorded: 1, trackingUpdated: 0 });
  assert.equal((await read(byNumber.id)).shipmentStatus, "in_transit");
  assert.deepEqual((await history(byNumber.id)).map(e => e.source), ["shipstation"]);

  // ShipStation down: a 503 so it retries; its refusal of our credentials: a 400.
  status = 503;
  assert.equal((await post(a.orgId, hook(), "?token=" + keys.token)).status, 503);
  status = 401;
  assert.equal((await post(a.orgId, hook(), "?token=" + keys.token)).status, 400);
  await settleBackgroundEmails();
  assert.ok(mailbox.sent.every(m => !m.subject.includes("delivered")));
});
