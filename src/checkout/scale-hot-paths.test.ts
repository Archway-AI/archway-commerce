import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { withTx } from "../db/client.ts";
import { runMigrationFile } from "../db/migration-sql.ts";
import { outbox } from "../db/schema.ts";
import { redactCustomer } from "../customer/privacy.ts";
import { createSubscription, deliverWebhooksInBackground, settleWebhookDeliveries, subscriptionInput } from "../events/webhooks.ts";
import { heldStock } from "../fulfillment/orders.ts";
import { segmentAdapter } from "../serverevents/adapters.ts";
import { dispatchServerEvents, serverSessionOf } from "../serverevents/dispatch.ts";
import { beginCheckout, deliver, FakeStripe, fakeDeps, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "./test-support.ts";

type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  Plans?: PlanNode[];
};

function flattenPlan(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(flattenPlan)];
}

test("db/0876 hot-path indexes eliminate Seq Scans on checkouts, inventory_adjustments, subscription_contracts, and redacted customers", async (t) => {
  const admin = await testDatabase("scale_hot_paths");
  t.after(() => admin.drop());
  const shop = await seedShop(admin.db, { stockA: 5000, stockB: 5000 });
  const { orgId, locationId, A } = shop;

  // Replay db/0876 and db/0881 idempotently against an already-migrated PG18 database.
  const client = await admin.pool.connect();
  try {
    await runMigrationFile(client, readFileSync(new URL("../../db/0876_scale_hot_path_indexes.sql", import.meta.url), "utf8"));
    await runMigrationFile(client, readFileSync(new URL("../../db/0881_checkouts_cart_org_index.sql", import.meta.url), "utf8"));
  } finally {
    client.release();
  }

  // Seed 2,500 carts, checkouts, orders, inventory adjustments, and subscription contracts so PG18 chooses indexes over Seq Scans.
  const stripe = new FakeStripe();
  const routes = testApp(admin.db, fakeDeps(stripe));
  const { checkout, sessionId } = await beginCheckout(routes, shop, stripe, [{ variant: A, quantity: 2 }]);
  const session = sessionObject({ orgId, checkoutId: checkout.id, sessionId, amountTotal: Number(checkout.totalMinor), paymentIntent: "pi_scale_probe" });
  assert.equal((await deliver(routes, orgId, stripeEvent("checkout.session.completed", session))).status, 200);
  const { rows: [placed] } = await admin.pool.query<{ id: string; customer_id: string }>(
    "select id, customer_id from base.cm__orders where org_id = $1 and checkout_id = $2",
    [orgId, checkout.id],
  );
  assert.ok(placed);

  await admin.pool.query(`
    with seq as (select generate_series(1, 2500) as n),
    c_ins as (
      insert into base.cm__carts (org_id, id, token, key_sha256, currency, status)
      select $1, uuidv7(), 'tok_' || n, encode(sha256(('k_' || n)::bytea), 'hex'), 'CAD', 'completed' from seq
      returning id
    ),
    c_num as (select id, row_number() over () as n from c_ins),
    chk_ins as (
      insert into base.cm__checkouts (org_id, id, cart_id, cart_version, status, currency, subtotal_minor, lines, expires_at)
      select $1, uuidv7(), id, 1, 'completed', 'CAD', 1000, '[]'::jsonb, now() from c_num
      returning id
    ),
    chk_num as (select id, row_number() over () as n from chk_ins),
    ord_ins as (
      insert into base.cm__orders (org_id, id, number, legacy_id, checkout_id, customer_id, stripe_checkout_session_id, currency, subtotal_minor, total_minor, stripe_amount_total_minor, financial_status, placed_at)
      select $1, uuidv7(), 10000 + n, 10000 + n, id, $2, 'cs_bulk_' || n, 'CAD', 1000, 1000, 1000, 'paid', now() from chk_num
      returning id, checkout_id
    ),
    ord_num as (select id, checkout_id, row_number() over () as n from ord_ins),
    adj_ins as (
      insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, committed_delta, reason, ref_type, ref_id)
      select $1, uuidv7(), $3, $4, 1, 'order_placed', 'order', id from ord_num
    )
    insert into base.cm__subscription_contracts (
      org_id, id, legacy_id, customer_id, status, currency, stripe_subscription_id, stripe_customer_id,
      checkout_id, origin_order_id, billing_interval, billing_interval_count, delivery_interval, delivery_interval_count, lines
    )
    select $1, uuidv7(), 20000 + n, $2, 'cancelled', 'CAD', 'sub_bulk_' || n, 'cus_bulk_' || n,
      checkout_id, id, 'MONTH', 1, 'MONTH', 1, '[]'::jsonb
    from ord_num
  `, [orgId, placed.customer_id, A.id, locationId]);
  await admin.pool.query("analyze base.cm__checkouts, base.cm__inventory_adjustments, base.cm__subscription_contracts, base.cm__customers");

  // 1. cm__checkouts_cart_org_ix (cart_id, org_id) drives prior_cart_payment without a Seq Scan.
  const chkPlan = await admin.pool.query(
    `explain (analyze, format json)
     select id from base.cm__checkouts where org_id = $1 and cart_id = $2 and id <> $3`,
    [orgId, checkout.cartId, checkout.id],
  );
  const chkNodes = flattenPlan(chkPlan.rows[0]["QUERY PLAN"][0].Plan);
  assert.ok(chkNodes.some((n) => n["Index Name"] === "cm__checkouts_cart_org_ix"), JSON.stringify(chkNodes));
  assert.ok(!chkNodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "cm__checkouts"));

  // 2. heldStock() + cm__inventory_adjustments_ref_ix returns exact committed units with zero Seq Scan.
  const pool = await heldStock(admin.db, orgId, placed.id, [{ id: locationId }]);
  assert.deepEqual(pool.get(A.id), [{ locationId, quantity: 2 }]);
  const adjPlan = await admin.pool.query(
    `explain (analyze, format json)
     with refs(ref_type, ref_id) as (
       select 'order'::text, $2::uuid
       union select 'order_edit'::text, id from base.cm__order_edits where org_id = $1 and order_id = $2
       union select 'fulfillment'::text, id from base.cm__fulfillments where org_id = $1 and order_id = $2
       union select 'fulfillment_order_move'::text, id from base.cm__fulfillment_order_moves where org_id = $1 and order_id = $2
       union select 'return_exchange'::text, id from base.cm__return_exchange_lines where org_id = $1 and order_id = $2
       union select 'refund_line'::text, unnest($3::uuid[])
     )
     select a.variant_id, a.location_id, sum(a.committed_delta)::int as q
     from refs r
     join base.cm__inventory_adjustments a
       on a.org_id = $1 and a.ref_type = r.ref_type and a.ref_id = r.ref_id and a.committed_delta <> 0
     group by a.variant_id, a.location_id having sum(a.committed_delta) > 0`,
    [orgId, placed.id, []],
  );
  const adjNodes = flattenPlan(adjPlan.rows[0]["QUERY PLAN"][0].Plan);
  assert.ok(adjNodes.some((n) => n["Index Name"] === "cm__inventory_adjustments_ref_ix"), JSON.stringify(adjNodes));
  assert.ok(!adjNodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "cm__inventory_adjustments"));

  // 3. cm__subscription_contracts_stripe_customer_ix eliminates Seq Scan on stripe_customer_id lookup.
  const subPlan = await admin.pool.query(
    `explain (analyze, format json)
     select customer_id from base.cm__subscription_contracts
     where org_id = $1 and billing_engine = 'stripe_billing' and stripe_customer_id = 'cus_bulk_42'
     order by legacy_id asc limit 1`,
    [orgId],
  );
  const subNodes = flattenPlan(subPlan.rows[0]["QUERY PLAN"][0].Plan);
  assert.ok(subNodes.some((n) => n["Index Name"] === "cm__subscription_contracts_stripe_customer_ix"), JSON.stringify(subNodes));
  assert.ok(!subNodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "cm__subscription_contracts"));

  // 4. cm__order_discounts_order_ix exists and is valid; dispatchServerEvents executes cleanly with numeric legacy_id guard.
  const { rows: [odIx] } = await admin.pool.query<{ indisvalid: boolean }>(
    "select indisvalid from pg_index where indexrelid = 'base.cm__order_discounts_order_ix'::regclass",
  );
  assert.equal(odIx?.indisvalid, true);
  const dispatched = await dispatchServerEvents(admin.db, [], { orgId, limit: 10 });
  assert.equal(dispatched.failed, 0);
});

test("deliverWebhooksInBackground delivers back-to-back writes immediately with bounded lookback", async (t) => {
  const admin = await testDatabase("inline_fanout");
  t.after(() => admin.drop());
  const shop = await seedShop(admin.db, { stockA: 10 });
  const { orgId } = shop;

  const received: string[] = [];
  const config = {
    key: "test-inline-fanout-key",
    allowInsecure: true,
    inline: true,
    onlyOrgId: orgId,
    fetch: async (_url: string | URL | Request, init?: RequestInit) => {
      received.push(String(init?.body ?? ""));
      return new Response(null, { status: 204 });
    },
  };
  await withTx(admin.db, (tx) => createSubscription(tx, orgId, config,
    subscriptionInput({ topic: "FULFILLMENT_ORDERS_MOVED", webhookSubscription: { callbackUrl: "http://127.0.0.1:19999/hook" } }, config), true), { orgId });

  await admin.db.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "fulfillment_orders/moved", payload: { id: 1 } });
  deliverWebhooksInBackground(admin.db, config, orgId);
  await admin.db.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "fulfillment_orders/moved", payload: { id: 2 } });
  deliverWebhooksInBackground(admin.db, config, orgId);
  await settleWebhookDeliveries();
  assert.equal(received.length, 2);
});

test("deliverWebhooksInBackground does not advance inline fan-out watermark when delivery fails", async (t) => {
  const admin = await testDatabase("inline_fanout_retry");
  t.after(() => admin.drop());
  const shop = await seedShop(admin.db, { stockA: 10 });
  const { orgId } = shop;

  const received: string[] = [];
  const config = {
    key: "test-inline-fanout-retry-key",
    allowInsecure: true,
    inline: true,
    onlyOrgId: orgId,
    fetch: async (_url: string | URL | Request, init?: RequestInit) => {
      received.push(String(init?.body ?? ""));
      return new Response(null, { status: 204 });
    },
  };
  await withTx(admin.db, (tx) => createSubscription(tx, orgId, config,
    subscriptionInput({ topic: "FULFILLMENT_ORDERS_MOVED", webhookSubscription: { callbackUrl: "http://127.0.0.1:19999/hook" } }, config), true), { orgId });

  const backdated = new Date(Date.now() - 5 * 60_000);
  await admin.db.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "fulfillment_orders/moved", payload: { id: 99 }, createdAt: backdated });
  await admin.pool.query("update base.cm__webhook_subscriptions set created_at = $1 where org_id = $2", [new Date(backdated.getTime() - 60_000), orgId]);

  const origExecute = admin.db.execute.bind(admin.db);
  let failedOnce = false;
  (admin.db as unknown as { execute: typeof admin.db.execute }).execute = ((...args: Parameters<typeof admin.db.execute>) => {
    if (!failedOnce) {
      failedOnce = true;
      return Promise.reject(new Error("transient fanOut failure"));
    }
    return origExecute(...args);
  }) as typeof admin.db.execute;
  try {
    deliverWebhooksInBackground(admin.db, config, orgId);
    await settleWebhookDeliveries();
  } finally {
    (admin.db as unknown as { execute: typeof admin.db.execute }).execute = origExecute;
  }
  assert.equal(failedOnce, true);
  assert.equal(received.length, 0);

  deliverWebhooksInBackground(admin.db, config, orgId);
  await settleWebhookDeliveries();
  assert.equal(received.length, 1);
});

test("dispatchServerEvents and serverSessionOf ignore non-numeric and bigint-overflow order IDs without crashing", async (t) => {
  const admin = await testDatabase("sev_bigint_guard");
  t.after(() => admin.drop());
  const shop = await seedShop(admin.db, { stockA: 10 });
  const { orgId, A } = shop;

  const stripe = new FakeStripe();
  const routes = testApp(admin.db, fakeDeps(stripe));
  const { checkout, sessionId } = await beginCheckout(routes, shop, stripe, [{ variant: A, quantity: 1 }]);
  const session = sessionObject({ orgId, checkoutId: checkout.id, sessionId, amountTotal: Number(checkout.totalMinor), paymentIntent: "pi_sev_guard" });
  assert.equal((await deliver(routes, orgId, stripeEvent("checkout.session.completed", session))).status, 200);
  const { rows: [placed] } = await admin.pool.query<{ legacy_id: string; customer_id: string }>(
    "select legacy_id::text, customer_id from base.cm__orders where org_id = $1 and checkout_id = $2",
    [orgId, checkout.id],
  );
  assert.ok(placed);
  await admin.db.transaction((tx) => redactCustomer(tx, orgId, placed.customer_id, { by: "test", reason: null }, true, new Date()));

  await admin.db.insert(outbox).values([
    { orgId, id: randomUUIDv7(), topic: "orders/paid", payload: { id: "99999999999999999999", totalMinor: 1000, currency: "CAD" } },
    { orgId, id: randomUUIDv7(), topic: "orders/paid", payload: { id: "9999999999999999999", totalMinor: 1000, currency: "CAD" } },
    { orgId, id: randomUUIDv7(), topic: "fulfillments/create", payload: { id: "f_non_numeric", order_id: "not-a-number" } },
    { orgId, id: randomUUIDv7(), topic: "fulfillments/create", payload: { id: "f_overflow", order_id: "99999999999999999999" } },
    { orgId, id: randomUUIDv7(), topic: "refunds/create", payload: { id: placed.legacy_id, amountMinor: 500, currency: "CAD", stripeRefundId: "re_redacted" } },
  ]);

  const sentIds: string[] = [];
  const adapter = segmentAdapter({ writeKey: "wk" }, async (req) => {
    sentIds.push(String((req.body as { messageId?: string }).messageId ?? ""));
    return { status: 204 };
  });
  const dispatched = await dispatchServerEvents(admin.db, [adapter], { orgId, limit: 20 });
  assert.equal(dispatched.failed, 0);
  assert.equal(dispatched.sent, 4);
  assert.ok(!sentIds.some((id) => id.includes(placed.legacy_id)), "redacted customer's order still suppressed");
  assert.equal(await serverSessionOf(admin.db, orgId, "9999999999999999999"), null);
  assert.equal(await serverSessionOf(admin.db, orgId, "99999999999999999999"), null);
});

test("multi-worker fanOut skips cleanly under a held advisory lock and still delivers once released", async (t) => {
  const admin = await testDatabase("fanout_trylock");
  t.after(() => admin.drop());
  const shop = await seedShop(admin.db, { stockA: 10 });
  const { orgId } = shop;

  const received: string[] = [];
  const config = {
    key: "test-trylock-key",
    allowInsecure: true,
    inline: true,
    onlyOrgId: orgId,
    fetch: async (_url: string | URL | Request, init?: RequestInit) => {
      received.push(String(init?.body ?? ""));
      return new Response(null, { status: 204 });
    },
  };
  await withTx(admin.db, (tx) => createSubscription(tx, orgId, config,
    subscriptionInput({ topic: "FULFILLMENT_ORDERS_MOVED", webhookSubscription: { callbackUrl: "http://127.0.0.1:19999/hook" } }, config), true), { orgId });

  await admin.db.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "fulfillment_orders/moved", payload: { id: 10 } });

  const holder = await admin.pool.connect();
  try {
    await holder.query("begin");
    const { rows: [{ locked }] } = await holder.query<{ locked: boolean }>(
      "select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as locked",
      [`cm_webhook_fanout:${orgId}`],
    );
    assert.equal(locked, true);

    deliverWebhooksInBackground(admin.db, config, orgId);
    await settleWebhookDeliveries();
    assert.equal(received.length, 0, "contended inline fanOut skipped without blocking");
  } finally {
    await holder.query("rollback");
    holder.release();
  }

  deliverWebhooksInBackground(admin.db, config, orgId);
  await settleWebhookDeliveries();
  assert.equal(received.length, 1);
});

test("ensureOrder skips no-op flagOrder UPDATE on clean orders while persisting post-insert flags", async (t) => {
  const admin = await testDatabase("flag_order_noop");
  t.after(() => admin.drop());
  const shop = await seedShop(admin.db, { stockA: 10 });
  const { orgId } = shop;
  const stripe = new FakeStripe();
  const routes = testApp(admin.db, fakeDeps(stripe));

  let flagUpdates = 0;
  const origConnect = admin.pool.connect.bind(admin.pool);
  const hooked = new WeakSet<object>();
  (admin.pool as unknown as { connect: (...a: unknown[]) => unknown }).connect = (...args: unknown[]) => {
    const res = (origConnect as (...a: unknown[]) => unknown)(...args);
    if (res && typeof (res as Promise<unknown>).then === "function") {
      return (res as Promise<{ query: (...qa: unknown[]) => unknown }>).then((client) => {
        if (!hooked.has(client)) {
          hooked.add(client);
          const origClientQuery = client.query.bind(client);
          client.query = ((...qa: unknown[]) => {
            const first = qa[0];
            const sqlText = typeof first === "string" ? first : (first as { text?: string })?.text ?? "";
            if (sqlText.includes("set attention_reason = $3, hold_reason = $4")) flagUpdates++;
            return origClientQuery(...qa);
          }) as typeof client.query;
        }
        return client;
      });
    }
    return res;
  };
  t.after(() => { (admin.pool as unknown as { connect: typeof origConnect }).connect = origConnect; });

  const { checkout, sessionId } = await beginCheckout(routes, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
  const cleanSession = sessionObject({ orgId, checkoutId: checkout.id, sessionId, amountTotal: Number(checkout.totalMinor), paymentIntent: "pi_clean_flag" });
  assert.equal((await deliver(routes, orgId, stripeEvent("checkout.session.completed", cleanSession))).status, 200);
  assert.equal(flagUpdates, 0, "clean order must skip no-op flagOrder UPDATE");
  const { rows: [cleanOrder] } = await admin.pool.query<{ attention_reason: string | null; hold_reason: string | null }>(
    "select attention_reason, hold_reason from base.cm__orders where org_id = $1 and checkout_id = $2",
    [orgId, checkout.id],
  );
  assert.deepEqual(cleanOrder, { attention_reason: null, hold_reason: null });

  const { checkout: c2, sessionId: s2 } = await beginCheckout(routes, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
  const flaggedSession = {
    ...sessionObject({ orgId, checkoutId: c2.id, sessionId: s2, amountTotal: Number(c2.totalMinor), paymentIntent: "pi_flagged_order" }),
    payment_status: "no_payment_required" as const,
  };
  assert.equal((await deliver(routes, orgId, stripeEvent("checkout.session.completed", flaggedSession))).status, 200);
  assert.equal(flagUpdates, 1, "flagged order must execute flagOrder UPDATE once");
  const { rows: [flaggedOrder] } = await admin.pool.query<{ attention_reason: string | null; hold_reason: string | null }>(
    "select attention_reason, hold_reason from base.cm__orders where org_id = $1 and checkout_id = $2",
    [orgId, c2.id],
  );
  assert.match(flaggedOrder.attention_reason ?? "", /no payment required/i);
  assert.match(flaggedOrder.hold_reason ?? "", /no payment required/i);
});

test("db/0879 + db/0880 index pending server purchases and eliminate cm__outbox/cm__events Seq Scans", async (t) => {
  const admin = await testDatabase("sev_pending_index");
  t.after(() => admin.drop());
  const shop = await seedShop(admin.db, { stockA: 100, stockB: 100 });
  const { orgId, A } = shop;

  // Replay db/0879 and db/0880 idempotently on an already-migrated database.
  const client = await admin.pool.connect();
  try {
    await runMigrationFile(client, readFileSync(new URL("../../db/0879_catalog_version_inventory_shards.sql", import.meta.url), "utf8"));
    await runMigrationFile(client, readFileSync(new URL("../../db/0880_outbox_server_purchase_pending_index.sql", import.meta.url), "utf8"));
  } finally {
    client.release();
  }

  // Seed 4,000 already-recorded orders/paid rows + 4,000 unrelated topics + 4,000 cm__events rows
  // alongside 3 newly pending orders/paid rows (1 real checkout, 1 pre-0879 already-recorded event, 1 redacted customer).
  const stripe = new FakeStripe();
  const routes = testApp(admin.db, fakeDeps(stripe));
  const cLive = await beginCheckout(routes, shop, stripe, [{ variant: A, quantity: 1 }], [], "live-buyer@example.test");
  assert.equal((await deliver(routes, orgId, stripeEvent("checkout.session.completed", sessionObject({
    orgId, checkoutId: cLive.checkout.id, sessionId: cLive.sessionId, amountTotal: Number(cLive.checkout.totalMinor), paymentIntent: "pi_sev_live", email: "live-buyer@example.test",
  })))).status, 200);
  const cErased = await beginCheckout(routes, shop, stripe, [{ variant: A, quantity: 1 }], [], "erased-buyer@example.test");
  assert.equal((await deliver(routes, orgId, stripeEvent("checkout.session.completed", sessionObject({
    orgId, checkoutId: cErased.checkout.id, sessionId: cErased.sessionId, amountTotal: Number(cErased.checkout.totalMinor), paymentIntent: "pi_sev_erased", email: "erased-buyer@example.test",
  })))).status, 200);
  const { rows: [erasedOrder] } = await admin.pool.query<{ legacy_id: string; customer_id: string }>(
    "select legacy_id::text, customer_id from base.cm__orders where org_id = $1 and checkout_id = $2",
    [orgId, cErased.checkout.id],
  );
  await admin.db.transaction((tx) => redactCustomer(tx, orgId, erasedOrder.customer_id, { by: "test", reason: null }, true, new Date()));

  await admin.pool.query(`
    insert into base.cm__outbox (org_id, id, topic, payload, server_purchase_recorded_at)
    select $1, uuidv7(), case when g % 2 = 0 then 'orders/paid' else 'orders/create' end,
           jsonb_build_object('id', (50000 + g)::text, 'totalMinor', 1000, 'currency', 'CAD', 'pad', repeat('x', 512)),
           case when g % 2 = 0 then now() - interval '1 hour' else null end
    from generate_series(1, 8000) g
  `, [orgId]);
  await admin.pool.query(`
    insert into base.cm__events (org_id, id, event_id, name, source, occurred_at, data)
    select $1, uuidv7(), 'purchase_' || (50000 + g)::text, 'purchase', 'server', now() - interval '1 hour', '{}'::jsonb
    from generate_series(1, 4000) g
  `, [orgId]);
  // One pre-0879 row: already in cm__events but server_purchase_recorded_at is still NULL.
  await admin.pool.query(`
    insert into base.cm__outbox (org_id, id, topic, payload)
    values ($1, uuidv7(), 'orders/paid', jsonb_build_object('id', '50002', 'totalMinor', 1000, 'currency', 'CAD')),
           ($1, uuidv7(), 'orders/paid', jsonb_build_object('id', '', 'totalMinor', 1000, 'currency', 'CAD'))
  `, [orgId]);
  await admin.pool.query("analyze base.cm__outbox, base.cm__events");

  // Both org-scoped and cross-shop pending queries must use the db/0880 partial indexes with zero Seq Scan.
  const orgPlan = await admin.pool.query(
    `explain (analyze, format json)
     select o.org_id, o.id, o.topic, o.payload, o.created_at
     from base.cm__outbox o
     where o.org_id = $1
       and o.topic = 'orders/paid'
       and o.server_purchase_recorded_at is null
       and coalesce(o.payload ->> 'imported', '') <> 'true'
       and o.created_at > now() - make_interval(days => 7)
     order by o.created_at, o.id
     limit 1000`,
    [orgId],
  );
  const orgNodes = flattenPlan(orgPlan.rows[0]["QUERY PLAN"][0].Plan);
  assert.ok(orgNodes.some((n) => n["Index Name"] === "cm__outbox_server_purchase_pending_ix"), JSON.stringify(orgNodes));
  assert.ok(!orgNodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "cm__outbox"));

  const allPlan = await admin.pool.query(
    `explain (analyze, format json)
     select o.org_id, o.id, o.topic, o.payload, o.created_at
     from base.cm__outbox o
     where o.topic = 'orders/paid'
       and o.server_purchase_recorded_at is null
       and coalesce(o.payload ->> 'imported', '') <> 'true'
       and o.created_at > now() - make_interval(days => 7)
     order by o.created_at, o.id
     limit 1000`,
  );
  const allNodes = flattenPlan(allPlan.rows[0]["QUERY PLAN"][0].Plan);
  assert.ok(allNodes.some((n) => n["Index Name"] === "cm__outbox_server_purchase_pending_all_ix"), JSON.stringify(allNodes));
  assert.ok(!allNodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "cm__outbox"));

  // Dispatching records only the live purchase (not the erased one, not the empty-id row, not duplicating 50002),
  // and stamps server_purchase_recorded_at on every examined pending row so none remain in the partial index.
  const res = await dispatchServerEvents(admin.db, [], { orgId });
  assert.deepEqual(res, { examined: 0, sent: 0, skipped: 0, failed: 0 });
  const { rows: [liveOrder] } = await admin.pool.query<{ legacy_id: string }>(
    "select legacy_id::text from base.cm__orders where org_id = $1 and checkout_id = $2",
    [orgId, cLive.checkout.id],
  );
  const { rows: liveEv } = await admin.pool.query<{ event_id: string; session_id: string | null }>(
    "select event_id, session_id from base.cm__events where org_id = $1 and source = 'server' and event_id in ($2, $3)",
    [orgId, `purchase_${liveOrder.legacy_id}`, `purchase_${erasedOrder.legacy_id}`],
  );
  assert.equal(liveEv.length, 1);
  assert.equal(liveEv[0].event_id, `purchase_${liveOrder.legacy_id}`);
  assert.match(liveEv[0].session_id ?? "", /^srv:[0-9a-f]{32}$/);

  const { rows: [remaining] } = await admin.pool.query<{ n: number }>(
    `select count(*)::int as n from base.cm__outbox
      where org_id = $1 and topic = 'orders/paid' and server_purchase_recorded_at is null
        and coalesce(payload ->> 'imported', '') <> 'true'`,
    [orgId],
  );
  assert.equal(remaining.n, 0, "all pending orders/paid rows stamped so partial index stays empty");
});

test("lockCheckoutCart and checkout PK lookups stay on PK indexes under cold-org MCV skew without ANALYZE (db/0881)", async (t) => {
  const admin = await testDatabase("cold_org_lock");
  t.after(() => admin.drop());
  const shopA = await seedShop(admin.db, { stockA: 100 });
  const shopB = await seedShop(admin.db, { stockA: 100 });

  await admin.pool.query(`
    with seq as (select generate_series(1, 2000) as n),
    c_ins as (
      insert into base.cm__carts (org_id, id, token, key_sha256, currency, status)
      select $1, uuidv7(), 'tokA_' || n, encode(sha256(('kA_' || n)::bytea), 'hex'), 'CAD', 'completed' from seq
      returning id
    )
    insert into base.cm__checkouts (org_id, id, cart_id, cart_version, status, currency, subtotal_minor, lines, expires_at)
    select $1, uuidv7(), id, 1, 'completed', 'CAD', 1000, '[]'::jsonb, now() from c_ins
  `, [shopA.orgId]);
  await admin.pool.query("analyze base.cm__carts, base.cm__checkouts");
  await admin.pool.query("alter table base.cm__carts set (autovacuum_enabled = false)");
  await admin.pool.query("alter table base.cm__checkouts set (autovacuum_enabled = false)");

  const { rows: [bRow] } = await admin.pool.query<{ chk_id: string; cart_id: string }>(`
    with seq as (select generate_series(1, 3000) as n),
    c_ins as (
      insert into base.cm__carts (org_id, id, token, key_sha256, currency, status)
      select $1, uuidv7(), 'tokB_' || n, encode(sha256(('kB_' || n)::bytea), 'hex'), 'CAD', 'open' from seq
      returning id
    ),
    chk_ins as (
      insert into base.cm__checkouts (org_id, id, cart_id, cart_version, status, currency, subtotal_minor, lines, expires_at)
      select $1, uuidv7(), id, 1, 'open', 'CAD', 1000, '[]'::jsonb, now() from c_ins
      returning id as chk_id, cart_id
    )
    select chk_id, cart_id from chk_ins limit 1
  `, [shopB.orgId]);

  const lockPlan = await admin.pool.query(
    `explain (analyze, format json)
     with chk as materialized (
       select co.org_id, co.cart_id from base.cm__checkouts co
       where co.org_id = $1 and co.id = $2
     )
     select c.id from chk
     join base.cm__carts c on c.org_id = chk.org_id and c.id = chk.cart_id
     for update of c`,
    [shopB.orgId, bRow.chk_id],
  );
  const lockNodes = flattenPlan(lockPlan.rows[0]["QUERY PLAN"][0].Plan);
  assert.ok(lockNodes.some((n) => n["Index Name"] === "cm__checkouts_pkey"), JSON.stringify(lockNodes));
  assert.ok(lockNodes.some((n) => n["Index Name"] === "cm__carts_pkey"), JSON.stringify(lockNodes));
  assert.ok(!lockNodes.some((n) => n["Index Name"] === "cm__carts_org_id_token_key"), JSON.stringify(lockNodes));
  assert.ok(!lockNodes.some((n) => n["Index Name"] === "cm__checkouts_cart_org_ix"), JSON.stringify(lockNodes));

  const pkPlan = await admin.pool.query(
    `explain (analyze, format json)
     select cart_id from base.cm__checkouts where org_id = $1 and id = $2`,
    [shopB.orgId, bRow.chk_id],
  );
  const pkNodes = flattenPlan(pkPlan.rows[0]["QUERY PLAN"][0].Plan);
  assert.ok(pkNodes.some((n) => n["Index Name"] === "cm__checkouts_pkey"), JSON.stringify(pkNodes));
  assert.ok(!pkNodes.some((n) => n["Index Name"] === "cm__checkouts_cart_org_ix"), JSON.stringify(pkNodes));

  const cartPlan = await admin.pool.query(
    `explain (analyze, format json)
     select id from base.cm__checkouts where org_id = $1 and cart_id = $2 and id <> $3`,
    [shopB.orgId, bRow.cart_id, bRow.chk_id],
  );
  const cartNodes = flattenPlan(cartPlan.rows[0]["QUERY PLAN"][0].Plan);
  assert.ok(cartNodes.some((n) => n["Index Name"] === "cm__checkouts_cart_org_ix"), JSON.stringify(cartNodes));
});
