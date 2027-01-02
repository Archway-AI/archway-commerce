// Local E2E test engine server for Commerce Admin Playwright tests.
// Uses the real Commerce engine (createApp + Postgres 18 commerce_aux2_e2e) with FakeStripe so refunds and subscription actions work offline.
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createHash, randomBytes, randomUUIDv7 } from "node:crypto";
import { serve } from "@hono/node-server";
import { eq, sql } from "drizzle-orm";
import { queueAbandonedReminders } from "../../../src/abandoned/queue.ts";
import { importCategories, parseCategories } from "../../../scripts/import-taxonomy.ts";
import { adminDepsFromEnv } from "../../../src/admin/routes.ts";
import {
  FakeStripe,
  beginCheckout,
  deliver,
  fakeDeps,
  seedShop,
  sessionObject,
  stripeEvent,
} from "../../../src/checkout/test-support.ts";
import { seedSections } from "../../../src/content/sections/seed.ts";
import { createDb, withTx } from "../../../src/db/client.ts";
import { registerBillingRoute } from "../../../src/subscriptions/test-support.ts";
import { FakeFinance } from "../../../src/finance/fake.ts";
import * as cm from "../../../src/db/schema.ts";
import { emailDepsFromEnv } from "../../../src/email/config.ts";
import { codeHash, disableGiftCard, issueGiftCard, lockCard } from "../../../src/giftcards/store.ts";
import { createKey } from "../../../src/governance/keys.ts";
import { lockLevels, move } from "../../../src/inventory/ledger.ts";
import { createApp } from "../../../src/server.ts";
import { StubTaxRegistrations } from "../../../src/tax/registrations.ts";
import { outboxDepsFromEnv } from "../../../src/webhooks/outbox.ts";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://postgres:dev@127.0.0.1:5432/commerce_aux2_e2e";
const PORT = Number(process.env.ENGINE_PORT ?? 4751);
const FIXTURE_FILE = process.env.E2E_FIXTURE_FILE ?? "/tmp/commerce-aux2-e2e-fixture.json";
const ADMIN_TOKEN = "e2e-local-admin-token-only";

const { db, pool } = createDb(DATABASE_URL);
const stripe = new FakeStripe();
const deps = fakeDeps(stripe);
// Finance reads "Stripe" from this fake: filled in below once the orders exist.
const finance = new FakeFinance();
const seededActiveFrom = Math.floor(Date.now() / 1000) - 30 * 24 * 3600;
const taxRegistrations = new StubTaxRegistrations({
  origin: {
    country: "US",
    state: "CA",
    city: "San Francisco",
    line1: "548 Market St",
    line2: null,
    postalCode: "94104",
  },
  registrations: [
    {
      id: "taxreg_e2e_us_ca",
      country: "US",
      state: "CA",
      type: "state_sales_tax",
      status: "active",
      activeFrom: seededActiveFrom,
      expiresAt: null,
      livemode: false,
    },
    {
      id: "taxreg_e2e_us_ny",
      country: "US",
      state: "NY",
      type: "state_sales_tax",
      status: "active",
      activeFrom: seededActiveFrom,
      expiresAt: null,
      livemode: false,
    },
    {
      id: "taxreg_e2e_us_tx",
      country: "US",
      state: "TX",
      type: "state_sales_tax",
      status: "active",
      activeFrom: seededActiveFrom,
      expiresAt: null,
      livemode: false,
    },
    {
      id: "taxreg_e2e_ca",
      country: "CA",
      state: null,
      type: "simplified",
      status: "active",
      activeFrom: seededActiveFrom,
      expiresAt: null,
      livemode: false,
    },
  ],
});
const app = await createApp(db, deps, {
  admin: {
    ...adminDepsFromEnv({ ARCHWAY_ADMIN_TOKEN: ADMIN_TOKEN }),
    taxRegistrations,
    finance,
  },
  outbox: outboxDepsFromEnv({}),
  email: emailDepsFromEnv({}),
  // Ephemeral signing key + controlled offline receiver so webhook create and Send test notification work deterministically in E2E.
  events: {
    key: randomBytes(32).toString("base64"),
    allowInsecure: false,
    inline: false,
    fetch: async (input, init) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const hasSig = Boolean(headers.get("x-shopify-hmac-sha256") && headers.get("x-shopify-topic"));
      if (target.includes("/fail-404")) {
        return new Response(JSON.stringify({ received: false }), { status: 404, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ received: true, signed: hasSig }), { status: 200, headers: { "content-type": "application/json" } });
    },
  },
});

// 1. Seed shop, products, variants, inventory, discounts via real test-support helper.
const shop = await seedShop(db, { stockA: 25, flatShippingMinor: 500n });
const storefrontToken = randomBytes(32).toString("hex");
await db.update(cm.shops).set({
  name: "Archway Goods", currency: "USD", storefrontTokenSha256: createHash("sha256").update(storefrontToken).digest("hex"),
}).where(eq(cm.shops.orgId, shop.orgId));
await db.update(cm.variants).set({ currency: "USD", sku: "TEE-S-BLK" }).where(eq(cm.variants.id, shop.A.id));
await db.update(cm.variants).set({ currency: "USD", sku: "TEE-L-BLK" }).where(eq(cm.variants.id, shop.B.id));
await db
  .update(cm.products)
  .set({ title: "Heavyweight Cotton Tee", handle: "heavyweight-cotton-tee", vendor: "Archway Studio", productType: "Apparel" })
  .where(eq(cm.products.orgId, shop.orgId));

// Seed the offline product taxonomy sample so product-category E2E specs run without skips.
const OFFLINE_TAXONOMY_SAMPLE = [
  "gid://shopify/TaxonomyCategory/aa : Apparel & Accessories",
  "gid://shopify/TaxonomyCategory/aa-2 : Apparel & Accessories > Clothing Accessories",
  "gid://shopify/TaxonomyCategory/aa-2-1 : Apparel & Accessories > Clothing Accessories > Arm Warmers & Sleeves",
  "gid://shopify/TaxonomyCategory/hg : Home & Garden",
  "gid://shopify/TaxonomyCategory/hg-3 : Home & Garden > Kitchen & Dining",
  "gid://shopify/TaxonomyCategory/hg-3-4 : Home & Garden > Kitchen & Dining > Tableware",
  "gid://shopify/TaxonomyCategory/hg-3-4-12 : Home & Garden > Kitchen & Dining > Tableware > Drinkware",
  "gid://shopify/TaxonomyCategory/hg-3-4-12-7 : Home & Garden > Kitchen & Dining > Tableware > Drinkware > Mugs & Cups",
].join("\n");
const taxonomyClient = await pool.connect();
try {
  await importCategories(taxonomyClient, shop.orgId, parseCategories(OFFLINE_TAXONOMY_SAMPLE));
} finally {
  taxonomyClient.release();
}

// 2. Mint owner, staff, and agent governance keys.
const owner = await createKey(db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Olive Owner" });
const staff = await createKey(db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Sam Staff" });
const agent = await createKey(db, { orgId: shop.orgId, kind: "agent", display: "Ops Bot", onBehalfOf: staff.id });

// 3. Complete two real checkouts -> two paid orders (#1001 plain, #1002 subscription-linked).
const ck1 = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 2 }], [], "maya.buyer@example.com");
stripe.complete(ck1.sessionId);
const nowSec = Math.floor(Date.now() / 1000);
const ev1 = stripeEvent(
  "checkout.session.completed",
  sessionObject({
    checkoutId: ck1.checkout.id,
    orgId: shop.orgId,
    sessionId: ck1.sessionId,
    amountTotal: 4500,
    email: "maya.buyer@example.com",
    paymentIntent: "pi_e2e_plain_1001",
    currency: "usd",
  }),
);
ev1.created = nowSec - 120;
const wh1 = await deliver(app, shop.orgId, ev1);
if (wh1.status !== 200) throw new Error(`Webhook 1 failed: ${wh1.status} ${await wh1.text()}`);

const ck2 = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 2 }], [], "leo.subscriber@example.com");
stripe.complete(ck2.sessionId);
const ev2 = stripeEvent(
  "checkout.session.completed",
  sessionObject({
    checkoutId: ck2.checkout.id,
    orgId: shop.orgId,
    sessionId: ck2.sessionId,
    amountTotal: 2500,
    email: "leo.subscriber@example.com",
    paymentIntent: "pi_e2e_sub_1002",
    currency: "usd",
  }),
);
ev2.created = nowSec - 60;
const wh2 = await deliver(app, shop.orgId, ev2);
if (wh2.status !== 200) throw new Error(`Webhook 2 failed: ${wh2.status} ${await wh2.text()}`);

await db.update(cm.customers).set({ firstName: "Maya", lastName: "Buyer" }).where(eq(cm.customers.email, "maya.buyer@example.com"));
await db.update(cm.customers).set({ firstName: "Leo", lastName: "Subscriber" }).where(eq(cm.customers.email, "leo.subscriber@example.com"));

const seededOrders = await db.select().from(cm.orders).where(eq(cm.orders.orgId, shop.orgId));
seededOrders.sort((a, b) => a.number - b.number);
const plainOrder = seededOrders[0];
const subOrder = seededOrders[1];
if (!plainOrder || !subOrder) throw new Error("Expected 2 seeded orders");

// 4. Create an active subscription contract linked to subOrder (#1002).
const contractId = randomUUIDv7();
await db.insert(cm.subscriptionContracts).values({
  orgId: shop.orgId,
  id: contractId,
  ...await registerBillingRoute(db, shop.orgId),
  legacyId: 5001n,
  customerId: subOrder.customerId,
  status: "active",
  currency: "USD",
  stripeSubscriptionId: "sub_e2e_active_5001",
  stripeCustomerId: "cus_e2e_leo",
  checkoutId: subOrder.checkoutId,
  originOrderId: subOrder.id,
  billingInterval: "MONTH",
  billingIntervalCount: 1,
  deliveryInterval: "MONTH",
  deliveryIntervalCount: 1,
  lines: [
    {
      variantId: shop.B.id,
      productTitle: "Heavyweight Cotton Tee",
      quantity: 2,
      unitMinor: "1000",
      sellingPlanId: null,
    },
  ],
  nextBillingAt: new Date(Date.now() + 30 * 24 * 3_600_000),
  lastPaymentStatus: "succeeded",
  cyclesBilled: 1,
});

// 5. Seed one content page, one menu, one redirect, and two pending approvals via the real admin API.
async function adminCall(key, method, path, body) {
  const res = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

await seedSections(db, shop.orgId);
await adminCall(owner.key, "POST", "/pages", {
  title: "About Archway",
  handle: "about-archway",
  bodyHtml: "<p>Crafted essentials built to last.</p>",
});
await adminCall(owner.key, "POST", "/menus", {
  title: "Main menu",
  handle: "main-menu",
  items: [{ title: "Catalog", type: "CATALOG" }],
});
await adminCall(owner.key, "POST", "/redirects", {
  path: "/legacy-sale",
  target: "/collections/all",
});

// Pending approval #1: requested by Sam Staff (Level 1 discount create).
const staffPending = await adminCall(staff.key, "POST", "/discounts", {
  method: "code",
  kind: "percentage",
  code: "STAFF20",
  title: "Staff 20% Promo",
  percentOff: 20,
  active: true,
});
if (staffPending.status !== 202) {
  throw new Error(`Expected 202 pending approval for staff discount, got ${staffPending.status}`);
}

// Pending approval #2: requested by Ops Bot (Level 1 tax mode change).
const agentPending = await adminCall(agent.key, "PUT", "/tax", {
  mode: "stripe_tax",
});
if (agentPending.status !== 202) {
  throw new Error(`Expected 202 pending approval for agent tax mode, got ${agentPending.status}`);
}

// Seed content, a gift card and a return, so the Blog posts, Gift cards and Returns screens read real rows.
const blogMade = await adminCall(owner.key, "POST", "/blogs", { title: "News", handle: "news" });
const articleIds = [];
for (const [title, handle] of [["Spring lookbook", "spring-lookbook"], ["Care guide", "care-guide"], ["Old announcement", "old-announcement"]]) {
  const made = await adminCall(owner.key, "POST", "/articles", { blogId: blogMade.body.id, title, handle, body: `<p>${title}</p>`, summary: `About ${title}`, author: { name: "Olive Owner" }, isPublished: true });
  if (made.status !== 201) throw new Error(`article seed failed: ${made.status} ${JSON.stringify(made.body)}`);
  articleIds.push(made.body.id);
}
const cardMade = await adminCall(owner.key, "POST", "/gift-cards", { initialValue: "25.00", note: "Seeded card" });
if (cardMade.status !== 201) throw new Error(`gift card seed failed: ${cardMade.status} ${JSON.stringify(cardMade.body)}`);
const [plainLine] = await db.select().from(cm.orderLines).where(eq(cm.orderLines.orderId, plainOrder.id));
const returnMade = await adminCall(owner.key, "POST", `/orders/${plainOrder.number}/returns`, { returnLineItems: [{ lineItemId: plainLine.id, quantity: 1, returnReason: "SIZE_TOO_SMALL", customerNote: "Too small" }] });
if (returnMade.status !== 201) throw new Error(`return seed failed: ${returnMade.status} ${JSON.stringify(returnMade.body)}`);

// Finance: one paid payout holding a charge and a refund on order #1001, one scheduled payout, a pending charge on #1002 and a
// chargeback withdrawal, then the dispute itself through the real webhook so it lands on #1001.
const DAY = 86_400_000;
const ago = (days) => new Date(Date.now() - days * DAY);
const txn = (over) => ({ type: "charge", reportingCategory: "charge", amountMinor: 0n, feeMinor: 0n, netMinor: 0n, currency: "usd", status: "available", created: ago(4), availableOn: ago(3), source: null, chargeId: null, paymentIntentId: null, refundId: null, disputeId: null, livemode: false, ...over });
finance.balance = { available: [{ amountMinor: 123_45n, currency: "USD" }], pending: [{ amountMinor: 2_397n, currency: "USD" }] };
finance.payouts = [
  { id: "po_e2e_paid", status: "paid", amountMinor: 3_839n, currency: "usd", arrivalDate: ago(3), created: ago(4), automatic: true, livemode: false },
  { id: "po_e2e_next", status: "in_transit", amountMinor: 12_345n, currency: "usd", arrivalDate: new Date(Date.now() + 2 * DAY), created: ago(0.5), automatic: true, livemode: false },
];
finance.transactions = [
  { ...txn({ id: "txn_e2e_charge_1001", amountMinor: 4_500n, feeMinor: 161n, netMinor: 4_339n, source: { id: "ch_e2e_1001", kind: "charge" }, chargeId: "ch_e2e_1001", paymentIntentId: "pi_e2e_plain_1001", created: ago(5) }), payout: "po_e2e_paid" },
  { ...txn({ id: "txn_e2e_refund_1001", type: "refund", reportingCategory: "refund", amountMinor: -500n, netMinor: -500n, source: { id: "re_e2e_1001", kind: "refund" }, chargeId: "ch_e2e_1001", paymentIntentId: "pi_e2e_plain_1001", refundId: "re_e2e_1001", created: ago(4) }), payout: "po_e2e_paid" },
  txn({ id: "txn_e2e_charge_1002", amountMinor: 2_500n, feeMinor: 103n, netMinor: 2_397n, status: "pending", source: { id: "ch_e2e_1002", kind: "charge" }, chargeId: "ch_e2e_1002", paymentIntentId: "pi_e2e_sub_1002", created: ago(1), availableOn: new Date(Date.now() + 2 * DAY) }),
  txn({ id: "txn_e2e_dispute_1001", type: "adjustment", reportingCategory: "dispute", amountMinor: -4_500n, netMinor: -4_500n, source: { id: "dp_e2e_1", kind: "dispute" }, chargeId: "ch_e2e_1001", paymentIntentId: "pi_e2e_plain_1001", disputeId: "dp_e2e_1", created: ago(0.2), availableOn: ago(0.2) }),
];
const disputeHook = await deliver(app, shop.orgId, stripeEvent("charge.dispute.created", {
  id: "dp_e2e_1", object: "dispute", amount: 4500, currency: "usd", charge: "ch_e2e_1001", payment_intent: "pi_e2e_plain_1001", reason: "fraudulent", status: "needs_response",
  created: Math.floor(Date.now() / 1000) - 3600, evidence_details: { due_by: Math.floor(Date.now() / 1000) + 7 * 86_400, has_evidence: false, submission_count: 0 }, is_charge_refundable: false, metadata: {},
}));
if (disputeHook.status !== 200) throw new Error(`dispute webhook failed: ${disputeHook.status} ${await disputeHook.text()}`);

const collectionMade = await adminCall(owner.key, "POST", "/collections", { title: "Sale items", handle: "sale-items" });
if (collectionMade.status !== 201) throw new Error(`collection seed failed: ${collectionMade.status} ${JSON.stringify(collectionMade.body)}`);

const [productRow] = await db.select().from(cm.products).where(eq(cm.products.orgId, shop.orgId));

// Write fixture file with restricted permissions; never print credentials to stdout.
const fixture = {
  orgId: shop.orgId,
  storefrontToken,
  keys: {
    owner: owner.key,
    staff: staff.key,
    agent: agent.key,
  },
  plainOrder: { id: plainOrder.id, number: plainOrder.number },
  subOrder: { id: subOrder.id, number: subOrder.number },
  customerId: plainOrder.customerId,
  productId: productRow.id,
  variantAId: shop.A.id,
  variantBId: shop.B.id,
  contractId,
  staffApprovalId: staffPending.body.requestId,
  agentApprovalId: agentPending.body.requestId,
  articles: { edit: articleIds[0], keep: articleIds[1], remove: articleIds[2] },
  returnId: returnMade.body.return?.id ?? returnMade.body.id,
  finance: { paidPayoutStripeId: "po_e2e_paid", nextPayoutStripeId: "po_e2e_next", disputeStripeId: "dp_e2e_1" },
};
writeFileSync(FIXTURE_FILE, JSON.stringify(fixture, null, 2), { mode: 0o600 });

const server = serve({ fetch: app.fetch, port: PORT, hostname: "127.0.0.1" }, () => {
  console.log(`E2E_ENGINE_READY port=${PORT} org=${shop.orgId}`);
});

// Test control, loopback only, on the engine port + 100. Two things a browser test cannot do through the engine's own API:
//   POST /refund-status?value=pending|succeeded   what FakeStripe says about the refunds it makes next (a pending refund is one Stripe has not settled yet).
//   POST /paid-order                              a new order paid through Stripe (so it can be refunded), for a test that must own its order's refund room.
let paidOrders = 0;
// The order is for a product that needs no shipping and has stock to spare: other specs change the shop's shipping zones and the stock of A, and a
// test that must own an order cannot depend on what they left behind. Two of it cost 45.00, as the paid orders above do.
let passVariant = null;
async function digitalPass() {
  if (passVariant) return passVariant;
  const productId = randomUUIDv7();
  const id = randomUUIDv7();
  await db.insert(cm.products).values({ orgId: shop.orgId, id: productId, legacyId: 200n, handle: "loopfix4-pass", title: "Digital pass" });
  await db.insert(cm.variants).values({ orgId: shop.orgId, id, legacyId: 21n, productId, title: "Pass", position: 21, priceMinor: 2250n, currency: "USD", requiresShipping: false });
  // Its stock is a ledger row, as every level change is (check-invariants: on_hand_equals_ledger); a level inserted with on_hand set had no row.
  await withTx(db, async (tx) => {
    const place = { variantId: id, locationId: shop.locationId };
    const levels = await lockLevels(tx, shop.orgId, [place], new Map());
    await move(tx, shop.orgId, levels, { ...place, reason: "seed", onHand: 100000, note: "e2e engine: the digital pass's stock" });
  }, { orgId: shop.orgId });
  passVariant = { id, gid: "gid://shopify/ProductVariant/21", title: "Pass" };
  return passVariant;
}
const control = createServer(async (req, res) => {
  const reply = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  try {
    const url = new URL(req.url ?? "/", "http://control");
    if (req.method === "POST" && url.pathname === "/refund-status") {
      stripe.refundStatus = url.searchParams.get("value") === "pending" ? "pending" : "succeeded";
      return reply(200, { refundStatus: stripe.refundStatus });
    }
    if (req.method === "POST" && url.pathname === "/refund-fault") {
      const value = url.searchParams.get("value");
      stripe.refundFault = value === "timeout_before" || value === "timeout_after" || value === "rejected" ? value : null;
      return reply(200, { refundFault: stripe.refundFault });
    }
    if (req.method === "POST" && url.pathname === "/gift-card-order") {
      const n = ++paidOrders;
      const disable = url.searchParams.get("disable") !== "false";
      const code = `E2E-CARD-${String(n).padStart(8, "0")}`;
      const issued = (await withTx(db, (tx) => issueGiftCard(tx, shop.orgId, {
        initialMinor: 1200, currency: "USD", codeSha256: codeHash(code.replace(/-/g, "")), lastCharacters: code.slice(-4), expiresAt: null, note: null,
      }, "e2e", randomUUIDv7()))).card;
      const pass = await digitalPass();
      const sf = await app.request("/api/2026-10/graphql.json", {
        method: "POST",
        headers: { "content-type": "application/json", "x-shopify-storefront-access-token": storefrontToken },
        body: JSON.stringify({
          query: `mutation($input: CartInput!) { cartCreate(input: $input) { cart { id } userErrors { message } } }`,
          variables: { input: { lines: [{ merchandiseId: pass.gid, quantity: 1 }], giftCardCodes: [code] } },
        }),
      });
      const sfJson = await sf.json();
      const cartId = sfJson?.data?.cartCreate?.cart?.id;
      if (!cartId) return reply(500, { error: `cartCreate failed: ${JSON.stringify(sfJson)}` });
      const [, tokenPart, keyPart] = /Cart\/([\w-]+)\?key=([\w-]+)/.exec(cartId);
      await app.request(`/checkout/${tokenPart}?key=${keyPart}`);
      const session = stripe.last();
      const email = `refundui1.${n}.${randomUUIDv7().slice(-8)}@example.com`;
      const ev = stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: session.key, orgId: shop.orgId, sessionId: session.id, amountTotal: 1050, email, paymentIntent: `pi_e2e_gc_${n}_${randomUUIDv7().slice(-8)}`, currency: "usd",
      }));
      const hook = await deliver(app, shop.orgId, ev);
      if (hook.status !== 200) return reply(500, { error: `webhook ${hook.status}` });
      const [order] = await db.select().from(cm.orders).where(eq(cm.orders.email, email));
      if (!order) return reply(500, { error: "no order" });
      if (disable) {
        await withTx(db, async (tx) => disableGiftCard(tx, shop.orgId, issued.id, (await lockCard(tx, shop.orgId, issued.id)).version));
      }
      return reply(200, { id: order.id, number: order.number });
    }
    if (req.method === "POST" && url.pathname === "/expire-gift-card") {
      const id = url.searchParams.get("id");
      if (!id) return reply(400, { error: "id required" });
      await db.update(cm.giftCards).set({ expiresAt: new Date("2025-01-01T00:00:00Z") }).where(eq(cm.giftCards.id, id));
      return reply(200, { expired: true, id });
    }
    if (req.method === "POST" && url.pathname === "/paid-order") {
      const n = ++paidOrders;
      const email = `loopfix4.${n}.${randomUUIDv7().slice(-8)}@example.com`;
      const pass = await digitalPass();
      const ck = await beginCheckout(app, shop, stripe, [{ variant: pass, quantity: 2 }], [], email);
      stripe.complete(ck.sessionId);
      const ev = stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: ck.checkout.id, orgId: shop.orgId, sessionId: ck.sessionId, amountTotal: 4500, email, paymentIntent: `pi_e2e_loopfix4_${n}_${randomUUIDv7().slice(-8)}`, currency: "usd",
      }));
      const hook = await deliver(app, shop.orgId, ev);
      if (hook.status !== 200) return reply(500, { error: `webhook ${hook.status}` });
      const [order] = await db.select().from(cm.orders).where(eq(cm.orders.email, email));
      return reply(order ? 200 : 500, order ? { id: order.id, number: order.number } : { error: "no order" });
    }
    if (req.method === "POST" && url.pathname === "/abandoned-fixtures") {
      const tag = randomUUIDv7().slice(-8);
      const pass = await digitalPass();
      const sixHoursAgo = new Date(Date.now() - 6 * 3_600_000);

      // 1. Incomplete unpaid checkout with delivered reminder email.
      const unpaidEmail = `abandoned.unpaid.${tag}@example.com`;
      const unpaid = await beginCheckout(app, shop, stripe, [{ variant: pass, quantity: 1 }], [], unpaidEmail);
      await db.execute(sql`update base.cm__checkouts set created_at = ${sixHoursAgo} where id = ${unpaid.checkout.id}`);
      await db.execute(sql`update base.cm__carts set updated_at = ${sixHoursAgo} where id = ${unpaid.cart.id}`);
      await queueAbandonedReminders(db, { afterHours: 4, orgId: shop.orgId });
      await db.update(cm.outbox).set({ deliveredAt: new Date() }).where(eq(cm.outbox.topic, "checkouts/abandoned"));

      // 2. Paid on Stripe but webhook missed -> recoverable through POST /checkouts/:id/recover.
      const stuckEmail = `abandoned.stuck.${tag}@example.com`;
      const stuck = await beginCheckout(app, shop, stripe, [{ variant: pass, quantity: 2 }], [], stuckEmail);
      stripe.listedSessions.push({
        ...sessionObject({
          checkoutId: stuck.checkout.id, orgId: shop.orgId, sessionId: stuck.sessionId,
          amountTotal: Number(stuck.checkout.totalMinor), paymentIntent: `pi_e2e_stuck_${tag}`, email: stuckEmail, currency: "usd",
        }),
        status: "complete",
        livemode: false,
      });

      // 3. Reminder-recovered checkout (reminded, then completed via webhook).
      const recoveredEmail = `abandoned.recovered.${tag}@example.com`;
      const recovered = await beginCheckout(app, shop, stripe, [{ variant: pass, quantity: 1 }], [], recoveredEmail);
      await db.execute(sql`update base.cm__checkouts set created_at = ${sixHoursAgo} where id = ${recovered.checkout.id}`);
      await db.execute(sql`update base.cm__carts set updated_at = ${sixHoursAgo} where id = ${recovered.cart.id}`);
      await queueAbandonedReminders(db, { afterHours: 4, orgId: shop.orgId });
      await db.update(cm.outbox).set({ deliveredAt: new Date() }).where(eq(cm.outbox.topic, "checkouts/abandoned"));
      const recEv = stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: recovered.checkout.id, orgId: shop.orgId, sessionId: recovered.sessionId,
        amountTotal: Number(recovered.checkout.totalMinor), paymentIntent: `pi_e2e_rec_${tag}`, email: recoveredEmail, currency: "usd",
      }));
      const hook = await deliver(app, shop.orgId, recEv);
      if (hook.status !== 200) return reply(500, { error: `recovered webhook ${hook.status}` });
      const [recOrder] = await db.select().from(cm.orders).where(eq(cm.orders.email, recoveredEmail));
      return reply(200, {
        tag,
        unpaid: { id: unpaid.checkout.id, email: unpaidEmail },
        stuck: { id: stuck.checkout.id, email: stuckEmail },
        recovered: { id: recovered.checkout.id, email: recoveredEmail, orderNumber: recOrder?.number ?? null },
      });
    }
    return reply(404, { error: "unknown control path" });
  } catch (error) {
    return reply(500, { error: String(error?.message ?? error) });
  }
}).listen(PORT + 100, "127.0.0.1");

const shutdown = async () => {
  control.close();
  server.close();
  await pool.end();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
