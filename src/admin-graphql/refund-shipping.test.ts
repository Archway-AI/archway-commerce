// Admin GraphQL refundCreate with refundLineItems and shipping (VTAXCALC6 P2-2). The line part is capped at what the named units are worth and the
// shipping part at the shipping no earlier refund took back, each on its own: a refund of one line and the shipping is not refused for being worth
// more than the line. Real app over HTTP, real Postgres, fake Stripe.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { and, eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import { orders } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { baseGovernance } from "../governance/base.ts";
import { FakeBase } from "../governance/fake-base.ts";
import { createKey } from "../governance/keys.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { insertRequest } from "../governance/ledger.ts";
import { API_VERSION } from "../http/api-version.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { unrefundedShipping } from "../orders/refund.ts";
import { adminGid } from "./gids.ts";

type Json = any;

describe("refundCreate with lines and shipping", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Awaited<ReturnType<typeof seedShop>>;
  let stripe: FakeStripe;
  let server: ReturnType<typeof serve>;
  let baseUrl: string;
  let owner: { key: string };
  let app: Awaited<ReturnType<typeof createApp>>;
  let restore: () => void;
  before(async () => {
    restore = setLogSink(() => {});
    t = await testDatabase("rship");
    shop = await seedShop(t.db, { stockA: 50 });
    await t.pool.query("update base.cm__shops set flat_shipping_minor=500 where org_id=$1", [shop.orgId]);
    await t.pool.query("update base.cm__inventory_levels set on_hand=500 where org_id=$1", [shop.orgId]);
    stripe = new FakeStripe();
    owner = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Owner" });
    app = await createApp(t.db, fakeDeps(stripe), { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}) });
    server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise<void>((r) => server.once("listening", r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => { server.close(); restore(); await t.drop(); });

  let seq = 0;
  /** Two B (1000 each) and 500 shipping, paid through the checkout. */
  async function place() {
    const co = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 2 }], [], `ship${++seq}@example.com`);
    const pi = `pi_rship_${seq}_${Date.now()}`;
    await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: co.checkout.id, orgId: shop.orgId, sessionId: co.sessionId, amountTotal: Number(co.checkout.totalMinor), paymentIntent: pi })));
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripePaymentIntentId, pi)));
    assert.equal(order.shippingMinor, 500n);
    const { rows: [line] } = await t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [shop.orgId, order.id]);
    return { order, gid: adminGid("Order", order.legacyId), lineGid: `gid://shopify/LineItem/${line.id}` };
  }
  const REFUND = `mutation($input: RefundInput!, $key: String!) { refundCreate(input: $input) @idempotent(key: $key) { refund { id } userErrors { field message code } } }`;
  const refundCreate = async (input: Json, key: string = crypto.randomUUID()) => {
    const res = await fetch(`${baseUrl}/admin/api/${API_VERSION}/graphql.json`, { method: "POST",
      headers: { "content-type": "application/json", "x-shopify-access-token": owner.key }, body: JSON.stringify({ query: REFUND, variables: { input, key } }) });
    assert.equal(res.status, 200);
    const json = await res.json() as Json;
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    return json.data.refundCreate as { refund: { id: string } | null; userErrors: { field: string[]; message: string; code: string }[] };
  };
  const refunded = async (id: string) => (await t.pool.query("select refunded_minor from base.cm__orders where id=$1", [id])).rows[0].refunded_minor as string;

  test("refundCreate requires a field key, rejects a conflicting header and replays the same refund", async () => {
    const { order, gid } = await place();
    const input = { orderId: gid, shipping: { amount: "2.00" } };
    const key = crypto.randomUUID();
    const missing = "mutation($input: RefundInput!) { refundCreate(input: $input) { refund { id } } }";
    for (const [query, fieldKey, headerKey, reason] of [
      [missing, key, key, /requires @idempotent/],
      [REFUND, key, crypto.randomUUID(), /Conflicting idempotency keys/],
      [REFUND, "k".repeat(201), "k".repeat(201), /1 to 200 printable characters/],
    ] as const) {
      const response = await app.request(`/admin/api/${API_VERSION}/graphql.json`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-shopify-access-token": owner.key, "idempotency-key": headerKey },
        body: JSON.stringify({ query, variables: { input, key: fieldKey } }),
      });
      const body = await response.json() as Json;
      assert.equal(body.errors?.[0]?.extensions.code, "BAD_USER_INPUT");
      assert.match(body.errors[0].message, reason);
      assert.equal(await refunded(order.id), "0");
    }
    const first = await refundCreate(input, key);
    assert.ok(first.refund);
    assert.deepEqual(await refundCreate(input, key), first);
    for (const shipping of [{ amount: "1.00" }, { fullRefund: true }]) {
      const changed = await refundCreate({ ...input, shipping }, key);
      assert.equal(changed.refund, null);
      assert.match(changed.userErrors[0]?.message ?? "", /different parameters/);
    }
    assert.equal(await refunded(order.id), "200");
  });

  test("a directive with the old header key can recover a refund recorded before input tracking", async () => {
    const { order, gid } = await place();
    const key = crypto.randomUUID();
    const input = { orderId: gid, shipping: { fullRefund: true } };
    const made = await refundCreate(input, key);
    assert.ok(made.refund);

    // Reproduce the persisted shape from the header-only client.
    const { rows: [original] } = await t.pool.query(
      "select id, params from base.cm__gov_requests where org_id=$1 and idempotency_key=$2", [shop.orgId, key],
    );
    const { graphqlDigest, ...legacy } = original.params;
    assert.equal(graphqlDigest, paramsDigest({ ...input, refundMethods: [], allowOverRefunding: false }));
    await t.pool.query("update base.cm__gov_requests set params=$1, params_sha256=$2 where id=$3",
      [legacy, paramsDigest(legacy), original.id]);

    assert.deepEqual(await refundCreate(input, key), made);
    assert.equal(await refunded(order.id), "500");
  });

  test("one line and the full shipping refunds 1500; one line and 2.00 of shipping refunds 1200", async () => {
    for (const [shipping, total] of [[{ fullRefund: true }, "1500"], [{ amount: "2.00" }, "1200"]] as const) {
      const { order, gid, lineGid } = await place();
      const made = await refundCreate({ orderId: gid, refundLineItems: [{ lineItemId: lineGid, quantity: 1 }], shipping });
      assert.deepEqual(made.userErrors, [], JSON.stringify(shipping));
      assert.ok(made.refund);
      assert.equal(await refunded(order.id), total);
    }
  });

  test("shipping is checked against what is left of it: more than the order's shipping is refused, and a full refund after a partial one takes the rest", async () => {
    const { order, gid, lineGid } = await place();
    const over = await refundCreate({ orderId: gid, refundLineItems: [{ lineItemId: lineGid, quantity: 1 }], shipping: { amount: "6.00" } });
    assert.equal(over.refund, null);
    assert.match(over.userErrors[0]?.message ?? "", /500 \(minor units\) of shipping is left to refund, not 600/);
    assert.equal(await refunded(order.id), "0");

    assert.deepEqual((await refundCreate({ orderId: gid, refundLineItems: [{ lineItemId: lineGid, quantity: 1 }], shipping: { amount: "2.00" } })).userErrors, []);
    const again = await refundCreate({ orderId: gid, shipping: { amount: "4.00" } });
    assert.match(again.userErrors[0]?.message ?? "", /300 \(minor units\) of shipping is left to refund, not 400/, "200 of the 500 went back already");
    assert.deepEqual((await refundCreate({ orderId: gid, refundLineItems: [{ lineItemId: lineGid, quantity: 1 }], shipping: { fullRefund: true } })).userErrors, []);
    assert.equal(await refunded(order.id), "2500", "both lines and all the shipping");
  });

  test("a refund Base ran for one line and the shipping is recorded with no flag on its lines", async () => {
    const { order, lineGid } = await place();
    const lineItemId = lineGid.split("/").at(-1)!;
    for (const [shippingMinor, flagged] of [[500, false], [undefined, true]] as const) {
      await insertRequest(t.db, "base", {
        orgId: shop.orgId, action: "cm.payment.refund", params: { idOrNumber: order.id, amountMinor: 1500, reason: "line and shipping", lineItems: [{ lineItemId, quantity: 1 }],
          ...(shippingMinor === undefined ? {} : { shippingMinor }) }, paramsSha256: crypto.randomUUID(), movesMoney: true, level: 1,
        requester: { kind: "person", role: "owner", display: "Owner", orgId: shop.orgId, id: crypto.randomUUID() }, idempotencyKey: crypto.randomUUID(),
        status: "executed", executor: "base", approval: "policy", baseRequestId: `breq_${crypto.randomUUID()}`, reason: "line and shipping", now: new Date(),
      });
      const { rows: [row] } = await t.pool.query("select attention_reason from base.cm__orders where id=$1", [order.id]);
      assert.equal(/names lines this order cannot refund/.test(row.attention_reason ?? ""), flagged, `shippingMinor ${shippingMinor}: ${row.attention_reason}`);
    }
  });

  test("the line part is still capped at what the units are worth", async () => {
    const { order, gid, lineGid } = await place();
    const made = await refundCreate({ orderId: gid, refundLineItems: [{ lineItemId: lineGid, quantity: 1 }], shipping: { amount: "2.00" },
      transactions: [{ orderId: gid, gateway: "stripe", kind: "REFUND", amount: "13.00" }] });
    assert.equal(made.refund, null);
    assert.match(made.userErrors[0]?.message ?? "", /the units named and the shipping are worth CAD 1200 \(minor units\), not 1300/);
    assert.equal(await refunded(order.id), "0");
  });

  // VTAXCALC7 P2: the replay of a refund that named the full shipping used to read the shipping as taken already (its own request counted) and
  // answered "different parameters" (lines and shipping) or "amount must be > 0" (shipping only). A retry must answer what the first call did.
  test("a replay of a refund with lines and shipping.fullRefund, or with shipping.fullRefund alone, is the same refund and books nothing more", async () => {
    for (const [name, lines, total] of [["lines and shipping", true, "1500"], ["shipping alone", false, "500"]] as const) {
      const { order, gid, lineGid } = await place();
      const input = { orderId: gid, ...(lines ? { refundLineItems: [{ lineItemId: lineGid, quantity: 1 }] } : {}), shipping: { fullRefund: true } };
      const key = crypto.randomUUID();
      const first = await refundCreate(input, key);
      assert.deepEqual(first.userErrors, [], name);
      assert.ok(first.refund, name);
      const replay = await refundCreate(input, key);
      assert.deepEqual(replay.userErrors, [], `${name}: the replay`);
      assert.equal(replay.refund?.id, first.refund.id, `${name}: the same refund`);
      assert.equal(await refunded(order.id), total, `${name}: nothing more was booked`);
      const { rows } = await t.pool.query(`select count(*)::int n from base.cm__gov_requests where action='cm.payment.refund' and params->>'idOrNumber'=$1`, [order.id]);
      assert.equal(rows[0].n, 1, `${name}: one request`);
    }
  });

  test("a replay after the shipping is gone is still the first call's answer; the REST route has no shipping figure to resolve, and its replay is one refund", async () => {
    const { order, gid, lineGid } = await place();
    const input = { orderId: gid, refundLineItems: [{ lineItemId: lineGid, quantity: 1 }], shipping: { fullRefund: true } };
    const key = crypto.randomUUID();
    const first = await refundCreate(input, key);
    assert.ok(first.refund);
    // The shipping is gone now: another call for it is refused, the replay is not.
    assert.match((await refundCreate({ orderId: gid, shipping: { fullRefund: true } })).userErrors[0]?.message ?? "", /amount|greater than zero/i);
    assert.equal((await refundCreate(input, key)).refund?.id, first.refund.id);
    const rest = { amountMinor: 1000, reason: "line", refundLineItems: [{ lineItemId: lineGid.split("/").at(-1), quantity: 1 }] };
    const restKey = crypto.randomUUID();
    const post = () => fetch(`${baseUrl}/admin/v1/orgs/${shop.orgId}/orders/${order.id}/refunds`, { method: "POST",
      headers: { authorization: `Bearer ${owner.key}`, "content-type": "application/json", "idempotency-key": restKey }, body: JSON.stringify(rest) });
    const [a, b] = [await post(), await post()];
    assert.deepEqual([a.status, b.status], [201, 201]);
    assert.equal((await b.json() as Json).refund.id, (await a.json() as Json).refund.id);
    assert.equal(await refunded(order.id), "2500", "1500 and the second line's 1000, once each");
    // Another request names the shipping too (a Base refund, which Commerce can only record): the replay still answers what the first call did.
    await insertRequest(t.db, "base", {
      orgId: shop.orgId, action: "cm.payment.refund", params: { idOrNumber: order.id, amountMinor: 500, reason: "shipping", shippingMinor: 500 }, paramsSha256: crypto.randomUUID(), movesMoney: true, level: 1,
      requester: { kind: "person", role: "owner", display: "Owner", orgId: shop.orgId, id: crypto.randomUUID() }, idempotencyKey: crypto.randomUUID(),
      status: "executed", executor: "base", approval: "policy", baseRequestId: `breq_${crypto.randomUUID()}`, reason: "shipping", now: new Date(),
    });
    assert.equal((await refundCreate(input, key)).refund?.id, first.refund.id, "a request planted between the call and its replay");
  });

  // VTAXCALC7 P3 (G7): a refund Stripe then failed moved no money, but its request still named the shipping and the units, so neither could be
  // refunded again. A request counts again only while one of its refunds is pending or paid.
  async function failStripeRefund(orderId: string, paymentIntent: string | null) {
    const { rows } = await t.pool.query("select stripe_refund_id, amount_minor from base.cm__refunds where order_id=$1 and stripe_refund_id is not null order by created_at desc", [orderId]);
    assert.equal(rows.length, 1, "the refund Stripe made");
    const failed = await deliver(app, shop.orgId, stripeEvent("refund.failed", { id: rows[0].stripe_refund_id, object: "refund", amount: Number(rows[0].amount_minor), status: "failed",
      payment_intent: paymentIntent, currency: "cad", metadata: { org_id: shop.orgId, order_id: orderId } }));
    assert.equal(failed.status, 200);
    const { rows: [row] } = await t.pool.query("select status from base.cm__refunds where order_id=$1", [orderId]);
    assert.equal(row.status, "failed");
  }

  test("shipping a failed refund named can be refunded again, and a paid refund's cannot", async () => {
    const { order, gid } = await place();
    assert.deepEqual((await refundCreate({ orderId: gid, shipping: { fullRefund: true } })).userErrors, []);
    assert.equal(await refunded(order.id), "500");
    await failStripeRefund(order.id, order.stripePaymentIntentId);
    assert.equal(await refunded(order.id), "0", "Stripe took the refund back");
    const again = await refundCreate({ orderId: gid, shipping: { fullRefund: true } });
    assert.deepEqual(again.userErrors, [], "the shipping is still to refund");
    assert.ok(again.refund);
    assert.equal(await refunded(order.id), "500");
    // That one is paid: now the shipping is gone.
    const third = await refundCreate({ orderId: gid, shipping: { amount: "1.00" } });
    assert.match(third.userErrors[0]?.message ?? "", /0 \(minor units\) of shipping is left to refund, not 100/);
  });

  // VTAXCALC8 P3: a replay of a successful shipping.fullRefund answers the first call's figure. A (2.00 of shipping, paid) is made, C takes the 3.00 left
  // (the first call, key K), then A fails and frees its 2.00: the shipping left, not counting C's own request, is 5.00 now. The replay of C used to
  // resolve to that 5.00 and was refused as different parameters.
  test("a replay of shipping.fullRefund answers the first call's figure after another refund that named shipping failed", async () => {
    const { order, gid } = await place();
    assert.deepEqual((await refundCreate({ orderId: gid, shipping: { amount: "2.00" } })).userErrors, []);
    const input = { orderId: gid, shipping: { fullRefund: true } };
    const key = crypto.randomUUID();
    const first = await refundCreate(input, key);
    assert.deepEqual(first.userErrors, []);
    assert.ok(first.refund);
    assert.equal(await refunded(order.id), "500", "A's 200 and C's 300");
    const { rows: [a] } = await t.pool.query("select stripe_refund_id, amount_minor from base.cm__refunds where order_id=$1 and amount_minor=200", [order.id]);
    assert.equal((await deliver(app, shop.orgId, stripeEvent("refund.failed", { id: a.stripe_refund_id, object: "refund", amount: 200, status: "failed",
      payment_intent: order.stripePaymentIntentId, currency: "cad", metadata: { org_id: shop.orgId, order_id: order.id } }))).status, 200);
    assert.equal(await refunded(order.id), "300", "A failed: its 200 is back");
    const replay = await refundCreate(input, key);
    assert.deepEqual(replay.userErrors, [], "the replay is the first call, not a different request");
    assert.equal(replay.refund?.id, first.refund.id);
    assert.equal(await refunded(order.id), "300", "nothing more was booked");
  });

  test("a Base request keeps the shipping it named after a failed refund until Base reports it executed", async () => {
    const { order } = await place();
    const request = await insertRequest(t.db, "base", {
      orgId: shop.orgId, action: "cm.payment.refund", params: { idOrNumber: order.id, amountMinor: 500, reason: "shipping", shippingMinor: 500 }, paramsSha256: crypto.randomUUID(), movesMoney: true, level: 1,
      requester: { kind: "person", role: "owner", display: "Owner", orgId: shop.orgId, id: crypto.randomUUID() }, idempotencyKey: crypto.randomUUID(),
      status: "approved", executor: "base", approval: "policy", baseRequestId: `breq_${crypto.randomUUID()}`, reason: "shipping", now: new Date(),
    });
    await t.pool.query(`insert into base.cm__refunds (org_id, id, order_id, amount_minor, status, stripe_refund_id, base_refund_request_id) values ($1, gen_random_uuid(), $2, 500, 'failed', 're_failed_leg', $3)`,
      [shop.orgId, order.id, request.id]);
    const [row] = await t.db.select().from(orders).where(eq(orders.id, order.id));
    assert.equal(await unrefundedShipping(t.db, row), 0n, "Base may try the leg again: its shipping is still named");
    await t.pool.query("update base.cm__gov_requests set status='executed' where id=$1", [request.id]);
    assert.equal(await unrefundedShipping(t.db, row), 500n, "Base reported the request executed and its leg failed: the shipping is free");
  });

  test("units a failed refund named can be refunded again", async () => {
    const { order, gid, lineGid } = await place();
    assert.deepEqual((await refundCreate({ orderId: gid, refundLineItems: [{ lineItemId: lineGid, quantity: 1 }] })).userErrors, []);
    await failStripeRefund(order.id, order.stripePaymentIntentId);
    const both = await refundCreate({ orderId: gid, refundLineItems: [{ lineItemId: lineGid, quantity: 2 }] });
    assert.deepEqual(both.userErrors, [], "both units are still to refund");
    assert.equal(await refunded(order.id), "2000");
  });

  // With Base deciding, Base is asked before the order's lock is taken, so two calls that each named the shipping
  // that was left both run. Each is stored under the lock, and the one that names shipping already named raises a flag.
  test("in Base mode two concurrent refunds that both name the full shipping are both recorded, and the second is flagged", async () => {
    const fake = await new FakeBase().start();
    try {
      fake.setRule(shop.orgId, "cm.payment.refund", { level: 2 });
      fake.mode = "slow";
      const baseApp = await createApp(t.db, fakeDeps(stripe), { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}),
        governance: baseGovernance(t.db, { url: fake.url, key: fake.agentKey, timeoutMs: 10_000 }) });
      const { order, gid } = await place();
      const call = async () => {
        const res = await baseApp.request(`/admin/api/${API_VERSION}/graphql.json`, { method: "POST",
          headers: { "content-type": "application/json", "x-shopify-access-token": owner.key },
          body: JSON.stringify({ query: REFUND, variables: { key: crypto.randomUUID(), input: { orderId: gid, shipping: { fullRefund: true } } } }) });
        return (await res.json() as Json).data.refundCreate as { refund: unknown; userErrors: { message: string }[] };
      };
      const answers = await Promise.all([call(), call()]);
      for (const a of answers) assert.match(a.userErrors[0]?.message ?? "", /PENDING_APPROVAL: .*Base runs; the request is with Base/, "Base ran it, and Commerce records it");
      const { rows } = await t.pool.query(`select params->>'shippingMinor' s, status from base.cm__gov_requests where action='cm.payment.refund' and params->>'idOrNumber'=$1`, [order.id]);
      assert.deepEqual(rows.map(r => r.s), ["500", "500"], "1000 of shipping named on 500");
      const { rows: [flagged] } = await t.pool.query("select attention_reason from base.cm__orders where id=$1", [order.id]);
      const reasons = String(flagged.attention_reason ?? "").split("; ").filter(r => /of shipping, and 0 was left to refund/.test(r));
      assert.equal(reasons.length, 1, `one flag for the request that came second: ${flagged.attention_reason}`);
    } finally {
      await fake.stop();
    }
  });
});
