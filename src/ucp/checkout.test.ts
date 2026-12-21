// UCP 2026-08-25 Checkout MCP end-to-end tests: purchase through Stripe test mode (PaymentMethod and SPT),
// totals parity with Storefront GraphQL cartCreate, stock/payment/event/invariant verification,
// continue_url browser handoff, refunds and cancels, declines, idempotency conflicts, and multi-shop isolation.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { customerDepsFromEnv } from "../customer/config.ts";
import { checkInvariants } from "../checkout/invariants.ts";
import { FakeStripe, deliver, fakeDeps, levelOf, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { checkouts, inventoryAdjustments, orders, outbox, paymentTransactions, shops } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { EVENT_CATALOGUE } from "../events/catalogue.ts";
import { problems } from "../events/schema.ts";
import { createKey } from "../governance/keys.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";

type Json = Record<string, any>;

const STATUS_SECRET = "ucp-checkout-test-status-link-secret-0123456789";
const AGENT_PROFILE = "https://shopping-agent.example/ucp/profile.json";
const ADDRESS = {
  id: "dest_1",
  type: "shipping_address",
  first_name: "Ada",
  last_name: "Lovelace",
  street_address: "1 Main St",
  address_locality: "Toronto",
  address_region: "ON",
  postal_code: "M5V 1A1",
  address_country: "CA",
};

describe("UCP 2026-08-25 Checkout MCP", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: Awaited<ReturnType<typeof createApp>>;
  let ownerKey: string;
  const shopToken = "ucp-checkout-test-storefront-token";

  let rpcId = 0;
  const call = async (tool: string, args: Json, opts: { headers?: Record<string, string>; idempotencyKey?: string; profile?: string } = {}) => {
    const res = await app.request("/api/ucp/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": shopToken, ...opts.headers },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcId,
        method: "tools/call",
        params: {
          name: tool,
          arguments: {
            meta: {
              "ucp-agent": { profile: opts.profile ?? AGENT_PROFILE },
              ...(opts.idempotencyKey ? { "idempotency-key": opts.idempotencyKey } : {}),
            },
            ...args,
          },
        },
      }),
    });
    const json = (await res.json()) as Json;
    return { status: res.status, json, out: json.result?.structuredContent as Json };
  };

  before(async () => {
    t = await testDatabase("ucp_chk");
    shop = await seedShop(t.db, { stockA: 5, stockB: 30, flatShippingMinor: 500n });
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(shopToken).digest("hex") }).where(eq(shops.orgId, shop.orgId));
    stripe = new FakeStripe();
    const email = emailDepsFromEnv({ ARCHWAY_CUSTOMER_SECRET: STATUS_SECRET });
    app = await createApp(t.db, fakeDeps(stripe, { statusLinkSecret: STATUS_SECRET }), {
      admin: adminDepsFromEnv({}),
      outbox: outboxDepsFromEnv({}),
      email,
      customer: customerDepsFromEnv({ ARCHWAY_CUSTOMER_SECRET: STATUS_SECRET }, email),
    });
    ownerKey = (await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Owner" })).key;
  });

  after(async () => { await settleBackgroundEmails(); await t.drop(); });

  test("UCP carts and agent checkout accept Archway cart credentials and return Shopify IDs", async () => {
    const cart = (await call("create_cart", { cart: { line_items: [{ item: { id: shop.B.gid }, quantity: 1 }] } })).out;
    const id = cart.id.replace("shopify", "archway");
    const invalid = cart.id.replace("shopify", "other");
    assert.equal((await call("get_cart", { id: invalid })).out.messages[0].code, "not_found");
    assert.equal((await call("create_checkout", { checkout: { cart_id: invalid } })).out.messages[0].code, "not_found");
    assert.equal((await call("get_cart", { id })).out.id, cart.id);
    const created = (await call("create_checkout", { checkout: { cart_id: id } })).out;
    assert.equal(created.line_items[0].item.id, shop.B.gid);
  });

  test("buys an item end-to-end with Stripe SPT, matches Storefront cartCreate totals, commits stock, queues provenance events, and supports refund + cancel", async () => {
    const beforeStock = await levelOf(t.db, shop.orgId, shop.A.id);
    assert.equal(beforeStock.onHand, 5);
    assert.equal(beforeStock.committed, 0);

    // Compare totals against Storefront GraphQL cartCreate for the exact same lines + discount code.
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

    const created = (await call("create_checkout", {
      checkout: {
        line_items: [{ item: { id: shop.A.gid }, quantity: 2 }],
        buyer: { email: "ada@example.com", first_name: "Ada", last_name: "Lovelace" },
        fulfillment: { methods: [{ type: "shipping", destinations: [ADDRESS], selected_destination_id: "dest_1" }] },
        discounts: { codes: ["SAVE10"] },
      },
    })).out;
    assert.equal(created.status, "ready_for_complete", JSON.stringify(created));
    const subtotal = created.totals.find((x: Json) => x.type === "subtotal").amount;
    const itemsDiscount = created.totals.find((x: Json) => x.type === "items_discount").amount;
    const shipping = created.totals.find((x: Json) => x.type === "fulfillment").amount;
    const total = created.totals.find((x: Json) => x.type === "total").amount;
    assert.equal(subtotal, toMinor(sfCost.subtotalAmount.amount));
    assert.equal(subtotal + itemsDiscount, toMinor(sfCost.totalAmount.amount));
    assert.equal(shipping, 500);
    assert.equal(total, subtotal + itemsDiscount + shipping);
    assert.ok(itemsDiscount < 0, "UCP 2026-08-25 requires discount totals to be strictly negative");

    const completed = (await call("complete_checkout", {
      id: created.id,
      checkout: {
        payment: {
          instruments: [{
            id: "instr_spt_1",
            handler_id: "stripe_payments",
            type: "card",
            selected: true,
            display: { brand: "visa", last_digits: "4242" },
            credential: { type: "stripe_payment_token", token: "spt_test_ucp_1" },
          }],
        },
      },
    }, { idempotencyKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1" })).out;

    assert.equal(completed.status, "completed", JSON.stringify(completed));
    assert.ok(completed.order.id.startsWith("ord_"));
    assert.equal(completed.continue_url, undefined);
    assert.equal(completed.payment.instruments[0].credential, undefined, "credential token must never be echoed");

    // Verify Stripe received the exact SPT token and amount.
    const piCall = stripe.paymentIntentCalls.at(-1)!;
    assert.equal(piCall.params.sharedPaymentGrantedToken, "spt_test_ucp_1");
    assert.equal(piCall.params.amount, total);
    assert.equal(piCall.params.currency, "cad");

    // Verify order, provenance, payment transaction, stock, and outbox events.
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripePaymentIntentId, piCall.result.id)));
    assert.ok(order);
    assert.equal(order.agentSource, "ucp");
    assert.equal(order.agentProfileUrl, AGENT_PROFILE);
    assert.equal(order.financialStatus, "paid");
    assert.equal(order.capturedMinor, BigInt(total));
    assert.equal(order.totalMinor, BigInt(total));

    const txs = await t.db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, shop.orgId), eq(paymentTransactions.orderId, order.id)));
    assert.equal(txs.length, 1);
    assert.equal(txs[0].kind, "sale");
    assert.equal(txs[0].status, "succeeded");
    assert.equal(txs[0].amountMinor, BigInt(total));

    const afterStock = await levelOf(t.db, shop.orgId, shop.A.id);
    assert.equal(afterStock.onHand, 5);
    assert.equal(afterStock.reserved, 0);
    assert.equal(afterStock.committed, 2);
    const adjs = await t.db.select().from(inventoryAdjustments).where(and(eq(inventoryAdjustments.orgId, shop.orgId), eq(inventoryAdjustments.refId, order.id)));
    assert.equal(adjs.length, 1);
    assert.equal(adjs[0].reason, "order_placed");
    assert.equal(adjs[0].committedDelta, 2);

    const events = await t.db.select().from(outbox).where(eq(outbox.orgId, shop.orgId)).orderBy(asc(outbox.createdAt));
    const createdEv = events.find((e) => e.topic === "orders/create" && (e.payload as Json).number === order.number);
    const paidEv = events.find((e) => e.topic === "orders/paid" && (e.payload as Json).number === order.number);
    assert.ok(createdEv && paidEv);
    assert.equal((createdEv.payload as Json).source, "ucp");
    assert.equal((createdEv.payload as Json).agent_profile_url, AGENT_PROFILE);
    assert.equal((paidEv.payload as Json).source, "ucp");
    assert.equal((paidEv.payload as Json).agent_profile_url, AGENT_PROFILE);
    assert.deepEqual(problems(EVENT_CATALOGUE["orders/create"].payload, createdEv.payload), []);
    assert.deepEqual(problems(EVENT_CATALOGUE["orders/paid"].payload, paidEv.payload), []);

    // The permalink is the signed order-status page (the payment reference is not a receipt key).
    const perm = new URL(completed.order.permalink_url);
    const thanks = await app.request(`${perm.pathname}${perm.search}`);
    assert.equal(thanks.status, 200);

    // Admin API exposes source and agentProfileUrl on the order.
    const adminOrd = await app.request(`/admin/v1/orgs/${shop.orgId}/orders/${order.number}`, { headers: { authorization: `Bearer ${ownerKey}` } });
    assert.equal(adminOrd.status, 200);
    const adminJson = (await adminOrd.json()) as Json;
    assert.equal(adminJson.order.source, "ucp");
    assert.equal(adminJson.order.agentProfileUrl, AGENT_PROFILE);

    // Governed refund works identically to any browser order.
    const refRes = await app.request(`/admin/v1/orgs/${shop.orgId}/orders/${order.number}/refunds`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ownerKey}` },
      body: JSON.stringify({ amountMinor: 500, reason: "partial refund on UCP order" }),
    });
    assert.equal(refRes.status, 201, JSON.stringify(await refRes.clone().text()));

    // get_order: the same rule as any order. Unsigned and without the order's status link it is refused (401), even with the ord_ id;
    // the buyer's status link (the permalink complete_checkout gave) opens it, and it reflects the refund adjustment.
    const anon = await call("get_order", { id: completed.order.id });
    assert.equal(anon.status, 401, JSON.stringify(anon.json));
    const forged = new URL(completed.order.permalink_url);
    forged.searchParams.set("sig", "0".repeat(forged.searchParams.get("sig")!.length));
    assert.equal((await call("get_order", { id: completed.order.id, status_link: forged.href })).status, 401, "a link that is not the order's own opens nothing");
    const ucpOrd = (await call("get_order", { id: completed.order.id, status_link: completed.order.permalink_url })).out;
    // The status link is signed again on each read with a fresh expiry, so compare the order it names and check the new one opens it too.
    const given = new URL(completed.order.permalink_url);
    const shown = new URL(ucpOrd.permalink_url);
    assert.equal(shown.origin + shown.pathname, given.origin + given.pathname);
    assert.equal((await call("get_order", { id: completed.order.id, status_link: shown.href })).status, 200, "the status link shown again opens the order");
    assert.equal(ucpOrd.id, completed.order.id);
    assert.ok(ucpOrd.adjustments.some((a: Json) => a.type === "refund" && a.totals[0].amount === -500));

    assert.deepEqual(await checkInvariants(t.pool), []);

    // Place a second UCP order and exercise governed cancel (restocks committed units and shows cancellation adjustment).
    const toCancel = (await call("create_checkout", {
      checkout: {
        line_items: [{ item: { id: shop.A.gid }, quantity: 1 }],
        buyer: { email: "ada-cancel@example.com" },
        fulfillment: { methods: [{ type: "shipping", destinations: [ADDRESS], selected_destination_id: "dest_1" }] },
      },
    })).out;
    const cancelCompleted = (await call("complete_checkout", {
      id: toCancel.id,
      checkout: {
        payment: {
          instruments: [{
            id: "instr_cancel_1", handler_id: "stripe_payments", type: "card",
            credential: { type: "token", token: "pm_card_visa" },
          }],
        },
      },
    }, { idempotencyKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2" })).out;
    assert.equal(cancelCompleted.status, "completed");
    const cancelOrderNumber = Number(cancelCompleted.order.label.slice(1));
    const committedBeforeCancel = (await levelOf(t.db, shop.orgId, shop.A.id)).committed;
    const cancelRes = await app.request(`/admin/v1/orgs/${shop.orgId}/orders/${cancelOrderNumber}/cancel`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ownerKey}` },
      body: JSON.stringify({ reason: "customer", restock: true, by: "owner" }),
    });
    assert.equal(cancelRes.status, 200, JSON.stringify(await cancelRes.clone().text()));
    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).committed, committedBeforeCancel - 1);
    const canceledUcpOrd = (await call("get_order", { id: cancelCompleted.order.id, status_link: cancelCompleted.order.permalink_url })).out;
    assert.equal(canceledUcpOrd.line_items[0].status, "removed");
    assert.ok(canceledUcpOrd.adjustments.some((a: Json) => a.type === "cancellation"));

    assert.deepEqual(await checkInvariants(t.pool), []);
  });

  test("continue_url handoff completes on the Archway checkout page and stamps agent provenance on the order", async () => {
    const created = (await call("create_checkout", {
      checkout: {
        line_items: [{ item: { id: shop.B.gid }, quantity: 1 }],
        buyer: { email: "handoff-browser@example.com" },
        fulfillment: { methods: [{ type: "shipping", destinations: [ADDRESS], selected_destination_id: "dest_1" }] },
      },
    })).out;
    const escalated = (await call("complete_checkout", {
      id: created.id,
      checkout: { payment: {} },
    }, { idempotencyKey: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1" })).out;
    assert.equal(escalated.status, "requires_escalation");
    assert.ok(escalated.continue_url);

    // Buyer follows continue_url in a browser -> real checkout route starts Stripe Checkout session.
    const link = new URL(escalated.continue_url);
    const page = await app.request(`${link.pathname}${link.search}`);
    assert.equal(page.status, 200);
    const last = stripe.last();
    const [chk] = await t.db.select().from(checkouts).where(eq(checkouts.stripeSessionId, last.id));
    assert.equal(chk.agentSource, "ucp");
    assert.equal(chk.agentProfileUrl, AGENT_PROFILE);

    // Stripe webhook completes the order.
    const ev = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: chk.id, orgId: shop.orgId, sessionId: last.id,
      amountTotal: Number(chk.totalMinor), email: "handoff-browser@example.com", paymentIntent: "pi_test_ucp_handoff",
    }));
    assert.equal((await deliver(app, shop.orgId, ev)).status, 200);

    // Agent polls get_checkout -> sees completed with order confirmation!
    const polled = (await call("get_checkout", { id: created.id })).out;
    assert.equal(polled.status, "completed");
    assert.ok(polled.order.id.startsWith("ord_"));
    const [ord] = await t.db.select().from(orders).where(eq(orders.checkoutId, chk.id));
    assert.equal(ord.agentSource, "ucp");
    assert.equal(ord.agentProfileUrl, AGENT_PROFILE);
    assert.deepEqual(await checkInvariants(t.pool), []);
  });

  test("declined payment releases stock hold so the cart remains retryable, and reused idempotency key with different body returns 409", async () => {
    const before = await levelOf(t.db, shop.orgId, shop.B.id);
    const created = (await call("create_checkout", {
      checkout: {
        line_items: [{ item: { id: shop.B.gid }, quantity: 1 }],
        buyer: { email: "decline@example.com" },
        fulfillment: { methods: [{ type: "shipping", destinations: [ADDRESS], selected_destination_id: "dest_1" }] },
      },
    })).out;

    const declined = (await call("complete_checkout", {
      id: created.id,
      checkout: {
        payment: {
          instruments: [{
            id: "instr_bad",
            handler_id: "stripe_payments",
            type: "card",
            credential: { type: "token", token: "pm_card_chargeDeclined" },
          }],
        },
      },
    }, { idempotencyKey: "cccccccc-cccc-4ccc-8ccc-ccccccccccc1" })).out;
    assert.equal(declined.status, "ready_for_complete");
    assert.ok(declined.messages.some((m: Json) => m.code === "card_declined" || m.code === "payment_failed"));

    // Stock reservation was immediately released.
    const afterDecline = await levelOf(t.db, shop.orgId, shop.B.id);
    assert.equal(afterDecline.reserved, before.reserved);
    assert.equal(afterDecline.committed, before.committed);

    // Reusing the same idempotency key with a different payload returns HTTP 409 + JSON-RPC -32000.
    const conflict = await call("complete_checkout", {
      id: created.id,
      checkout: {
        payment: {
          instruments: [{
            id: "instr_good",
            handler_id: "stripe_payments",
            type: "card",
            credential: { type: "token", token: "pm_card_visa" },
          }],
        },
      },
    }, { idempotencyKey: "cccccccc-cccc-4ccc-8ccc-ccccccccccc1" });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.error.code, -32000);
    assert.equal(conflict.json.error.data.code, "idempotency_conflict");

    // Retrying with a fresh idempotency key and valid card succeeds.
    const ok = (await call("complete_checkout", {
      id: created.id,
      checkout: {
        payment: {
          instruments: [{
            id: "instr_good",
            handler_id: "stripe_payments",
            type: "card",
            credential: { type: "token", token: "pm_card_visa" },
          }],
        },
      },
    }, { idempotencyKey: "cccccccc-cccc-4ccc-8ccc-ccccccccccc2" })).out;
    assert.equal(ok.status, "completed");
    assert.deepEqual(await checkInvariants(t.pool), []);
  });

  test("without Stripe configured, /.well-known/ucp omits payment handlers and checkouts escalate to continue_url", async () => {
    const noStripeApp = await createApp(t.db, fakeDeps(undefined as any, { stripe: undefined }), {
      admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}),
    });
    const profRes = await noStripeApp.request("/.well-known/ucp");
    const prof = (await profRes.json()) as Json;
    assert.deepEqual(prof.ucp.payment_handlers, {});

    const res = await noStripeApp.request("/api/ucp/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": shopToken },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: {
          name: "create_checkout",
          arguments: {
            meta: { "ucp-agent": { profile: AGENT_PROFILE } },
            checkout: {
              line_items: [{ item: { id: shop.B.gid }, quantity: 1 }],
              buyer: { email: "nostripe@example.com" },
              fulfillment: { methods: [{ type: "shipping", destinations: [ADDRESS], selected_destination_id: "dest_1" }] },
            },
          },
        },
      }),
    });
    const out = ((await res.json()) as Json).result.structuredContent;
    assert.equal(out.status, "requires_escalation");
    assert.ok(out.continue_url);
  });

  test("multi-shop isolation: another shop's storefront token cannot read or mutate a checkout", async () => {
    const other = await seedShop(t.db);
    const otherToken = "other-shop-ucp-token";
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(otherToken).digest("hex") }).where(eq(shops.orgId, other.orgId));

    const created = (await call("create_checkout", { checkout: { line_items: [{ item: { id: shop.B.gid }, quantity: 1 }] } })).out;
    const theirs = { "X-Shopify-Storefront-Access-Token": otherToken };
    assert.equal((await call("get_checkout", { id: created.id }, { headers: theirs })).out.messages[0].code, "not_found");
    assert.equal((await call("cancel_checkout", { id: created.id }, { headers: theirs, idempotencyKey: "dddddddd-dddd-4ddd-8ddd-ddddddddddd1" })).out.messages[0].code, "not_found");
  });

  test("a card number typed into an instrument's display field, with spaces or hyphens, is neither echoed nor kept in the replay cache", async () => {
    for (const [i, brand] of ["4242-4242-4242-4242", "4242 4242 4242 4242"].entries()) {
      const created = (await call("create_checkout", {
        checkout: {
          line_items: [{ item: { id: shop.B.gid }, quantity: 1 }], buyer: { email: `pan${i}@example.com` },
          fulfillment: { methods: [{ type: "shipping", destinations: [ADDRESS], selected_destination_id: "dest_1" }] },
        },
      })).out;
      const key = `eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee${i}`;
      const completed = (await call("complete_checkout", {
        id: created.id,
        checkout: { payment: { instruments: [{ id: `instr_pan_${i}`, handler_id: "stripe_payments", type: "card", selected: true, display: { brand, last_digits: "4242" }, credential: { type: "stripe_payment_token", token: `spt_test_pan_${i}` } }] } },
      }, { idempotencyKey: key })).out;
      assert.equal(completed.status, "completed", JSON.stringify(completed));
      assert.equal(completed.payment.instruments[0].display.brand, undefined, brand);
      assert.equal(completed.payment.instruments[0].display.last_digits, "4242");
      const { rows } = await t.pool.query<{ body: string }>("select response_body::text as body from base.cm__agent_idempotency where org_id = $1 and response_body::text like '%instr_pan_' || $2 || '%'", [shop.orgId, String(i)]);
      assert.ok(rows.length, "the completion is in the replay cache");
      for (const { body } of rows) assert.doesNotMatch(body, /4242[ -]4242/, brand);
    }
  });

  test("an instrument's own id keeps digit runs split by hyphens, as UUIDs and dated ids have; a card number as the id is dropped", async () => {
    const ids = ["ec8058d4-a1b9-4216-9967-ce346e35d450", "instr-2026-12-14-01", "pm-100-200-300", "4242-4242-4242-4242", "card_4242-4242-4242-4242", "card 4242 4242 4242 4242 x",
      "11111111-2222-4333-8444-5555a5555555", "40404040-4040-4040-8040-4040b4040404"];
    const card = (id: string) => /4242[ -]4242/.test(id);
    for (const [i, id] of ids.entries()) {
      const created = (await call("create_checkout", {
        checkout: {
          line_items: [{ item: { id: shop.B.gid }, quantity: 1 }], buyer: { email: `inst${i}@example.com` },
          fulfillment: { methods: [{ type: "shipping", destinations: [ADDRESS], selected_destination_id: "dest_1" }] },
        },
      })).out;
      const completed = (await call("complete_checkout", {
        id: created.id,
        checkout: { payment: { instruments: [{ id, handler_id: "stripe_payments", type: "card", selected: true, credential: { type: "stripe_payment_token", token: `spt_test_inst_${i}` } }] } },
      }, { idempotencyKey: `ffffffff-ffff-4fff-8fff-fffffffffff${i}` })).out;
      assert.equal(completed.status, "completed", JSON.stringify(completed));
      assert.equal(completed.payment.instruments[0].id, card(id) ? undefined : id, id);
    }
  });

  test("a handler_id that holds a card number is refused without echoing it", async () => {
    const created = (await call("create_checkout", {
      checkout: {
        line_items: [{ item: { id: shop.B.gid }, quantity: 1 }], buyer: { email: "handler@example.com" },
        fulfillment: { methods: [{ type: "shipping", destinations: [ADDRESS], selected_destination_id: "dest_1" }] },
      },
    })).out;
    const refused = (await call("complete_checkout", {
      id: created.id,
      checkout: { payment: { instruments: [{ id: "instr_h", handler_id: "card_4242-4242-4242-4242", type: "card", selected: true, credential: { type: "stripe_payment_token", token: "spt_test_h" } }] } },
    }, { idempotencyKey: "abababab-abab-4bab-8bab-abababababab" })).out;
    assert.notEqual(refused.status, "completed");
    assert.doesNotMatch(JSON.stringify(refused), /4242[ -]4242/);
  });
});
