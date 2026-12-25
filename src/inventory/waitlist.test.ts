// The back-in-stock waitlist (db/0892) on a real Postgres: the storefront subscribe route, the restock that notifies once, the admin demand view and
// removal, erasure, and tenant isolation under a NOSUPERUSER NOBYPASSRLS role.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { world } from "../bundles/test-support.ts";
import type { World } from "../bundles/test-support.ts";
import { releaseCheckout } from "../checkout/release.ts";
import { fakeDeps, seedShop } from "../checkout/test-support.ts";
import { redactCustomer } from "../customer/privacy.ts";
import { withOrg } from "../db/org-scope.ts";
import { withTx } from "../db/client.ts";
import { isPolicyViolation, restrictedTestDatabase } from "../db/rls-test-support.ts";
import { backInStockSubscriptions, locations } from "../db/schema.ts";
import { deliverEmails } from "../email/deliver.ts";
import type { EmailMessage, EmailTransport } from "../email/transport.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";

const TAG = "waitlist";

describe("back-in-stock waitlist", () => {
  let w: World;
  let restoreLog: () => void;
  let storefront: Awaited<ReturnType<typeof createApp>>;
  let mug: Awaited<ReturnType<World["product"]>>;
  let cap: Awaited<ReturnType<World["product"]>>;
  const sent: EmailMessage[] = [];
  const transport: EmailTransport = { name: "recording", async send(message) { sent.push(message); } };

  const subscribe = (body: Record<string, unknown>, token: string | null = `storefront-token-for-lane-b-${TAG}`) =>
    storefront.request("/storefront/v1/back-in-stock", {
      method: "POST", headers: { "content-type": "application/json", ...(token ? { "x-shopify-storefront-access-token": token } : {}) }, body: JSON.stringify(body),
    });
  const rows = async (variantId: string) => (await w.t.pool.query(
    "select email, status, notified_at from base.cm__back_in_stock_subscriptions where org_id = $1 and variant_id = $2 order by created_at, id", [w.shop.orgId, variantId])).rows;
  const adjust = async (variantId: string, delta: number) => {
    const res = await w.api("POST", "/inventory/adjustments", { reason: "correction", name: "available", changes: [{ delta, inventoryItemId: variantId, locationId: w.shop.locationId }] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  };
  const mail = () => deliverEmails(w.t.db, { transport, from: "Shop <shop@example.test>", allowedRecipients: null, publicUrl: "http://archway.test", storefrontUrl: "https://shop.example" }, { limit: 100 });

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world(TAG);
    storefront = await createApp(w.t.db, fakeDeps(w.stripe));
    mug = await w.product("Mug <b>Pro</b>", "mug", { priceMinor: 1200, stock: 0 });
    cap = await w.product("Cap", "cap", { priceMinor: 1500, stock: 10 });
  });
  after(async () => { await w.t.drop(); restoreLog(); });

  test("subscribing to an out-of-stock variant is idempotent, and an in-stock, unknown or malformed request is refused", async () => {
    const variantId = mug.variants[0].id;
    const first = await subscribe({ variantId, email: "Ada@Example.test" });
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { subscribed: true });
    const again = await subscribe({ variantId: mug.variants[0].gid, email: " ada@example.TEST " });
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), { subscribed: true });
    assert.equal((await rows(variantId)).length, 1, "one waiting row per shopper and variant");
    assert.equal((await subscribe({ variantId, email: "bo@example.test" })).status, 200);

    assert.equal((await subscribe({ variantId: cap.variants[0].id, email: "ada@example.test" })).status, 409, "in stock");
    assert.equal((await subscribe({ variantId, email: "not-an-email" })).status, 400);
    assert.equal((await subscribe({ variantId: randomUUIDv7(), email: "ada@example.test" })).status, 404);
    assert.equal((await subscribe({ variantId, email: "ada@example.test" }, "wrong-token")).status, 401);
    assert.equal((await subscribe({ variantId, email: "ada@example.test" }, null)).status, 401);
    assert.equal((await rows(variantId)).length, 2);
  });

  test("a restock marks the waiting shoppers notified and queues one email each; a second restock tells nobody again", async () => {
    const variantId = mug.variants[0].id;
    await adjust(variantId, 5);
    const after1 = await rows(variantId);
    assert.deepEqual(after1.map((r) => r.status), ["notified", "notified"]);
    assert.ok(after1.every((r) => r.notified_at));
    assert.equal((await w.outbox("back_in_stock/notify")).length, 2);

    const result = await mail();
    assert.equal(result.sent, 2, JSON.stringify(result));
    const ada = sent.find((m) => m.to === "Ada@Example.test");
    assert.ok(ada, JSON.stringify(sent.map((m) => m.to)));
    assert.match(ada.subject, /is back in stock/);
    assert.ok(ada.html.includes("Mug &lt;b&gt;Pro&lt;/b&gt;"), "the product title is escaped");
    assert.ok(!ada.html.includes("<b>Pro</b>"));
    assert.ok(ada.html.includes("https://shop.example/products/mug"), "links to the product");

    await adjust(variantId, 5);
    assert.equal((await w.outbox("back_in_stock/notify")).length, 2, "5 -> 10 notifies nobody");
    assert.equal((await mail()).claimed, 0);

    // Back to zero: the notified shoppers are not on the list, so a new subscription is needed (and accepted again).
    await adjust(variantId, -10);
    assert.equal((await subscribe({ variantId, email: "ada@example.test" })).status, 200);
    assert.deepEqual((await rows(variantId)).map((r) => r.status), ["notified", "notified", "waiting"]);
    await adjust(variantId, 3);
    assert.equal((await w.outbox("back_in_stock/notify")).length, 3);
  });

  test("stock arriving at a second location notifies, and a purchase-order-style incoming receipt does too", async () => {
    const hat = await w.product("Hat", "hat", { priceMinor: 900, stock: 0 });
    const variantId = hat.variants[0].id;
    assert.equal((await subscribe({ variantId, email: "cy@example.test" })).status, 200);
    const annex = await w.secondLocation("Back room");
    assert.equal((await w.api("POST", "/inventory/adjustments", { reason: "correction", name: "incoming", changes: [{ delta: 4, inventoryItemId: variantId, locationId: annex }] })).status, 200);
    assert.deepEqual((await rows(variantId)).map((r) => r.status), ["waiting"], "stock that is only on its way is not sellable");
    const received = await w.api("POST", "/inventory/incoming/receive", { inventoryItemId: variantId, locationId: annex, quantity: 4 });
    assert.equal(received.status, 200, JSON.stringify(received.body));
    assert.deepEqual((await rows(variantId)).map((r) => r.status), ["notified"]);
  });

  test("the admin sees demand per variant; addresses only with includeSubscribers and the personal-data right; removal is a governed delete", async () => {
    const tee = await w.product("Tee", "tee-wl", { priceMinor: 1000, stock: 0 });
    const variantId = tee.variants[0].id;
    for (const email of ["d1@example.test", "d2@example.test", "d3@example.test"]) assert.equal((await subscribe({ variantId, email })).status, 200);

    const summary = await w.api("GET", "/inventory/waitlist");
    assert.equal(summary.status, 200, JSON.stringify(summary.body));
    const top = summary.body.waitlist[0];
    assert.deepEqual({ variantId: top.variantId, productTitle: top.productTitle, waitingCount: top.waitingCount, available: top.available }, { variantId, productTitle: "Tee", waitingCount: 3, available: 0 });
    assert.ok(summary.body.waitlist.every((r: any, i: number, all: any[]) => i === 0 || all[i - 1].waitingCount >= r.waitingCount), "most waiting first");
    assert.equal(top.subscribers, undefined, "addresses are not in the summary");
    const mugRow = summary.body.waitlist.find((r: any) => r.productTitle.startsWith("Mug"));
    assert.equal(mugRow.notifiedCount, 3);

    const withSubscribers = await w.api("GET", "/inventory/waitlist?includeSubscribers=true");
    assert.deepEqual(withSubscribers.body.waitlist[0].subscribers.map((s: any) => s.email), ["d1@example.test", "d2@example.test", "d3@example.test"]);

    const staff = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Staff" });
    const agent = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: staff.id })).key;
    const asAgent = await w.asKey(agent, "GET", "/inventory/waitlist?includeSubscribers=true");
    assert.equal(asAgent.status, 200);
    assert.equal(asAgent.body.waitlist[0].waitingCount, 3, "counts are safe without personal data");
    assert.equal(asAgent.body.waitlist[0].subscribers, undefined);
    assert.ok(!JSON.stringify(asAgent.body).includes("@example.test"));

    const entry = withSubscribers.body.waitlist[0].subscribers[0];
    const removed = await w.api("DELETE", `/inventory/waitlist/${entry.id}`);
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.deepEqual((await rows(variantId)).map((r) => r.email), ["d2@example.test", "d3@example.test"]);
    assert.equal((await w.api("DELETE", `/inventory/waitlist/${entry.id}`)).status, 404);
    const agentRemove = await w.asKey(agent, "DELETE", `/inventory/waitlist/${(await rows(variantId)).length ? withSubscribers.body.waitlist[0].subscribers[1].id : entry.id}`);
    assert.equal(agentRemove.status, 200, "level 2: an agent's removal runs");
  });

  test("releasing the last reserved unit of an abandoned checkout notifies the waiting shopper", async () => {
    const lamp = await w.product("Lamp", "lamp", { priceMinor: 2000, stock: 1 });
    const variantId = lamp.variants[0].id;
    const held = await w.buy([{ gid: lamp.variants[0].gid, quantity: 1 }]);
    assert.equal((await subscribe({ variantId, email: "dee@example.test" })).status, 200, "the cart holds the last unit");
    assert.deepEqual((await rows(variantId)).map((r) => r.status), ["waiting"]);
    const before = (await w.outbox("back_in_stock/notify")).length;
    const released = await withTx(w.t.db, (tx) => releaseCheckout(tx, w.shop.orgId, held.checkoutId), { orgId: w.shop.orgId });
    assert.equal(released, true);
    assert.deepEqual((await rows(variantId)).map((r) => r.status), ["notified"]);
    assert.equal((await w.outbox("back_in_stock/notify")).length, before + 1);
  });

  test("a cancel with restock and a return restock each notify the waiting shopper", async () => {
    const vase = await w.product("Vase", "vase", { priceMinor: 3000, stock: 2 });
    const variantId = vase.variants[0].id;
    const gid = vase.variants[0].gid;
    const bought = await w.buy([{ gid, quantity: 2 }]);
    await w.pay(bought);
    const [{ number }] = (await w.t.pool.query("select number from base.cm__orders where org_id = $1 order by created_at desc limit 1", [w.shop.orgId])).rows;
    assert.equal((await subscribe({ variantId, email: "eve@example.test" })).status, 200);
    const cancelled = await w.api("POST", `/orders/${number}/cancel`, { reason: "customer", restock: true, by: "mike" });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.deepEqual((await rows(variantId)).map((r) => r.status), ["notified"], "the cancel put stock back");

    const pan = await w.product("Pan", "pan", { priceMinor: 2500, stock: 1 });
    const panId = pan.variants[0].id;
    await w.pay(await w.buy([{ gid: pan.variants[0].gid, quantity: 1 }]));
    const [{ number: panOrder }] = (await w.t.pool.query("select number from base.cm__orders where org_id = $1 order by created_at desc limit 1", [w.shop.orgId])).rows;
    const shipped = await w.api("POST", `/orders/${panOrder}/fulfillments`, {});
    assert.equal(shipped.status, 201, JSON.stringify(shipped.body));
    assert.equal((await subscribe({ variantId: panId, email: "fay@example.test" })).status, 200);
    const [{ id: lineId }] = (await w.t.pool.query("select l.id from base.cm__order_lines l join base.cm__orders o on o.org_id = l.org_id and o.id = l.order_id where o.org_id = $1 and o.number = $2", [w.shop.orgId, panOrder])).rows;
    const made = await w.api("POST", `/orders/${panOrder}/returns/create`, { returnLineItems: [{ lineItemId: lineId, quantity: 1 }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const ret = made.body.return;
    const rliId = ret.returnLineItems[0].id;
    const received = await w.api("POST", `/returns/${ret.id}/receive`, { expectedVersion: ret.version, returnLineItems: [{ returnLineItemId: rliId, quantity: 1 }] });
    assert.equal(received.status, 200, JSON.stringify(received.body));
    assert.deepEqual((await rows(panId)).map((r) => r.status), ["waiting"], "received is not restocked");
    const restocked = await w.api("POST", `/returns/${ret.id}/restock`, { expectedVersion: received.body.return.version, returnLineItems: [{ returnLineItemId: rliId, quantity: 1 }] });
    assert.equal(restocked.status, 200, JSON.stringify(restocked.body));
    assert.deepEqual((await rows(panId)).map((r) => r.status), ["notified"]);
    assert.equal((await w.outbox("back_in_stock/notify")).filter((p) => p.variant_id === panId).length, 1);
  });

  test("redacting a customer clears the subscriptions held under their address", async () => {
    const tee = await w.product("Scarf", "scarf", { priceMinor: 1000, stock: 0 });
    const variantId = tee.variants[0].id;
    const customerId = randomUUIDv7();
    await w.t.pool.query("insert into base.cm__customers (org_id, id, legacy_id, email) values ($1, $2, 990001, 'erase.me@example.test')", [w.shop.orgId, customerId]);
    assert.equal((await subscribe({ variantId, email: "Erase.Me@example.test" })).status, 200);
    assert.equal((await subscribe({ variantId, email: "other@example.test" })).status, 200);
    await withTx(w.t.db, (tx) => redactCustomer(tx, w.shop.orgId, customerId, { by: "test", reason: null }, true, new Date()), { orgId: w.shop.orgId });
    assert.deepEqual((await rows(variantId)).map((r) => r.email), ["other@example.test"]);
    // An erased address cannot rejoin, and the answer is the same as for any other.
    const rejoin = await subscribe({ variantId, email: "erase.me@example.test" });
    assert.equal(rejoin.status, 200);
    assert.deepEqual((await rows(variantId)).map((r) => r.email), ["other@example.test"]);
  });

  test("the subscribe route is rate limited per address", async () => {
    const variantId = mug.variants[0].id;
    await adjust(variantId, -13).catch(() => undefined);
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) statuses.push((await subscribe({ variantId: randomUUIDv7(), email: "flood@example.test" })).status);
    assert.ok(statuses.includes(429), statuses.join(","));
  });

  test("variants/in_stock emits strictly on <=0 -> >0 online sellable transitions even with zero waitlist rows, and ignores >0 -> >0 or offline locations", async () => {
    const bowl = await w.product("Bowl", "bowl-instock", { priceMinor: 1800, stock: 0 });
    const variantId = bowl.variants[0].id;
    const eventsFor = async (id: string) => (await w.outbox("variants/in_stock")).filter((p) => p.variant_id === id);

    // Offline location restock does not emit variants/in_stock.
    const offlineLoc = randomUUIDv7();
    await w.t.db.insert(locations).values({ orgId: w.shop.orgId, id: offlineLoc, name: "Warehouse Offline", fulfillsOnlineOrders: false });
    assert.equal((await w.api("POST", "/inventory/adjustments", { reason: "correction", name: "available", changes: [{ delta: 5, inventoryItemId: variantId, locationId: offlineLoc }] })).status, 200);
    assert.equal((await eventsFor(variantId)).length, 0, "offline-only stock never emits variants/in_stock");

    // 0 -> 4 at online location emits once (even with 0 waiting shoppers).
    await adjust(variantId, 4);
    const afterFirst = await eventsFor(variantId);
    assert.equal(afterFirst.length, 1);
    assert.equal(afterFirst[0].inventory_quantity, 4);
    assert.equal(afterFirst[0].old_inventory_quantity, 0);

    // 4 -> 9 does NOT emit again.
    await adjust(variantId, 5);
    assert.equal((await eventsFor(variantId)).length, 1, "4 -> 9 must not re-emit variants/in_stock");

    // Back to 0, then restocked via PUT /variants/:id/stock (cm.inventory.set): emits again.
    await adjust(variantId, -9);
    const prod = (await w.api("GET", `/products/${bowl.productId}`)).body;
    const ver = prod.variants[0].version;
    const setRes = await w.api("PUT", `/variants/${variantId}/stock`, { onHand: 2, reason: "correction", expectedVersion: ver });
    assert.equal(setRes.status, 200, JSON.stringify(setRes.body));
    const afterSet = await eventsFor(variantId);
    assert.equal(afterSet.length, 2);
    assert.equal(afterSet[1].inventory_quantity, 2);
    assert.equal(afterSet[1].old_inventory_quantity, 0);

    // Checkout release of the last reserved units (0 -> 2) emits variants/in_stock.
    const held = await w.buy([{ gid: bowl.variants[0].gid, quantity: 2 }]);
    const released = await withTx(w.t.db, (tx) => releaseCheckout(tx, w.shop.orgId, held.checkoutId), { orgId: w.shop.orgId });
    assert.equal(released, true);
    assert.equal((await eventsFor(variantId)).length, 3, "releasing last reserved units emits variants/in_stock");
  });

  test("email.backInStockDelivery='external' keeps variants/in_stock and waitlist capture while disabling Commerce restock email queuing and skipping pre-queued rows", async () => {
    // Drain any outbox emails queued by earlier tests in this shared shop before testing external cutover.
    await mail();
    const jug = await w.product("Jug", "jug-ext", { priceMinor: 2200, stock: 0 });
    const jugId = jug.variants[0].id;
    const pre = await w.product("Kettle", "kettle-ext", { priceMinor: 4200, stock: 0 });
    const preId = pre.variants[0].id;

    // Queue one back_in_stock/notify row while in default commerce mode, before switching to external.
    assert.equal((await subscribe({ variantId: preId, email: "prequeued@example.test" })).status, 200);
    await adjust(preId, 1);
    const queuedBefore = (await w.outbox("back_in_stock/notify")).filter((p) => p.variant_id === preId).length;
    assert.equal(queuedBefore, 1);

    // Switch shop to external back-in-stock delivery (e.g. Archway Campaigns).
    const patch = await w.api("PATCH", "/settings", { email: { backInStockDelivery: "external" } });
    assert.equal(patch.status, 200, JSON.stringify(patch.body));
    try {
      // Waitlist signup capture & Admin demand view still work.
      assert.equal((await subscribe({ variantId: jugId, email: "ext@example.test" })).status, 200);
      const summary = await w.api("GET", "/inventory/waitlist");
      assert.ok(summary.body.waitlist.some((r: any) => r.variantId === jugId && r.waitingCount === 1));

      const beforeNotify = (await w.outbox("back_in_stock/notify")).filter((p) => p.variant_id === jugId).length;
      const beforeWebhook = (await w.outbox("variants/in_stock")).filter((p) => p.variant_id === jugId).length;
      await adjust(jugId, 3);

      // variants/in_stock webhook still emits, while Commerce skips queuing back_in_stock/notify and leaves row waiting.
      assert.equal((await w.outbox("variants/in_stock")).filter((p) => p.variant_id === jugId).length, beforeWebhook + 1);
      assert.equal((await w.outbox("back_in_stock/notify")).filter((p) => p.variant_id === jugId).length, beforeNotify);
      assert.deepEqual((await rows(jugId)).map((r) => r.status), ["waiting"]);

      // Any pre-queued back_in_stock/notify row from before cutover is skipped by deliverEmails without sending.
      const sentBefore = sent.length;
      const delivery = await mail();
      assert.equal(delivery.sent, 0);
      assert.ok(delivery.skipped >= 1, JSON.stringify(delivery));
      assert.equal(sent.length, sentBefore);
      const { rows: ob } = await w.t.pool.query(
        "select last_error from base.cm__outbox where org_id = $1 and topic = 'back_in_stock/notify' and payload->>'variant_id' = $2",
        [w.shop.orgId, preId],
      );
      assert.match(ob[0].last_error, /external provider/i);
    } finally {
      await w.api("PATCH", "/settings", { email: { backInStockDelivery: null } });
    }
  });
});

test("waitlist rows are isolated per shop under forced row-level security", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "waitlist_rls", { max: 1 });
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);
  await admin.pool.query("update base.cm__inventory_levels set on_hand = 0 where org_id in ($1, $2)", [a.orgId, b.orgId]);
  const insert = (orgId: string, variantId: string, email: string) =>
    withTx(app.db, (tx) => tx.insert(backInStockSubscriptions).values({ orgId, id: randomUUIDv7(), variantId, email, emailNormalized: email }), { orgId });
  await insert(a.orgId, a.A.id, "a@example.test");
  await insert(b.orgId, b.A.id, "b@example.test");

  const seen = async (orgId: string) => (await withOrg(orgId, () => app.db.select({ email: backInStockSubscriptions.email }).from(backInStockSubscriptions))).map((r) => r.email);
  assert.deepEqual(await seen(a.orgId), ["a@example.test"]);
  assert.deepEqual(await seen(b.orgId), ["b@example.test"]);
  assert.deepEqual(await app.db.select({ email: backInStockSubscriptions.email }).from(backInStockSubscriptions), [], "no org, no rows");
  // A write that names another shop's org is refused by the policy, not filtered.
  await assert.rejects(
    withTx(app.db, (tx) => tx.insert(backInStockSubscriptions).values({ orgId: b.orgId, id: randomUUIDv7(), variantId: b.B.id, email: "y", emailNormalized: "y" }), { orgId: a.orgId }),
    (error) => isPolicyViolation((error as { cause?: unknown }).cause ?? error),
  );
  const flags = (await admin.pool.query("select relrowsecurity, relforcerowsecurity from pg_class where oid = 'base.cm__back_in_stock_subscriptions'::regclass")).rows[0];
  assert.deepEqual(flags, { relrowsecurity: true, relforcerowsecurity: true });
});
