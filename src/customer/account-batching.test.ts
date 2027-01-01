// Verifies Customer Account GraphQL batching (tickBatch), unedited order_edits skip, withReadOnlyOrgTx,
// per-session rate limiting on GraphQL & returns API, signed return-link failure throttling, CSRF on return
// form POSTs, and OAuth /revoke failure throttling.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { and, eq } from "drizzle-orm";
import pg from "pg";
import { FakeStripe, beginCheckout, deliver, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { orderEdits, orders } from "../db/schema.ts";
import { seedKey } from "../governance/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import { customerRoutes } from "./routes.ts";
import { orderStatusLink } from "./crypto.ts";
import { ADMIN_TOKEN, SECRET, SHOP_ID, basic, customerApp, form, hidden, newClient, query, signIn } from "./test-support.ts";
import type { Client, CustomerTestApp } from "./test-support.ts";

describe("customer account batching, read-only tx, rate limits, and return-portal CSRF", () => {
  let dbCtx: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let cApp: CustomerTestApp;
  let client: Client;
  let restoreLog: () => void;
  let seq = 0;

  async function placeOrder(email: string) {
    const i = ++seq;
    const c = await beginCheckout(cApp.app, shop, stripe, [{ variant: shop.B, quantity: 2 }], [], email);
    const pi = `pi_batch_${i}`;
    const ev = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: pi, email,
    }));
    assert.equal((await deliver(cApp.app, shop.orgId, ev)).status, 200);
    const [order] = await dbCtx.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripePaymentIntentId, pi)));
    return order;
  }

  before(async () => {
    restoreLog = setLogSink(() => {});
    dbCtx = await testDatabase("cust_batch");
    shop = await seedShop(dbCtx.db, { stockA: 50, stockB: 50 });
    await seedKey(dbCtx.db, shop.orgId, ADMIN_TOKEN);
    stripe = new FakeStripe();
    cApp = customerApp(dbCtx.db, stripe);
    client = await newClient(dbCtx.db, shop.orgId);
  });

  after(async () => {
    restoreLog();
    await dbCtx.drop();
  });

  test("batches Order.lineItems, fulfillments, refunds, transactions via tickBatch and skips order_edits when unedited", async () => {
    type OrderBatchNode = {
      id: string;
      name: string;
      totalPrice: { amount: string; currencyCode: string };
      lineItems: { nodes: { title: string; quantity: number; refundableQuantity: number }[] };
      fulfillments: { nodes: { status: string }[] };
      refunds: { totalRefunded: { amount: string } }[];
      transactions: { kind: string; status: string; transactionAmount: { presentmentMoney: { amount: string } } }[];
    };
    const email = "batcher@example.com";
    const createdOrders = [];
    for (let i = 0; i < 5; i++) {
      createdOrders.push(await placeOrder(email));
    }
    const { tokens } = await signIn(cApp, client, email);

    const executedSql: string[] = [];
    const origQuery = dbCtx.pool.query;
    dbCtx.pool.query = new Proxy(origQuery, {
      apply(target, thisArg, args) {
        const first = args[0];
        const text = typeof first === "string"
          ? first
          : first && typeof first === "object" && "text" in first && typeof first.text === "string"
            ? first.text
            : "";
        executedSql.push(text);
        return Reflect.apply(target, thisArg, args);
      },
    });

    try {
      const res = await query(cApp, tokens.access_token, `
        query BatchOrders {
          customer {
            orders(first: 5) {
              nodes {
                id
                name
                totalPrice { amount currencyCode }
                lineItems(first: 5) { nodes { title quantity refundableQuantity } }
                fulfillments(first: 5) { nodes { status } }
                refunds { totalRefunded { amount } }
                transactions { kind status transactionAmount { presentmentMoney { amount } } }
              }
            }
          }
        }
      `);
      assert.equal(res.status, 200);
      assert.equal(res.json.errors, undefined, JSON.stringify(res.json.errors));
      const nodes = res.json.data.customer.orders.nodes as OrderBatchNode[];
      assert.equal(nodes.length, 5);
      for (const n of nodes) {
        assert.equal(n.lineItems.nodes.length, 1);
        assert.equal(n.lineItems.nodes[0].quantity, 2);
        assert.equal(n.lineItems.nodes[0].refundableQuantity, 2);
        assert.ok(n.transactions.length >= 1);
      }

      const countTable = (table: string) => executedSql.filter((s) => s.includes(table)).length;
      assert.equal(countTable("cm__order_edits"), 0, "unedited orders must skip cm__order_edits entirely");
      assert.equal(countTable("cm__order_lines"), 1, "5 orders must batch into 1 cm__order_lines query");
      assert.equal(countTable("cm__fulfillments"), 1, "5 orders must batch into 1 cm__fulfillments query");
      assert.equal(countTable("cm__refunds"), 2, "5 orders must batch refunds (1 for line refundableQuantity + 1 for Order.refunds)");
      assert.equal(countTable("cm__payment_transactions"), 1, "5 orders must batch into 1 cm__payment_transactions query");

      // Once one order is edited, totalPrice reflects its order_edits delta cleanly.
      const target = createdOrders[0]!;
      const now = new Date();
      await dbCtx.db.insert(orderEdits).values({
        orgId: shop.orgId,
        id: crypto.randomUUID(),
        orderId: target.id,
        actor: "staff",
        note: "price adjustment",
        changes: [],
        priceDifferenceMinor: 250n,
        taxDifferenceMinor: 0n,
        allocatedPaidMinor: 0n,
        createdAt: now,
      });
      await dbCtx.db.update(orders).set({ editedAt: now }).where(and(eq(orders.orgId, shop.orgId), eq(orders.id, target.id)));

      executedSql.length = 0;
      const editedRes = await query(cApp, tokens.access_token, `
        query EditedOrderTotal {
          customer {
            orders(first: 5) {
              nodes { name totalPrice { amount } }
            }
          }
        }
      `);
      assert.equal(editedRes.status, 200);
      assert.equal(editedRes.json.errors, undefined);
      assert.equal(countTable("cm__order_edits"), 1, "edited order queries cm__order_edits once");
      const editedNode = (editedRes.json.data.customer.orders.nodes as Array<{ name: string; totalPrice: { amount: string } }>)
        .find((n) => n.name === `#${target.number}`)!;
      assert.equal(Number(editedNode.totalPrice.amount), Number(target.totalMinor + 250n) / 100);
    } finally {
      dbCtx.pool.query = origQuery;
    }
  });

  test("enforces CSRF on POST /account/returns/submit and POST /orders/status/:orgId/:legacyId/return", async () => {
    const order = await placeOrder("csrf-returns@example.com");
    const signedUrl = new URL(orderStatusLink(cApp.deps.publicUrl, SECRET, order, cApp.deps.now()));
    const signedReturnPath = `${signedUrl.pathname}/return${signedUrl.search}`;

    for (const path of ["/account/returns/submit", signedReturnPath]) {
      const crossSite = await cApp.app.request(path, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "cross-site" },
        body: form({ lineCount: "0" }),
      });
      assert.equal(crossSite.status, 403, `cross-site POST to ${path} must return 403`);

      const evilOrigin = await cApp.app.request(path, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example" },
        body: form({ lineCount: "0" }),
      });
      assert.equal(evilOrigin.status, 403, `foreign origin POST to ${path} must return 403`);
    }
  });

  test("enforces deployment limiter across signed return links, /oauth/revoke, customer GraphQL, and customer returns API", async () => {
    const tightLimiter = (spec: Parameters<typeof makeLimiter>[0]) => makeLimiter({ ...spec, max: 3 });
    const app = customerRoutes(dbCtx.db, cApp.deps, tightLimiter);

    // 1. Failed-signature rate limit on GET and POST /orders/status/:orgId/:legacyId/return
    const badPath = `/orders/status/${shop.orgId}/999999/return?sig=bad&exp=9999999999`;
    const envGet = { incoming: { socket: { remoteAddress: "198.51.100.41" } } };
    for (let i = 0; i < 3; i++) assert.equal((await app.request(badPath, undefined, envGet)).status, 404);
    assert.equal((await app.request(badPath, undefined, envGet)).status, 429);

    const envPost = { incoming: { socket: { remoteAddress: "198.51.100.42" } } };
    const sameSite = { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" };
    for (let i = 0; i < 3; i++) assert.equal((await app.request(badPath, { method: "POST", headers: sameSite, body: form({}) }, envPost)).status, 404);
    assert.equal((await app.request(badPath, { method: "POST", headers: sameSite, body: form({}) }, envPost)).status, 429);

    // 2. Failure throttling on POST /authentication/:shopId/oauth/revoke
    const revokePath = `/authentication/${client.shop}/oauth/revoke`;
    const envRevoke = { incoming: { socket: { remoteAddress: "198.51.100.43" } } };
    for (let i = 0; i < 3; i++) {
      const r = await app.request(revokePath, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", authorization: basic({ ...client, clientSecret: "wrong-secret" }) },
        body: form({ token: "shcat_fake" }),
      }, envRevoke);
      assert.equal(r.status, 401);
    }
    const throttledRevoke = await app.request(revokePath, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: basic({ ...client, clientSecret: "wrong-secret" }) },
      body: form({ token: "shcat_fake" }),
    }, envRevoke);
    assert.equal(throttledRevoke.status, 429);
    assert.ok(Number(throttledRevoke.headers.get("retry-after")) >= 1);

    // 3. Per-session throttling on Customer Account GraphQL and Customer Account returns API
    const { tokens } = await signIn(cApp, client, "ratelimited@example.com");
    const gqlPath = `/${SHOP_ID}/account/customer/api/2026-10/graphql`;
    for (let i = 0; i < 3; i++) {
      const r = await app.request(gqlPath, {
        method: "POST",
        headers: { authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json" },
        body: JSON.stringify({ query: "{ customer { id } }" }),
      });
      assert.equal(r.status, 200);
    }
    const gqlBlocked = await app.request(gqlPath, {
      method: "POST",
      headers: { authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ query: "{ customer { id } }" }),
    });
    assert.equal(gqlBlocked.status, 429);
    assert.ok(Number(gqlBlocked.headers.get("retry-after")) >= 1);

    const returnsPath = `/${SHOP_ID}/account/customer/api/returns/orders/999999`;
    for (let i = 0; i < 3; i++) {
      const r = await app.request(returnsPath, { headers: { authorization: `Bearer ${tokens.access_token}` } });
      assert.equal(r.status, 404);
    }
    const retBlocked = await app.request(returnsPath, { headers: { authorization: `Bearer ${tokens.access_token}` } });
    assert.equal(retBlocked.status, 429);
    assert.ok(Number(retBlocked.headers.get("retry-after")) >= 1);
  });

  test("order status, account portal, and returns portal GET handlers share read-only transactions under forced RLS with zero pg.Client overlaps", async (t) => {
    const restore = setLogSink(() => {});
    t.after(restore);
    const { admin, app: { db } } = await restrictedTestDatabase(t, "cust_portal_ro");
    await admin.pool.query(readFileSync(new URL("../../db/activation/tenant_rls.sql", import.meta.url), "utf8"));
    const rlsShop = await seedShop(admin.db, { stockA: 10, stockB: 10 });
    const rlsStripe = new FakeStripe();
    const rlsApp = customerApp(db, rlsStripe);
    const rlsClient = await newClient(admin.db, rlsShop.orgId);

    // Seed one paid order via the real webhook pipeline.
    const email = "rls-portal@example.com";
    const started = await beginCheckout(rlsApp.app, rlsShop, rlsStripe, [{ variant: rlsShop.B, quantity: 2 }], [], email);
    const ev = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: rlsShop.orgId, sessionId: started.sessionId,
      amountTotal: Number(started.checkout.totalMinor), paymentIntent: "pi_rls_portal_1", email,
    }));
    assert.equal((await deliver(rlsApp.app, rlsShop.orgId, ev)).status, 200);
    const [order] = await admin.db.select().from(orders).where(and(eq(orders.orgId, rlsShop.orgId), eq(orders.stripePaymentIntentId, "pi_rls_portal_1")));

    // Sign into both the hosted account portal (cookie) and Customer Account OAuth (Bearer token).
    const sameSite = { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" };
    const loginPage = await rlsApp.app.request(`/account/login?orgId=${rlsShop.orgId}`);
    assert.equal(loginPage.status, 200);
    const codePage = await rlsApp.app.request("/account/login/email", { method: "POST", headers: sameSite, body: form({ ctx: hidden(await loginPage.text(), "ctx"), email }) });
    assert.equal(codePage.status, 200);
    const codeDone = await rlsApp.app.request("/account/login/code", { method: "POST", headers: sameSite, body: form({ ctx: hidden(await codePage.text(), "ctx"), code: rlsApp.mailbox.codeFor(email) }) });
    assert.equal(codeDone.status, 303);
    const cookie = /archway_account=[^;]+/.exec(codeDone.headers.get("set-cookie") ?? "")![0];
    const { tokens } = await signIn(rlsApp, rlsClient, email);

    // Watch pg.Client.prototype.query for overlaps, DeprecationWarnings, and BEGIN READ ONLY usage.
    const active = new WeakMap<pg.Client, number>();
    const counts = { overlaps: 0, warnings: 0, readOnlyBegins: 0 };
    const onWarning = (err: Error) => {
      if (err.name === "DeprecationWarning" && err.message.includes("Calling client.query()")) counts.warnings++;
    };
    process.on("warning", onWarning);
    const originalQuery = pg.Client.prototype.query;
    pg.Client.prototype.query = new Proxy(originalQuery, {
      apply(target, client: pg.Client, args) {
        const first = args[0];
        const sqlText = typeof first === "string" ? first : typeof (first as { text?: unknown })?.text === "string" ? (first as { text: string }).text : "";
        if (/^\s*begin\s+read\s+only\b/i.test(sqlText)) counts.readOnlyBegins++;
        const pending = active.get(client) ?? 0;
        if (pending) counts.overlaps++;
        active.set(client, pending + 1);
        const done = () => active.set(client, active.get(client)! - 1);
        const cb = args.at(-1);
        if (typeof cb === "function") {
          args[args.length - 1] = (...vals: unknown[]) => { done(); return cb(...vals); };
        }
        const res = Reflect.apply(target, client, args);
        if (res instanceof Promise) res.then(done, done);
        return res;
      },
    });
    t.after(() => {
      pg.Client.prototype.query = originalQuery;
      process.off("warning", onWarning);
    });

    const signed = new URL(orderStatusLink(rlsApp.deps.publicUrl, SECRET, order, rlsApp.deps.now()));
    const endpoints: { label: string; run: () => Response | Promise<Response> }[] = [
      { label: "status page", run: () => rlsApp.app.request(signed.pathname + signed.search) },
      { label: "status receipt", run: () => rlsApp.app.request(`${signed.pathname}/receipt${signed.search}`) },
      { label: "signed returns portal", run: () => rlsApp.app.request(`${signed.pathname}/return${signed.search}`) },
      { label: "customer returns API", run: () => rlsApp.app.request(`/${rlsClient.shop}/account/customer/api/returns/orders/${order.number}`, { headers: { authorization: `Bearer ${tokens.access_token}` } }) },
      { label: "account portal overview", run: () => rlsApp.app.request(`/account?orgId=${rlsShop.orgId}`, { headers: { cookie } }) },
      { label: "account portal order", run: () => rlsApp.app.request(`/account/orders/${order.number}?orgId=${rlsShop.orgId}`, { headers: { cookie } }) },
      { label: "account portal addresses", run: () => rlsApp.app.request(`/account/addresses?orgId=${rlsShop.orgId}`, { headers: { cookie } }) },
      { label: "account portal profile", run: () => rlsApp.app.request(`/account/profile?orgId=${rlsShop.orgId}`, { headers: { cookie } }) },
      { label: "account portal store credit", run: () => rlsApp.app.request(`/account/store-credit?orgId=${rlsShop.orgId}`, { headers: { cookie } }) },
      { label: "account portal subscriptions", run: () => rlsApp.app.request(`/account/subscriptions?orgId=${rlsShop.orgId}`, { headers: { cookie } }) },
    ];

    for (const { label, run } of endpoints) {
      const beforeBegins = counts.readOnlyBegins;
      const res = await run();
      assert.equal(res.status, 200, `${label}: expected 200, got ${res.status}`);
      assert.ok(counts.readOnlyBegins > beforeBegins, `${label}: expected withReadOnlyOrgTx (BEGIN READ ONLY)`);
    }
    await setImmediate();
    assert.deepEqual({ overlaps: counts.overlaps, warnings: counts.warnings }, { overlaps: 0, warnings: 0 });
  });
});
