// CHECKOUT-PAGE-SQL3: how many statements the hosted checkout page, the thank-you page, the "confirming your payment" page and the status poll send
// to Postgres, counted on the wire (every pg round trip, BEGIN and COMMIT included), and that none of them sends a statement on a pg client that is
// still busy with another (pg 8 warns "Calling client.query() when the client is already executing a query is deprecated"; pg 9 removes the queue).
// A change that adds a statement fails here and has to raise the budget on purpose; a change that alters what a page answers (status, headers, CSP,
// cookies, HTML) fails the parity half, whose snapshot (page-sql-budget.parity.json) was taken from the code before the round trips were cut
// (c9b7e2d0). SQL_PROFILE=1 prints each counted statement and its time; PARITY_WRITE=1 rewrites the snapshot (only ever from the base revision).
import { registerBillingRoute } from "../subscriptions/test-support.ts";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import pg from "pg";
import { writeCart } from "../cart/cart.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { loadShopSettings, withShopSettings } from "../shop/settings.ts";
import type { ShopSettings } from "../shop/settings.ts";
import { checkoutBlocks, checkouts, media, orderGiftCards, orders, products, sellingPlanGroupProducts, sellingPlanGroups, sellingPlans, shopDomains, shopPolicies, shops, variants } from "../db/schema.ts";
import { codeHash, issueGiftCard } from "../giftcards/store.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { settleBackgroundDeliveries } from "../webhooks/outbox.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { chargeObject, deliver, sessionObject, stripeEvent } from "./test-support.ts";

/**
 * The statement ceilings, as measured on PostgreSQL 18, for each login. The restricted login (the role production uses) sends a statement that runs
 * on its own as `begin; set_config(org)`, the statement and `commit`, so each costs it three round trips where the owner login sends one. Lower a
 * ceiling when a change removes statements; raising one is a decision, not a fix. The checkout page counts include starting the checkout
 * (startCheckout, CHECKOUT-START-SQL1): 16 statements of the 17 on the owner login; the page's own reads are the one left.
 */
const RESTRICTED = process.env.TEST_APP_ROLE === "restricted";
const BUDGETS = {
  //                         owner  restricted   before (c9b7e2d0): owner / restricted
  checkoutPageFirst:        [17,    19],      //  28 / 42, 3 statements sent on a busy client
  checkoutPageReload:       [35,    37],      //  46 / 60, 3 statements sent on a busy client
  checkoutPageTipping:      [17,    19],
  checkoutPageSubscription: [17,    19],      //  28 / 42, 3 statements sent on a busy client
  thanksPending:            [4,     12],      //   8 / 24
  statusPending:            [2,     6],       //   2 / 6
  thanksOrder:              [8,     24],      //  20 / 60
  statusReady:              [2,     6],       //   3 / 9
} as const;
const BUDGET = Object.fromEntries(Object.entries(BUDGETS).map(([k, [owner, restricted]]) => [k, RESTRICTED ? restricted : owner])) as Record<keyof typeof BUDGETS, number>;
const PROFILE = process.env.SQL_PROFILE === "1";
const WRITE = process.env.PARITY_WRITE === "1";
const PARITY_FILE = new URL("./page-sql-budget.parity.json", import.meta.url);

// The restricted login asks once per pooled connection whether row-level security applies to it, and the owner login binds the org after a
// transaction's BEGIN (src/db/org-scope.ts, src/db/client.ts withTx). Neither is the page's own work, so neither is counted and the budgets hold on
// both logins (as in order-sql-budget.test.ts and src/catalog/query-count.test.ts).
const NOT_COUNTED = /^select set_config\('app\.org_id'|^select not \(rolsuper or rolbypassrls\)/;
type Busy = pg.Client & { _activeQuery?: unknown; _queryQueue?: unknown[] };
let log: { text: string; ms: number }[] | null = null;
/**
 * Statements a page request sent on a pg client while that client was still running or queueing another. This is stricter than pg's own notice,
 * which fires only from the second queued statement and once per process.
 */
const overlaps: string[] = [];
const send = pg.Client.prototype.query;
pg.Client.prototype.query = function (this: Busy, ...args: unknown[]) {
  const first = args[0] as string | { text?: string };
  const text = (typeof first === "string" ? first : first?.text ?? "?").replace(/\s+/g, " ").trim();
  if (log && (this._activeQuery || (this._queryQueue?.length ?? 0) > 0)) overlaps.push(text.slice(0, 160));
  const run = () => (send as (...a: unknown[]) => unknown).apply(this, args);
  if (!log || NOT_COUNTED.test(text)) return run();
  const entry = { text, ms: 0 };
  log.push(entry);
  const started = performance.now();
  const done = () => { entry.ms = performance.now() - started; };
  const cb = args[args.length - 1];
  if (typeof cb === "function") args[args.length - 1] = (...r: unknown[]) => { done(); return (cb as (...a: unknown[]) => unknown)(...r); };
  const out = run();
  if (out && typeof (out as Promise<unknown>).then === "function") (out as Promise<unknown>).then(done, done);
  return out;
} as typeof pg.Client.prototype.query;

// pg's own notice (a DeprecationWarning) and anything about it printed through console.warn while a page request runs.
const warnings: string[] = [];
const PG_NOTICE = /client\.query\(\)|pg@9/i;
process.on("warning", (w) => { if (log && PG_NOTICE.test(w.message)) warnings.push(w.message); });
const warn = console.warn;
console.warn = (...args: unknown[]) => { if (log && PG_NOTICE.test(args.map(String).join(" "))) warnings.push(args.map(String).join(" ")); return warn(...args); };

/** Runs `run` and counts the statements it sends; nothing else may use the database meanwhile. */
async function counted<T>(name: keyof typeof BUDGET, run: () => Promise<T>): Promise<T> {
  log = [];
  const before = overlaps.length;
  const started = performance.now();
  try {
    return await run();
  } finally {
    const sent = log;
    log = null;
    if (PROFILE) {
      console.log(`\n## ${name}: ${sent.length} statements, ${overlaps.length - before} overlapping, ${(performance.now() - started).toFixed(2)} ms`);
      for (const [i, s] of sent.entries()) console.log(`${String(i + 1).padStart(3)} ${s.ms.toFixed(2).padStart(7)}ms  ${s.text.slice(0, 200)}`);
    } else {
      assert.ok(sent.length <= BUDGET[name], `${name} sent ${sent.length} statements, budget ${BUDGET[name]}:\n${sent.map((s) => s.text.slice(0, 120)).join("\n")}`);
      assert.deepEqual(overlaps.slice(before), [], `${name} sent statements on a busy pg client`);
    }
  }
}

/**
 * What a response says, with what differs from run to run taken out: ids, cart tokens (raw and public) and keys, Stripe's per-run names and secrets, gift card codes,
 * times and dates. Everything else (status, the headers a browser acts on, the policy, the cookie's attributes and every byte of the body) stays in.
 */
const SUBS: [RegExp, string][] = [
  [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>"],
  [/(cs_test_\d+)_[0-9a-f]+/g, "$1"],
  [/\b[0-9a-f]{32}\b/g, "<token>"], // publicCartToken: an HMAC of the org and the cart's id
  [/\b(?:pi|seti|cus|sub|in)_[A-Za-z0-9_]+_secret_[A-Za-z0-9]+/g, "<secret>"],
  [/\b[A-Z0-9]{4}(?:-[A-Z0-9]{4}){3}\b/g, "<code>"],
  [/•••• [A-Z0-9]{4}/g, "•••• <last4>"],
  [/\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d(?::?\d\d)?)?/g, "<ts>"],
  [/\b(?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4}\b/g, "<date>"],
];
async function answer(res: Response, secrets: string[]) {
  let body = await res.text();
  const headers: Record<string, string> = {};
  for (const name of ["content-type", "cache-control", "referrer-policy", "x-content-type-options", "content-security-policy", "location", "set-cookie"]) {
    const value = res.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  const scrub = (text: string) => {
    for (const s of secrets) if (s) text = text.split(s).join("<secret>");
    for (const [re, to] of SUBS) text = text.replace(re, to);
    // The status cookie's value is a MAC over the cart and a time: its name, path and attributes are what a browser acts on.
    return text.replace(/(checkout_done[^=]*)=[^;]+/g, "$1=<mac>");
  };
  body = scrub(body);
  for (const k of Object.keys(headers)) headers[k] = scrub(headers[k]);
  return { status: res.status, headers, body };
}

const snapshots: Record<string, unknown> = WRITE || PROFILE ? {} : JSON.parse(readFileSync(PARITY_FILE, "utf8"));
const same = (name: string, got: unknown) => {
  if (WRITE) snapshots[name] = got;
  else if (!PROFILE) assert.deepEqual(got, snapshots[name], `${name} differs from the base snapshot`);
};

const LOGO = "https://shop.brand.example/files/logo.png";
const THEME = { accentColor: "#7C3AED", backgroundColor: "#FFFDF8", headerBackgroundColor: "#111827", headerTextColor: "#FFFFFF", fontFamily: "serif", borderRadiusPx: 2, logoUrl: LOGO, logoMaxHeightPx: 36 };
const row = { order: 1, enabled: true };
const BLOCKS = [
  { ...row, id: "stars", slot: "before_express_checkout", type: "rating_banner", score: "4.6", maxStars: 5, starStyle: "stars", starColor: "#FFD144", label: "Based on customer reviews", backgroundColor: "#263241" },
  { ...row, id: "info", slot: "before_pay_button", type: "callout_banner", tone: "info", title: "Shipping", body: "Packing takes two days." },
  { ...row, id: "delivery", slot: "after_order_summary", type: "trust_grid", columns: 2, items: [
    { icon: "truck", title: "Delivery", subtitle: "Tracked" }, { icon: { url: "https://shop.brand.example/box.svg", alt: "Box" }, title: "Returns", subtitle: "Easy" },
  ] },
  { ...row, id: "thanks", slot: "thank_you_after_details", type: "quote_card", quote: "Arrived early.", attribution: "Verified customer" },
];

describe("CHECKOUT-PAGE-SQL3: statement budget, pg client concurrency and parity of the checkout and thank-you pages", () => {
  let w: OrderWorld;
  let weeklyGid: string;
  let shopSettings: ShopSettings;
  const card = { id: randomUUIDv7(), gid: "gid://shopify/ProductVariant/911", title: "$50" };
  let n = 0;

  before(async () => {
    w = await orderWorld("pagesqlbudget", { stockA: 500 });
    const { orgId } = w.shop;
    const [product] = await w.db.select({ id: products.id }).from(products).where(eq(products.orgId, orgId));
    // The shop's brand, its verified domain, its policies (one of them the contact page), its theme with a logo, a product image and its blocks.
    await w.db.update(shops).set({ brandLogoUrl: LOGO, contactEmail: null }).where(eq(shops.orgId, orgId));
    await w.db.insert(shopDomains).values({ orgId, host: "shop.brand.example", verified: true });
    let legacy = 700n;
    for (const [kind, title, handle] of [["refund", "Refund policy", "refund-policy"], ["privacy", "Privacy policy", "privacy-policy"], ["contact", "Contact", "contact"]] as const) {
      await w.db.insert(shopPolicies).values({ orgId, kind, legacyId: ++legacy, title, handle, bodyHtml: `<p>${title}</p>` });
    }
    await w.t.pool.query("insert into base.cm__checkout_settings (org_id, theme, theme_version) values ($1, $2, 1)", [orgId, JSON.stringify(THEME)]);
    await w.db.insert(media).values({ orgId, id: randomUUIDv7(), legacyId: 900n, productId: product.id, position: 0, kind: "image", url: "https://cdn.shop.example/tee.jpg", alt: "A tee" });
    await w.db.insert(checkoutBlocks).values({ orgId, version: 1, blocks: BLOCKS });
    // A gift card product (bought cards show on the thank-you page) and a card to pay part of an order with.
    const giftProduct = randomUUIDv7();
    await w.db.insert(products).values({ orgId, id: giftProduct, legacyId: 910n, handle: "gift-card", title: "Gift card", isGiftCard: true });
    await w.db.insert(variants).values({ orgId, id: card.id, legacyId: 911n, productId: giftProduct, title: "$50", position: 1, priceMinor: 5000n, currency: "CAD", inventoryTracked: false, requiresShipping: false });
    await withTx(w.db, (tx) => issueGiftCard(tx, orgId, { initialMinor: 1200, currency: "CAD", codeSha256: codeHash("PAGECARD0000013"), lastCharacters: "0013", expiresAt: null, note: null }, "test", randomUUIDv7()));
    // Two connected custom pixels (the pages frame them) and a disconnected one (they do not).
    for (const [name, connect] of [["Meta", true], ["Ads", true], ["Old", false]] as const) {
      const made = await w.ok("POST", "/custom-pixels", { name, code: `analytics.subscribe('all_events', function () { /* ${name} */ });`, allowedDomains: ["connect.facebook.net"] }, 201) as { id: string };
      if (connect) await w.ok("POST", `/custom-pixels/${made.id}/connect`, {});
    }
    // A weekly plan on the tee, written straight to its tables: the admin route reads the group back with three statements on one transaction at once
    // (src/subscriptions/plans.ts readGroups), which would spend pg's once-per-process notice before any page runs.
    const groupId = randomUUIDv7();
    await w.db.insert(sellingPlanGroups).values({ orgId, id: groupId, legacyId: 960n, name: "Subscribe and save", optionNames: ["Delivery every"] });
    await w.db.insert(sellingPlans).values({ orgId, id: randomUUIDv7(), legacyId: 961n, groupId, position: 0, name: "Every week", optionValues: ["1 week"],
      billingInterval: "WEEK", billingIntervalCount: 1, deliveryInterval: "WEEK", deliveryIntervalCount: 1, adjustmentType: "percentage", adjustmentValue: 10n });
    await w.db.insert(sellingPlanGroupProducts).values({ orgId, groupId, productId: product.id });
    weeklyGid = "gid://shopify/SellingPlan/961";
    // The shop's dispatch (src/server.ts withShop) reads its settings once per request and binds them before any route runs.
    shopSettings = await loadShopSettings(w.db, orgId);
  });
  after(async () => { await w.done(); });

  const cart = async (lines: { merchandiseId: string; quantity: number; sellingPlanId?: string }[], codes: string[] = [], gift: string[] = []) => {
    const made = await writeCart(w.shop.ctx, { kind: "create", input: { lines, discountCodes: codes, giftCardCodes: gift, buyerIdentity: { email: `page${++n}@example.com` } } });
    assert.deepEqual(made.userErrors, []);
    return made.cart!;
  };
  /** A request as the shop's domain serves it: its dispatch is bound to the shop (src/shop/resolve.ts), as the restricted login needs, and to its settings. */
  const get = (path: string) => withOrg(w.shop.orgId, () => withShopSettings(w.shop.orgId, shopSettings, () => w.app.request(path)));
  const page = (c: Awaited<ReturnType<typeof cart>>) => get(`/checkouts/cn/${c.credentials.token}?key=${c.credentials.key}`);
  /** The cart's open checkout (a reload releases the one before and opens another). */
  const checkoutOf = async (cartId: string) => (await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, cartId), eq(checkouts.status, "open"))))[0];
  const secretsOf = (c: Awaited<ReturnType<typeof cart>>, sessionId?: string | null) => {
    const session = sessionId ? w.stripe.sessions.get(sessionId) : undefined;
    return [c.credentials.key, c.credentials.token, (session as { client_secret?: string } | undefined)?.client_secret ?? ""];
  };

  async function pageScenario(key: keyof typeof BUDGET, c: Awaited<ReturnType<typeof cart>>) {
    const res = await counted(key, () => page(c));
    const checkout = await checkoutOf(c.cart.id);
    const got = await answer(res, secretsOf(c, checkout?.stripeSessionId));
    assert.equal(got.status, 200, got.body.slice(0, 400));
    same(key, got);
    return checkout;
  }

  let open: typeof checkouts.$inferSelect;
  let openCart: Awaited<ReturnType<typeof cart>>;

  // The tests share one shop and run in order.
  test("hosted checkout page: first visit (starts the checkout), a code, theme, policies, blocks, images", async () => {
    openCart = await cart([{ merchandiseId: w.shop.A.gid, quantity: 2 }, { merchandiseId: w.shop.B.gid, quantity: 1 }], ["SAVE10"]);
    open = await pageScenario("checkoutPageFirst", openCart);
  });

  test("hosted checkout page: a reload of the same cart", async () => {
    open = await pageScenario("checkoutPageReload", openCart);
  });

  test("hosted checkout page: a subscription line", async () => {
    await registerBillingRoute(w.db, w.shop.orgId);
    await pageScenario("checkoutPageSubscription", await cart([{ merchandiseId: w.shop.A.gid, quantity: 1, sellingPlanId: weeklyGid }]));
  });

  test("confirming page and status poll: Stripe says paid, the order is not there yet", async () => {
    const sessionId = open.stripeSessionId!;
    w.stripe.complete(sessionId, "paid");
    const res = await counted("thanksPending", () => get(`/orders/thanks?session_id=${encodeURIComponent(sessionId)}`));
    same("thanksPending", await answer(res, secretsOf(openCart, sessionId)));
    const status = await counted("statusPending", () => get(`/orders/status?session_id=${encodeURIComponent(sessionId)}`));
    same("statusPending", await answer(status, []));
  });

  test("thank-you page: a paid order with a gift card payment, a bought gift card, a code, blocks and the contact page", async () => {
    const c = await cart([{ merchandiseId: w.shop.B.gid, quantity: 2 }, { merchandiseId: card.gid, quantity: 1 }], ["SAVE10"], ["PAGE-CARD-0000-013"]);
    assert.equal((await page(c)).status, 200); // starts the checkout
    const checkout = await checkoutOf(c.cart.id);
    const pi = "pi_page_sql_1";
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: checkout.id, orgId: w.shop.orgId, sessionId: checkout.stripeSessionId!, amountTotal: Number(checkout.totalMinor) - Number(checkout.giftCardMinor ?? 0n), paymentIntent: pi,
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const charge = stripeEvent("charge.succeeded", { ...chargeObject({ paymentIntent: pi, amountRefunded: 0, orgId: w.shop.orgId }), payment_method_details: { type: "card", card: { brand: "visa", last4: "4242" } } });
    assert.equal((await deliver(w.app, w.shop.orgId, charge)).status, 200);
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, checkout.id)));
    assert.ok(order, "the order was made");
    const issued = await w.db.select().from(orderGiftCards).where(and(eq(orderGiftCards.orgId, w.shop.orgId), eq(orderGiftCards.orderId, order.id)));
    assert.equal(issued.length, 1, "the bought card was issued");
    const sessionId = checkout.stripeSessionId!;
    // Finish webhook replay and email delivery before the page measurement starts counting all pooled clients.
    await settleBackgroundDeliveries();
    await settleBackgroundEmails();
    const res = await counted("thanksOrder", () => get(`/orders/thanks?session_id=${encodeURIComponent(sessionId)}`));
    const got = await answer(res, secretsOf(c, sessionId));
    assert.equal(got.status, 200);
    assert.match(got.body, /Gift cards you bought/);
    same("thanksOrder", got);
    const status = await counted("statusReady", () => get(`/orders/status?session_id=${encodeURIComponent(sessionId)}`));
    same("statusReady", await answer(status, []));
  });

  test("enabled tipping uses the first-visit statement budget", async () => {
    shopSettings = { ...shopSettings, checkout: { ...shopSettings.checkout, tippingEnabled: true } };
    await pageScenario("checkoutPageTipping", await cart([{ merchandiseId: w.shop.A.gid, quantity: 1 }]));
  });

  test("no statement was sent on a busy pg client, and pg printed no concurrency warning", () => {
    if (PROFILE || WRITE) return;
    assert.deepEqual(overlaps, []);
    assert.deepEqual(warnings, []);
  });

  test("write the parity snapshot (PARITY_WRITE=1 only)", () => {
    if (WRITE) writeFileSync(PARITY_FILE, JSON.stringify(snapshots, null, 1) + "\n");
  });
});
