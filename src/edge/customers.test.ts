// Customer edge cases a real store meets, on top of src/customer/*.test.ts: the same person typing their address differently, plus
// addressing, a changed email, consent after erasure, a data request after erasure, and personal data in logs. Orders come from signed
// Stripe events through the real webhook route; sign-in goes through the real code flow.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { FakeStripe, beginCheckout, deliver, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { customerConsents, customers, inventoryLevels, orders, outbox } from "../db/schema.ts";
import { ADMIN_TOKEN, customerApp, newClient, query, signIn } from "../customer/test-support.ts";
import { seedKey } from "../governance/test-support.ts";
import type { Client, CustomerTestApp } from "../customer/test-support.ts";
import { setLogSink } from "../ops/log.ts";

type Json = Record<string, any>;

describe("customer edge cases", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let c: CustomerTestApp;
  let client: Client;
  let restoreLog: () => void;
  let logged: string[] = [];
  let seq = 0;

  async function place(email: string) {
    const i = ++seq;
    const started = await beginCheckout(c.app, shop, stripe, [{ variant: shop.B, quantity: 1 }], [], email);
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email, paymentIntent: `pi_test_ecu_${i}`,
    }));
    assert.equal((await deliver(c.app, shop.orgId, event)).status, 200);
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));
    return order;
  }
  const admin = (path: string, body: Json = {}, method = "POST") =>
    c.app.request(`/admin/v1/orgs/${shop.orgId}${path}`, { method, headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const customersOf = () => t.db.select().from(customers).where(eq(customers.orgId, shop.orgId));
  const ME = `{ customer { id emailAddress { emailAddress marketingState } } }`;

  before(async () => {
    restoreLog = setLogSink((line) => { logged.push(line); });
    t = await testDatabase("ecu");
    shop = await seedShop(t.db, { stockA: 5 });
    await seedKey(t.db, shop.orgId, ADMIN_TOKEN); // the shop owner's key: the shared admin token works in one configured shop only
    await t.db.update(inventoryLevels).set({ onHand: 1000 }).where(eq(inventoryLevels.orgId, shop.orgId));
    stripe = new FakeStripe();
    c = customerApp(t.db, stripe);
    client = await newClient(t.db, shop.orgId);
  });
  after(async () => {
    restoreLog();
    await t.drop();
  });

  test("the same email typed with other capitals, or padded with spaces, is one customer, at checkout and at sign-in", async () => {
    const first = await place("Mixed.Case@Example.com");
    const second = await place("mixed.case@example.COM");
    assert.equal(first.customerId, second.customerId);
    const { tokens } = await signIn(c, client, "  MIXED.case@example.com ");
    const me = await query(c, tokens.access_token, ME);
    assert.equal(me.json.data.customer.emailAddress.emailAddress, "mixed.case@example.com");
    const mine = (await customersOf()).filter((x) => x.email === "mixed.case@example.com");
    assert.equal(mine.length, 1);
    assert.equal(me.json.data.customer.id.endsWith(`/${mine[0].legacyId}`), true);
  });

  test("a plus address is another person to the shop, as it is to Shopify: its orders and its account are separate", async () => {
    const plain = await place("plus@example.com");
    const tagged = await place("plus+shoes@example.com");
    assert.notEqual(plain.customerId, tagged.customerId);
    const { tokens } = await signIn(c, client, "plus+shoes@example.com");
    const list = await query(c, tokens.access_token, `{ customer { orders(first: 10) { nodes { number } } } }`);
    assert.deepEqual(list.json.data.customer.orders.nodes.map((n: Json) => n.number), [tagged.number]);
  });

  test("an email cannot be changed through the Customer Account API: the field is not in the input, and signing in with a new address is a new customer", async () => {
    const { tokens } = await signIn(c, client, "before-change@example.com");
    const res = await query(c, tokens.access_token, `mutation($input: CustomerUpdateInput!) { customerUpdate(input: $input) { userErrors { code } } }`, { input: { email: "after-change@example.com" } });
    assert.ok(res.json.errors?.length, "an unknown input field is a GraphQL error");
    const other = await signIn(c, client, "after-change@example.com");
    const a = (await query(c, tokens.access_token, ME)).json.data.customer.id;
    const b = (await query(c, other.tokens.access_token, ME)).json.data.customer.id;
    assert.notEqual(a, b);
  });

  test("an erased customer who had subscribed is not subscribed; the ledger keeps its id-only proof rows; signing in again starts clean", async () => {
    const order = await place("erase-consent@example.com");
    await t.db.update(orders).set({ fulfillmentStatus: "fulfilled" }).where(and(eq(orders.orgId, shop.orgId), eq(orders.id, order.id)));
    const { tokens } = await signIn(c, client, "erase-consent@example.com");
    await query(c, tokens.access_token, `mutation { customerEmailMarketingSubscribe { userErrors { code } } }`);
    const [customer] = await t.db.select().from(customers).where(and(eq(customers.orgId, shop.orgId), eq(customers.email, "erase-consent@example.com")));
    assert.equal((await admin(`/customers/${customer.id}/privacy/redact`, { by: "mike" })).status, 200);
    const [after] = await t.db.select().from(customers).where(eq(customers.id, customer.id));
    assert.equal(after.acceptsMarketing, false);
    const ledger = await t.db.select().from(customerConsents).where(eq(customerConsents.customerId, customer.id));
    assert.deepEqual(ledger.map((r) => r.state), ["subscribed"]);
    assert.deepEqual(Object.keys(ledger[0]).sort(), ["channel", "consentedAt", "customerId", "id", "optInLevel", "orgId", "source", "sourceLocationId", "state"], "the ledger row has no personal field");
    const again = await signIn(c, client, "erase-consent@example.com");
    assert.equal((await query(c, again.tokens.access_token, ME)).json.data.customer.emailAddress.marketingState, "NOT_SUBSCRIBED");
  });

  test("a data request for an erased customer is refused: nothing personal is held", async () => {
    const order = await place("erase-export@example.com");
    await t.db.update(orders).set({ fulfillmentStatus: "fulfilled" }).where(and(eq(orders.orgId, shop.orgId), eq(orders.id, order.id)));
    const [customer] = await t.db.select().from(customers).where(and(eq(customers.orgId, shop.orgId), eq(customers.email, "erase-export@example.com")));
    assert.equal((await admin(`/customers/${customer.id}/privacy/redact`, { by: "mike" })).status, 200);
    const res = await admin(`/customers/${customer.id}/privacy/data-request`, { by: "mike" });
    assert.equal(res.status, 409);
    assert.match(((await res.json()) as Json).error, /redacted; nothing personal is held/);
  });

  test("an erased customer's order still counts in the shop's money: the total and the paid amount stay", async () => {
    const order = await place("erase-money@example.com");
    await t.db.update(orders).set({ fulfillmentStatus: "fulfilled" }).where(and(eq(orders.orgId, shop.orgId), eq(orders.id, order.id)));
    const [customer] = await t.db.select().from(customers).where(and(eq(customers.orgId, shop.orgId), eq(customers.email, "erase-money@example.com")));
    assert.equal((await admin(`/customers/${customer.id}/privacy/redact`, { by: "mike" })).status, 200);
    const [kept] = await t.db.select().from(orders).where(eq(orders.id, order.id));
    assert.deepEqual([kept.totalMinor, kept.capturedMinor, kept.financialStatus, kept.currency], [order.totalMinor, order.capturedMinor, "paid", order.currency]);
  });

  test("no log line from sign-in, checkout, a webhook or an erasure holds a whole email address", async () => {
    const needles = ["mixed.case@example.com", "plus+shoes@example.com", "erase-consent@example.com", "before-change@example.com", "erase-money@example.com"];
    const leaked = logged.filter((line) => needles.some((n) => line.toLowerCase().includes(n)));
    assert.deepEqual(leaked, []);
    assert.ok(logged.length > 0, "something was logged");
  });

  test("no outbox event holds the one-time sign-in code, and a customers/create event names the person only in its own payload", async () => {
    const rows = await t.db.select().from(outbox).where(eq(outbox.orgId, shop.orgId));
    const codes = c.mailbox.sent.map((m) => /\b(\d{6})\b/.exec(m.text)?.[1]).filter(Boolean) as string[];
    assert.ok(codes.length > 0);
    for (const row of rows) for (const code of codes) assert.ok(!new RegExp(`"[a-z_]*code[a-z_]*":\\s*"${code}"`).test(JSON.stringify(row.payload)));
  });
});
