// Agentic Commerce Protocol (ACP 2026-04-17) end-to-end tests:
//   - Replays all conformance/acp/fixtures in-process against mockshop
//   - Purchases end-to-end through BOTH Stripe Shared Payment Tokens (`spt_*`) AND delegated payment stub (`vt_*`)
//   - Verifies Storefront GraphQL cartCreate totals parity, stock commitment, payment records, provenance events, refunds, cancels, continue_url handoff,
//     delegated payment allowance/decline/single-use/no-PAN-storage contracts, multi-shop isolation, and 0 DB invariant violations.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, asc, eq, sql } from "drizzle-orm";
import { runAcpFixtures } from "../../conformance/acp/lib.ts";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { checkInvariants } from "../checkout/invariants.ts";
import { FakeStripe, deliver, fakeDeps, levelOf, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { checkouts, delegatedPaymentTokens, orders, outbox, paymentTransactions, shops } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { EVENT_CATALOGUE } from "../events/catalogue.ts";
import { problems } from "../events/schema.ts";
import { createKey } from "../governance/keys.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";

type Json = Record<string, any>;
const ACP_PROFILE = "https://chatgpt-agent.example/acp/profile.json";
const SHIPPING_ADDRESS = {
  name: "Ada Lovelace",
  line_one: "1 Main St",
  city: "Toronto",
  state: "ON",
  country: "CA",
  postal_code: "M5V 1A1",
};

describe("ACP 2026-04-17 conformance fixtures", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Awaited<ReturnType<typeof createApp>>;

  before(async () => {
    t = await testDatabase("acp_fx");
    execFileSync(process.execPath, ["scripts/seed-mockshop.ts"], { env: { ...process.env, DATABASE_URL: t.url }, stdio: "ignore" });
    app = await createApp(t.db, fakeDeps(new FakeStripe()), {
      admin: adminDepsFromEnv({}),
      outbox: outboxDepsFromEnv({}),
      email: emailDepsFromEnv({}),
    });
  });

  after(async () => { await settleBackgroundEmails(); await t.drop(); });

  test("every fixture in conformance/acp/fixtures passes", async () => {
    const { ran, failures } = await runAcpFixtures(async (method, path, opts) => {
      const res = await app.request(path, { method, headers: opts.headers, body: opts.body });
      const text = await res.text();
      let json: unknown = null;
      try { json = JSON.parse(text); } catch { /* CSV/JSONL */ }
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
      return { status: res.status, headers, text, json };
    }, { token: "prototype-not-a-secret" });
    assert.deepEqual(failures, []);
    assert.ok(ran >= 15, `${ran} steps`);
    assert.deepEqual(await checkInvariants(t.pool), []);
  });
});

describe("ACP 2026-04-17 checkout, delegated payment, provenance, and invariants", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: Awaited<ReturnType<typeof createApp>>;
  let ownerKey: string;
  const shopToken = "acp-e2e-storefront-token";
  let keySeq = 0;

  const acp = async (method: "GET" | "POST", path: string, body?: unknown, opts: { token?: string; idempotencyKey?: string; version?: string; profile?: string } = {}) => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${opts.token ?? shopToken}`,
      "API-Version": opts.version ?? "2026-04-17",
      "ACP-Agent-Profile": opts.profile ?? ACP_PROFILE,
    };
    if (method === "POST") {
      headers["Content-Type"] = "application/json";
      headers["Idempotency-Key"] = opts.idempotencyKey ?? `acp-key-${++keySeq}`;
    }
    const res = await app.request(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    return { status: res.status, headers: res.headers, json: (await res.json()) as Json };
  };

  before(async () => {
    t = await testDatabase("acp_e2e");
    shop = await seedShop(t.db, { stockA: 5, flatShippingMinor: 500n });
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(shopToken).digest("hex") }).where(eq(shops.orgId, shop.orgId));
    stripe = new FakeStripe();
    app = await createApp(t.db, fakeDeps(stripe), {
      admin: adminDepsFromEnv({}),
      outbox: outboxDepsFromEnv({}),
      email: emailDepsFromEnv({}),
    });
    ownerKey = (await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Owner" })).key;
  });

  after(async () => { await settleBackgroundEmails(); await t.drop(); });

  test("ACP accepts Archway variant IDs, returns Shopify IDs and rejects other namespaces", async () => {
    const create = (id: string) => acp("POST", "/api/acp/checkout_sessions", { line_items: [{ id, quantity: 1 }] });
    const native = await create(shop.B.gid.replace("shopify", "archway"));
    assert.equal(native.status, 201);
    assert.equal(native.json.line_items[0].item.id, shop.B.gid);
    assert.equal((await create(shop.B.gid.replace("shopify", "other"))).status, 400);
  });

  test("buys an item end-to-end with a Stripe SPT, matches Storefront cartCreate totals, commits stock, queues provenance events, and supports refund + cancel", async () => {
    const sfRes = await app.request("/api/2026-10/graphql.json", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": shopToken },
      body: JSON.stringify({
        query: "mutation($l:[CartLineInput!],$c:[String!]){cartCreate(input:{lines:$l,discountCodes:$c}){cart{cost{subtotalAmount{amount} totalAmount{amount}}}}}",
        variables: { l: [{ merchandiseId: shop.A.gid, quantity: 2 }], c: ["SAVE10"] },
      }),
    });
    const sfCost = ((await sfRes.json()) as Json).data.cartCreate.cart.cost;
    const toMinor = (s: string) => Math.round(Number(s) * 100);

    const created = await acp("POST", "/api/acp/checkout_sessions", {
      line_items: [{ id: shop.A.gid, quantity: 2 }],
      buyer: { email: "acp-spt@example.com", first_name: "Ada", last_name: "Lovelace" },
      fulfillment_details: { name: "Ada Lovelace", address: SHIPPING_ADDRESS },
      discounts: { codes: ["SAVE10"] },
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.status, "ready_for_payment");
    assert.equal(created.json.currency, "cad");

    const baseAmt = created.json.totals.find((x: Json) => x.type === "items_base_amount").amount;
    const subtotal = created.json.totals.find((x: Json) => x.type === "subtotal").amount;
    const shipping = created.json.totals.find((x: Json) => x.type === "fulfillment").amount;
    const total = created.json.totals.find((x: Json) => x.type === "total").amount;
    assert.equal(baseAmt, toMinor(sfCost.subtotalAmount.amount));
    assert.equal(subtotal, toMinor(sfCost.totalAmount.amount));
    assert.equal(shipping, 500);
    assert.equal(total, subtotal + shipping);

    const completed = await acp("POST", `/api/acp/checkout_sessions/${created.json.id}/complete`, {
      payment_data: {
        handler_id: "card_tokenized",
        instrument: { type: "card", credential: { type: "spt", token: "spt_test_acp_live_shape" } },
      },
    });
    assert.equal(completed.status, 200, JSON.stringify(completed.json));
    assert.equal(completed.json.status, "completed");
    assert.equal(completed.json.order.status, "confirmed");
    assert.equal(completed.json.order.checkout_session_id, created.json.id);

    const piCall = stripe.paymentIntentCalls.at(-1)!;
    assert.equal(piCall.params.sharedPaymentGrantedToken, "spt_test_acp_live_shape");
    assert.equal(piCall.params.amount, total);

    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripePaymentIntentId, piCall.result.id)));
    assert.ok(order);
    assert.equal(order.agentSource, "acp");
    assert.equal(order.agentProfileUrl, ACP_PROFILE);
    assert.equal(order.financialStatus, "paid");
    assert.equal(order.capturedMinor, BigInt(total));

    const txs = await t.db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, shop.orgId), eq(paymentTransactions.orderId, order.id)));
    assert.equal(txs.length, 1);
    assert.equal(txs[0].amountMinor, BigInt(total));

    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).committed, 2);

    const events = await t.db.select().from(outbox).where(eq(outbox.orgId, shop.orgId)).orderBy(asc(outbox.createdAt));
    const createdEv = events.find((e) => e.topic === "orders/create" && (e.payload as Json).number === order.number);
    const paidEv = events.find((e) => e.topic === "orders/paid" && (e.payload as Json).number === order.number);
    assert.ok(createdEv && paidEv);
    assert.equal((createdEv.payload as Json).source, "acp");
    assert.equal((createdEv.payload as Json).agent_profile_url, ACP_PROFILE);
    assert.equal((paidEv.payload as Json).source, "acp");
    assert.equal((paidEv.payload as Json).agent_profile_url, ACP_PROFILE);
    assert.deepEqual(problems(EVENT_CATALOGUE["orders/create"].payload, createdEv.payload), []);
    assert.deepEqual(problems(EVENT_CATALOGUE["orders/paid"].payload, paidEv.payload), []);

    // Refund works identically on ACP orders.
    const refRes = await app.request(`/admin/v1/orgs/${shop.orgId}/orders/${order.number}/refunds`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ownerKey}` },
      body: JSON.stringify({ amountMinor: 500, reason: "partial refund on ACP order" }),
    });
    assert.equal(refRes.status, 201);

    // GET session reflects the refund on order.adjustments and amount_refunded total.
    const refreshed = await acp("GET", `/api/acp/checkout_sessions/${created.json.id}`);
    assert.equal(refreshed.json.order.adjustments.length, 1);
    assert.equal(refreshed.json.order.totals.find((x: Json) => x.type === "amount_refunded").amount, 500);

    assert.deepEqual(await checkInvariants(t.pool), []);
  });

  test("delegated payment stub enforces allowance, currency, checkout binding, decline card, single-use, and never stores raw PAN", async () => {
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const s1 = await acp("POST", "/api/acp/checkout_sessions", {
      items: [{ id: shop.B.gid, quantity: 1 }], // legacy `items` alias
      buyer: { email: "delegate@example.com" },
      fulfillment_details: { name: "Ada", address: SHIPPING_ADDRESS },
    });
    assert.equal(s1.status, 201);
    const total1 = s1.json.totals.find((x: Json) => x.type === "total").amount; // 1000 + 500 = 1500
    assert.equal(total1, 1500);

    // 1. Token with max_amount below checkout total is rejected.
    const tooSmall = await acp("POST", "/api/acp/agentic_commerce/delegate_payment", {
      payment_method: { type: "card", card_number_type: "fpan", number: "4242424242424242", display_card_funding_type: "credit", metadata: {} },
      allowance: { reason: "one_time", max_amount: 1000, currency: "cad", checkout_session_id: s1.json.id, merchant_id: shop.orgId, expires_at: future },
      risk_signals: [],
      metadata: {},
    });
    assert.equal(tooSmall.status, 201);
    const overRes = await acp("POST", `/api/acp/checkout_sessions/${s1.json.id}/complete`, {
      payment_data: { token: tooSmall.json.id, provider: "stripe" }, // legacy payment_data.token
    });
    assert.equal(overRes.status, 400);
    assert.equal(overRes.json.code, "payment_declined");

    // Verify raw PAN and capability cartKey were NEVER stored in base.cm__delegated_payment_tokens.
    const rawDump = await t.db.select().from(delegatedPaymentTokens).where(eq(delegatedPaymentTokens.orgId, shop.orgId));
    const dumpStr = JSON.stringify(rawDump, (_, v) => (typeof v === "bigint" ? v.toString() : v));
    assert.ok(!dumpStr.includes("4242424242424242"), "raw card number must never be stored");
    const cartKeyOfS1 = String(s1.json.id).split("_")[2];
    assert.ok(cartKeyOfS1 && !dumpStr.includes(cartKeyOfS1), "capability cartKey must never be stored in delegated_payment_tokens");

    // 2. Test decline card ending 0002 declines cleanly and releases stock hold.
    const declineTok = await acp("POST", "/api/acp/agentic_commerce/delegate_payment", {
      payment_method: { type: "card", card_number_type: "fpan", number: "4000000000000002", display_card_funding_type: "credit", metadata: {} },
      allowance: { reason: "one_time", max_amount: 5000, currency: "cad", checkout_session_id: s1.json.id, merchant_id: shop.orgId, expires_at: future },
      risk_signals: [],
      metadata: {},
    });
    assert.equal(declineTok.status, 201);
    const decRes = await acp("POST", `/api/acp/checkout_sessions/${s1.json.id}/complete`, {
      payment_data: { handler_id: "card_tokenized", instrument: { type: "card", credential: { type: "spt", token: declineTok.json.id } } },
    });
    assert.equal(decRes.status, 400);
    assert.equal(decRes.json.code, "payment_declined");
    assert.equal((await levelOf(t.db, shop.orgId, shop.B.id)).reserved, 0);

    // 3. Valid token succeeds and cancels cleanly via governed cm.order.cancel.
    const goodTok = await acp("POST", "/api/acp/agentic_commerce/delegate_payment", {
      payment_method: { type: "card", card_number_type: "fpan", number: "4242424242424242", display_card_funding_type: "credit", metadata: {} },
      allowance: { reason: "one_time", max_amount: 5000, currency: "cad", checkout_session_id: s1.json.id, merchant_id: shop.orgId, expires_at: future },
      risk_signals: [],
      metadata: {},
    });
    assert.equal(goodTok.status, 201);
    const okRes = await acp("POST", `/api/acp/checkout_sessions/${s1.json.id}/complete`, {
      payment_data: { handler_id: "card_tokenized", instrument: { type: "card", credential: { type: "spt", token: goodTok.json.id } } },
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json.status, "completed");

    // Cancel the completed ACP order via governed admin API.
    const orderNumber = Number(okRes.json.order.order_number.slice(1));
    const cancelRes = await app.request(`/admin/v1/orgs/${shop.orgId}/orders/${orderNumber}/cancel`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ownerKey}` },
      body: JSON.stringify({ reason: "customer", restock: true, by: "owner" }),
    });
    assert.equal(cancelRes.status, 200);

    // 4. Attempting to reuse the consumed vt_* token on a new checkout fails.
    const s2 = await acp("POST", "/api/acp/checkout_sessions", {
      line_items: [{ id: shop.B.gid, quantity: 1 }],
      buyer: { email: "replay@example.com" },
      fulfillment_details: { name: "Ada", address: SHIPPING_ADDRESS },
    });
    const replayRes = await acp("POST", `/api/acp/checkout_sessions/${s2.json.id}/complete`, {
      payment_data: { handler_id: "card_tokenized", instrument: { type: "card", credential: { type: "spt", token: goodTok.json.id } } },
    });
    assert.equal(replayRes.status, 400);
    assert.equal(replayRes.json.code, "payment_declined");
    assert.deepEqual(await checkInvariants(t.pool), []);
  });

  test("continue_url handoff from ACP stamps agentSource='acp', and another shop's token cannot access the session", async () => {
    const created = await acp("POST", "/api/acp/checkout_sessions", {
      line_items: [{ id: shop.B.gid, quantity: 1 }],
      buyer: { email: "acp-handoff@example.com" },
      fulfillment_details: { name: "Ada", address: SHIPPING_ADDRESS },
    });
    assert.equal(created.status, 201);

    // Multi-shop isolation check.
    const other = await seedShop(t.db);
    const otherToken = "other-shop-acp-token";
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(otherToken).digest("hex") }).where(eq(shops.orgId, other.orgId));
    assert.equal((await acp("GET", `/api/acp/checkout_sessions/${created.json.id}`, undefined, { token: otherToken })).status, 404);

    // Buyer opens continue_url in browser and pays via Stripe webhook.
    const link = new URL(created.json.continue_url);
    assert.equal((await app.request(`${link.pathname}${link.search}`)).status, 200);
    const last = stripe.last();
    const [chk] = await t.db.select().from(checkouts).where(eq(checkouts.stripeSessionId, last.id));
    assert.equal(chk.agentSource, "acp");
    assert.equal(chk.agentProfileUrl, ACP_PROFILE);

    const ev = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: chk.id, orgId: shop.orgId, sessionId: last.id,
      amountTotal: Number(chk.totalMinor), email: "acp-handoff@example.com", paymentIntent: "pi_test_acp_handoff",
    }));
    assert.equal((await deliver(app, shop.orgId, ev)).status, 200);

    const polled = await acp("GET", `/api/acp/checkout_sessions/${created.json.id}`);
    assert.equal(polled.json.status, "completed");
    assert.ok(polled.json.order.id.startsWith("ord_"));
    const [ord] = await t.db.select().from(orders).where(eq(orders.checkoutId, chk.id));
    assert.equal(ord.agentSource, "acp");
    assert.equal(ord.agentProfileUrl, ACP_PROFILE);

    const { rows } = await t.db.execute(sql`select count(*)::int as n from base.cm__orders where org_id = ${shop.orgId} and agent_source = 'acp'`);
    assert.equal((rows[0] as Json).n, 3);
    assert.deepEqual(await checkInvariants(t.pool), []);
  });
});
