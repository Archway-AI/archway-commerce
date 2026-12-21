// L1 (SECURITY-REVIEW.md): an order-status link has a validity window and a per-order revocation, and a signed-in customer always gets a fresh one.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { FakeStripe, beginCheckout, deliver, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { inventoryLevels, orders, outbox } from "../db/schema.ts";
import { seedKey } from "../governance/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, customerApp, newClient, query, signIn } from "./test-support.ts";
import type { Client, CustomerTestApp } from "./test-support.ts";

type Json = Record<string, any>;
const DAY = 86_400_000;

describe("order status links (L1)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let c: CustomerTestApp;
  let client: Client;
  let restoreLog: () => void;
  let seq = 0;

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("statuslink");
    shop = await seedShop(t.db, { stockA: 5 });
    await seedKey(t.db, shop.orgId, ADMIN_TOKEN);
    await t.db.update(inventoryLevels).set({ onHand: 1000 }).where(eq(inventoryLevels.orgId, shop.orgId));
    stripe = new FakeStripe();
    c = customerApp(t.db, stripe);
    client = await newClient(t.db, shop.orgId);
  });
  after(async () => { restoreLog(); await t.drop(); });

  async function place(email: string) {
    const i = ++seq;
    const started = await beginCheckout(c.app, shop, stripe, [{ variant: shop.B, quantity: 1 }], [], email);
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), paymentStatus: "paid", email, paymentIntent: `pi_sl_${i}`,
    }));
    assert.equal((await deliver(c.app, shop.orgId, event)).status, 200);
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));
    return order;
  }
  /** What a signed-in customer is given now: the authenticated way to a status link. */
  async function freshLink(email: string, legacyId: bigint) {
    const { tokens } = await signIn(c, client, email);
    const url = (await query(c, tokens.access_token, "query($id: ID!) { order(id: $id) { statusPageUrl } }", { id: `gid://shopify/Order/${legacyId}` })).json.data.order.statusPageUrl as string;
    return url.replace("http://archway.test", "");
  }
  const open = async (path: string) => (await c.app.request(path)).status;
  const revoke = (order: { number: number }) =>
    c.app.request(`/admin/v1/orgs/${shop.orgId}/orders/${order.number}/status-links/revoke`, { method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" }, body: "{}" });

  test("a link opens inside its window, names its expiry, and refuses a longer one or none", async () => {
    const order = await place("window@example.com");
    const link = await freshLink("window@example.com", order.legacyId);
    assert.match(link, /\?sig=[A-Za-z0-9_-]+&exp=\d+$/);
    assert.equal(await open(link), 200);
    assert.equal(await open(link.replace(/&exp=\d+$/, `&exp=${Math.floor((c.clock.now + 400 * DAY) / 1000)}`)), 404, "the expiry cannot be moved");
    assert.equal(await open(link.replace(/&exp=\d+$/, "")), 404, "a link with no expiry (an old one) is not accepted");
  });

  test("a link stops working after its window, and the signed-in customer gets a new one", async () => {
    const order = await place("old@example.com");
    const link = await freshLink("old@example.com", order.legacyId);
    c.clock.now += 91 * DAY;
    assert.equal(await open(link), 404, "an emailed link older than its window is dead");
    const renewed = await freshLink("old@example.com", order.legacyId);
    assert.notEqual(renewed, link);
    assert.equal(await open(renewed), 200, "authenticated access still reaches the order");
  });

  test("revoking one order's links kills every link already sent for it and nothing else", async () => {
    const mine = await place("revoke@example.com");
    const other = await place("revoke@example.com");
    const sent = await freshLink("revoke@example.com", mine.legacyId);
    const kept = await freshLink("revoke@example.com", other.legacyId);
    const res = await revoke(mine);
    assert.equal(res.status, 200, JSON.stringify(await res.json()));
    assert.equal(await open(sent), 404);
    assert.equal(await open(kept), 200, "another order's link is untouched");
    assert.equal(await open(await freshLink("revoke@example.com", mine.legacyId)), 200, "a signed-in customer gets a working link after a revocation");
    const events = await t.db.select().from(outbox).where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, "orders/status_links_revoked")));
    assert.equal(events.length, 1);
    assert.equal((events[0].payload as Json).id, Number(mine.legacyId));
  });
});
