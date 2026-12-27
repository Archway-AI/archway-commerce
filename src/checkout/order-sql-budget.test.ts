// CHECKOUT-ORDER-SQL2: how many statements a checkout's completion (ensureOrder, the work of Stripe's checkout.session.completed) sends to
// Postgres, counted on the wire (every pg round trip, BEGIN and COMMIT included), and everything it writes. A change that adds a statement fails
// here and has to raise the budget on purpose; a change that alters an order, its lines, its stock, its codes, its contract or its outbox rows
// fails the parity half, whose snapshot (order-sql-budget.parity.json) was taken from the code before the round trips were cut (ad2567f7).
// SQL_PROFILE=1 prints each counted statement and its time; PARITY_WRITE=1 rewrites the snapshot (only ever from the base revision).
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import pg from "pg";
import { writeCart } from "../cart/cart.ts";
import { discountUseShard } from "../cart/store.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import {
  carts, checkouts, customers, discountCodes, fulfillmentOrderLines, fulfillmentOrders, inventoryAdjustments, inventoryLevels, inventoryReservations,
  orderDiscounts, orderLines, orders, outbox, paymentTransactions, products, sellingPlans, subscriptionContracts, variants,
} from "../db/schema.ts";
import { marketWorld, type MarketWorld } from "../markets/test-support.ts";
import { GROUP_BODY, registerBillingRoute } from "../subscriptions/test-support.ts";
import { sessionObject, setTestOnHand } from "./test-support.ts";
import { ensureOrder, type SessionLike } from "./orders.ts";
import { releaseCheckout } from "./release.ts";
import { startCheckout } from "./start.ts";

/** The statement ceilings, as measured on PostgreSQL 18. Lower one when a change removes statements; raising one is a decision, not a fix. */
const BUDGET = {
  orderOneLine: 47, // 57 before; 49 before SCALE-SHOP-COUNTERS1 (one counter UPDATE replaces the shop row's SELECT FOR UPDATE and UPDATE); 48 until re-measured at ee7bdbc3 (PERF-TRACK1-3)
  orderThreeLines: 48, // 70 before; 50 before SCALE-SHOP-COUNTERS1; 49 until re-measured at ee7bdbc3
  orderSubscriptionMarket: 47, // 64 before (db/0807 contractAppOf adds one read on both sides); 49 before SCALE-SHOP-COUNTERS1; 48 until re-measured at ee7bdbc3 (PERF-TRACK1-3)
  orderRedelivery: 9, // 9 before
  orderReleasedHolds: 62, // 61 before db/0893 (one cm__order_shipping_lines insert per order, T2 split shipping); 69 before; 63 before SCALE-SHOP-COUNTERS1; 62 until re-measured at ee7bdbc3
};
const PROFILE = process.env.SQL_PROFILE === "1";
const WRITE = process.env.PARITY_WRITE === "1";
const PARITY_FILE = new URL("./order-sql-budget.parity.json", import.meta.url);

let log: { text: string; ms: number }[] | null = null;
// Both logins bind withTx's org with the transaction's BEGIN, in one round trip; a BEGIN outside withTx on the owner login can still send it after (src/db/client.ts withTx).
// The restricted login also asks once per pooled connection whether row-level security applies to it (src/db/org-scope.ts). Neither is the
// completion's own work, so neither is counted and the budgets hold on both logins.
const OWNER_BIND = /^select set_config\('app\.org_id'|^select not \(rolsuper or rolbypassrls\)/;
const send = pg.Client.prototype.query;
pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
  const run = () => (send as (...a: unknown[]) => unknown).apply(this, args);
  if (!log) return run();
  const first = args[0] as string | { text?: string };
  const entry = { text: (typeof first === "string" ? first : first?.text ?? "?").replace(/\s+/g, " ").trim(), ms: 0 };
  if (OWNER_BIND.test(entry.text)) return run();
  log.push(entry);
  const started = performance.now();
  const out = run();
  const done = () => { entry.ms = performance.now() - started; };
  if (out && typeof (out as Promise<unknown>).then === "function") (out as Promise<unknown>).then(done, done);
  return out;
} as typeof pg.Client.prototype.query;

/** Runs `run` and counts the statements it sends; nothing else may use the database meanwhile. */
async function counted<T>(name: keyof typeof BUDGET, run: () => Promise<T>): Promise<T> {
  log = [];
  const started = performance.now();
  try {
    return await run();
  } finally {
    const sent = log;
    log = null;
    if (name === "orderOneLine" || name === "orderThreeLines" || name === "orderSubscriptionMarket") {
      const stock = sent.findIndex(({ text }) => text.includes("cm__inventory_levels") && /for (no key )?update/i.test(text));
      assert.ok(stock >= 0, `${name} must update inventory`);
      assert.match(sent[stock + 1].text, /^commit$/i, `${name} must commit immediately after locking stock`);
    }
    if (PROFILE) {
      console.log(`\n## ${name}: ${sent.length} statements, ${(performance.now() - started).toFixed(2)} ms`);
      for (const [i, s] of sent.entries()) console.log(`${String(i + 1).padStart(3)} ${s.ms.toFixed(2).padStart(7)}ms  ${s.text.slice(0, 160)}`);
    } else {
      assert.ok(sent.length <= BUDGET[name], `${name} sent ${sent.length} statements, budget ${BUDGET[name]}:\n${sent.map((s) => s.text.slice(0, 120)).join("\n")}`);
    }
  }
}

/**
 * Ids, timestamps and Stripe's per-run names out, everything else in: the text two runs of the same scenario must agree on byte for byte. Line lists
 * are sorted by their content: the lines of one order are written in one millisecond, so their uuidv7 ids (and every list read in id order) do not
 * keep the cart's order from run to run, before this change as after it.
 */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const SESSION = /(cs_test_\d+)_[0-9a-f]+/g;
const ISO = /\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d(?::?\d\d)?)?/g;
const LINE_KEYS = ["variant_id", "variantId", "line_item_id", "orderLineId", "v"];
function sortLines(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(sortLines);
    const lines = items.length > 1 && items.every((x) => x && typeof x === "object" && !Array.isArray(x) && LINE_KEYS.some((k) => k in (x as object)));
    return lines ? items.map((x) => [JSON.stringify(x), x] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, x]) => x) : items;
  }
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, x]) => [k, sortLines(x)]));
  return value;
}
function normalize(value: unknown): unknown {
  const text = JSON.stringify(value, function (key, v) {
    const raw = (this as Record<string, unknown>)[key];
    if (key === "captureMethod" || key === "authorizedMinor" || key === "authorizationExpiresAt") {
      assert.equal(raw, key === "captureMethod" ? "automatic" : key === "authorizedMinor" ? 0n : null);
      return undefined;
    }
    if (["landedCostProvider", "landedCostAccountId", "landedCostMode", "landedCostQuoteId", "landedCostOrderRef",
      "landedCostGuaranteed", "dutyMinor", "importTaxMinor", "customsFeeMinor"].includes(key)) {
      assert.equal(raw, key.endsWith("Minor") ? 0n : key === "landedCostGuaranteed" ? false : null);
      return undefined;
    }
    // Paid checkout never creates manual terms. Staging telemetry arrives only after commit.
    if (key === "manualPaymentTerms" || key === "commitDurationMs") {
      assert.equal(raw, null);
      return undefined;
    }
    if (raw instanceof Date) return "<ts>";
    return typeof v === "bigint" ? `${v}n` : v;
  }).replace(UUID, "<id>").replace(ISO, "<ts>").replace(SESSION, "$1");
  return sortLines(JSON.parse(text));
}

const snapshots: Record<string, unknown> = WRITE ? {} : JSON.parse(readFileSync(PARITY_FILE, "utf8"));
const same = (name: string, actual: unknown) => {
  const got = normalize(actual);
  if (WRITE) snapshots[name] = got;
  else if (!PROFILE) assert.deepEqual(got, snapshots[name], `${name} differs from the base snapshot`);
};

describe("CHECKOUT-ORDER-SQL2: statement budget and parity of a checkout's completion (ensureOrder)", () => {
  let w: MarketWorld;
  let monthlyGid: string;
  let C: { id: string; gid: string };
  let n = 0;

  before(async () => {
    w = await marketWorld("osqlbudget", { shippingCountries: ["US", "CA", "GB"] });
    const { orgId, locationId } = w.shop;
    await setTestOnHand(w.db, orgId, w.shop.A.id, locationId, 100);
    // A third variant, so a cart can carry three lines.
    const [product] = await w.db.select({ id: products.id }).from(products).where(eq(products.orgId, orgId));
    const cId = randomUUIDv7();
    await w.db.insert(variants).values({ orgId, id: cId, legacyId: 13n, productId: product.id, title: "Medium", position: 13, priceMinor: 1500n, currency: "USD" });
    await w.db.insert(inventoryLevels).values({ orgId, variantId: cId, locationId, onHand: 0 });
    await setTestOnHand(w.db, orgId, cId, locationId, 50);
    C = { id: cId, gid: "gid://shopify/ProductVariant/13" };
    await w.ok("POST", "/selling-plan-groups", GROUP_BODY(product.id), 201);
    const [monthly] = await w.db.select().from(sellingPlans).where(and(eq(sellingPlans.orgId, orgId), eq(sellingPlans.adjustmentType, "fixed_amount")));
    monthlyGid = `gid://shopify/SellingPlan/${monthly.legacyId}`;
  });
  after(async () => { await w.t.drop(); });

  const name = (id: string) => (id === w.shop.A.id ? "A" : id === w.shop.B.id ? "B" : id === C.id ? "C" : id);

  /** A cart made and its checkout started through the real code (the route binds the shop first). */
  async function open(country: string, lines: { merchandiseId: string; quantity: number; sellingPlanId?: string }[], codes: string[], email: string) {
    const made = await writeCart({ ...w.shop.ctx, country }, { kind: "create", input: { lines, discountCodes: codes, buyerIdentity: { email } } });
    assert.deepEqual(made.userErrors, []);
    const { token, key } = made.cart!.credentials;
    const started = await withOrg(w.shop.orgId, () => startCheckout(w.db, w.checkout as Parameters<typeof startCheckout>[1], token, key));
    assert.equal(started.kind, "page");
    const [checkout] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, made.cart!.cart.id)));
    return checkout;
  }

  /** Stripe's completed session of a checkout: paid, in its currency, with an address in its market. */
  function paidSession(checkout: typeof checkouts.$inferSelect, email: string, extra: Partial<SessionLike> = {}): SessionLike {
    const address = checkout.currency.trim() === "USD" ? { country: "US", state: "NY", postalCode: "10001" } : undefined;
    return {
      ...sessionObject({
        checkoutId: checkout.id, orgId: w.shop.orgId, sessionId: checkout.stripeSessionId!, amountTotal: Number(checkout.totalMinor), currency: checkout.currency.trim().toLowerCase(),
        paymentStatus: "paid", email, paymentIntent: `pi_osql_${++n}`, ...(address ? { address } : {}),
      }),
      ...extra,
    } as unknown as SessionLike;
  }

  // As in receiveEvent, the event context carries the verified account, independent of the checkout being checked.
  let billing: Awaited<ReturnType<typeof registerBillingRoute>>;
  const complete = (session: SessionLike, routed = true) =>
    withTx(w.db, (tx) => ensureOrder(tx, { orgId: w.shop.orgId, eventId: `evt_osql_${session.id}`, now: new Date(),
      route: routed && billing ? { orgId: w.shop.orgId, paymentProvider: "stripe", live: false,
        accountId: billing.providerAccountId, merchantAccountId: billing.merchantAccountId } : undefined }, session, { livemode: false }), { orgId: w.shop.orgId });

  /** What a completion answered and wrote: the order, its lines, codes, money, stock, holds, ledger, fulfilment, contract, customer and outbox rows. */
  async function written(result: Awaited<ReturnType<typeof complete>>, checkoutId: string, outboxBefore: Set<string>) {
    const { orgId } = w.shop;
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, checkoutId)));
    const lines = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id)));
    const discounts = await w.db.select().from(orderDiscounts).where(and(eq(orderDiscounts.orgId, orgId), eq(orderDiscounts.orderId, order.id)));
    const money = await w.db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, orgId), eq(paymentTransactions.orderId, order.id)));
    const levels = await w.db.select({ v: inventoryLevels.variantId, onHand: inventoryLevels.onHand, reserved: inventoryLevels.reserved, committed: inventoryLevels.committed, version: inventoryLevels.version })
      .from(inventoryLevels).where(eq(inventoryLevels.orgId, orgId));
    const holds = await w.db.select({ v: inventoryReservations.variantId, q: inventoryReservations.quantity, status: inventoryReservations.status })
      .from(inventoryReservations).where(and(eq(inventoryReservations.orgId, orgId), eq(inventoryReservations.checkoutId, checkoutId)));
    const ledger = await w.db.select({ v: inventoryAdjustments.variantId, onHand: inventoryAdjustments.onHandDelta, committed: inventoryAdjustments.committedDelta, reason: inventoryAdjustments.reason, refType: inventoryAdjustments.refType })
      .from(inventoryAdjustments).where(and(eq(inventoryAdjustments.orgId, orgId), eq(inventoryAdjustments.refId, order.id)));
    // Uncapped codes count into base.cm__discount_code_use_shards (db/0878), so their total uses sum base + shards and cm__discount_codes.version stays untouched.
    const { rows: uses } = await w.db.execute<{ code: string | null; used: number; version: number }>(sql`
      select d.code,
        (d.used_count + coalesce((select sum(s.used_count)::int from base.cm__discount_code_use_shards s where s.org_id = d.org_id and s.discount_id = d.id), 0))::int as used,
        d.version
      from base.cm__discount_codes d where d.org_id = ${orgId}`);
    const [checkout] = await w.db.select({ status: checkouts.status, version: checkouts.version, closeRequestedAt: checkouts.closeRequestedAt, cartId: checkouts.cartId })
      .from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId)));
    const [cart] = await w.db.select({ status: carts.status, version: carts.version }).from(carts).where(and(eq(carts.orgId, orgId), eq(carts.id, checkout.cartId)));
    const fos = await w.db.select().from(fulfillmentOrders).where(and(eq(fulfillmentOrders.orgId, orgId), eq(fulfillmentOrders.orderId, order.id)));
    const foLines = fos.length ? await w.db.select().from(fulfillmentOrderLines).where(and(eq(fulfillmentOrderLines.orgId, orgId), inArray(fulfillmentOrderLines.fulfillmentOrderId, fos.map((f) => f.id)))) : [];
    const contracts = await w.db.select().from(subscriptionContracts).where(and(eq(subscriptionContracts.orgId, orgId), eq(subscriptionContracts.checkoutId, checkoutId)));
    const customer = order.customerId ? (await w.db.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, order.customerId))))[0] : null;
    // Insert order within ensureOrder's transaction: cmin is the per-transaction command counter (unlike ctid, it stays monotonic when the FSM reuses space on an earlier 8 KB page).
    const events = (await w.db.select({ id: outbox.id, topic: outbox.topic, payload: outbox.payload, email: outbox.emailRecipient }).from(outbox)
      .where(eq(outbox.orgId, orgId)).orderBy(asc(sql`cmin::text::bigint`), asc(sql`ctid`))).filter((e) => !outboxBefore.has(e.id));
    const byVariant = <T extends { v: string }>(rows: T[]) => rows.map((r) => ({ ...r, v: name(r.v) })).sort((a, b) => a.v.localeCompare(b.v) || JSON.stringify(a, (_k, x) => (typeof x === "bigint" ? `${x}` : x)).localeCompare(JSON.stringify(b, (_k, x) => (typeof x === "bigint" ? `${x}` : x))));
    return {
      answer: result ? { created: result.created, order: result.order } : null,
      order, lines: lines.map((l) => ({ ...l, v: name(l.variantId ?? "") })).sort((a, b) => a.v.localeCompare(b.v)),
      discounts: discounts.sort((a, b) => a.code.localeCompare(b.code)),
      money: money.sort((a, b) => a.kind.localeCompare(b.kind) || a.status.localeCompare(b.status)),
      levels: byVariant(levels), holds: byVariant(holds), ledger: byVariant(ledger),
      uses: uses.sort((a, b) => (a.code ?? "").localeCompare(b.code ?? "")), checkout, cart,
      fulfillment: fos.map((f) => ({ ...f, lines: foLines.filter((l) => l.fulfillmentOrderId === f.id).map((l) => ({ ...l })).sort((a, b) => a.quantity - b.quantity) })),
      contracts, customer, events,
    };
  }

  const outboxIds = async () => new Set((await w.db.select({ id: outbox.id }).from(outbox).where(eq(outbox.orgId, w.shop.orgId))).map((r) => r.id));

  async function scenario(key: keyof typeof BUDGET, checkout: typeof checkouts.$inferSelect, session: SessionLike) {
    const before = await outboxIds();
    const result = await counted(key, () => complete(session, !!checkout.providerAccountId));
    same(key, await written(result, checkout.id, before));
    return result;
  }

  let first: { checkout: typeof checkouts.$inferSelect; session: SessionLike };

  // The tests share one shop and run in order: each order's stock, code uses and customer are what the next one reads.
  test("one line, primary market, with a code, a new customer", async () => {
    const checkout = await open("US", [{ merchandiseId: w.shop.A.gid, quantity: 2 }], ["SAVE10"], "ada@example.com");
    const session = paidSession(checkout, "ada@example.com");
    const made = await scenario("orderOneLine", checkout, session);
    assert.equal(made?.created, true);
    first = { checkout, session };
  });

  test("three lines, primary market, with a code, a known customer", async () => {
    const checkout = await open("US", [{ merchandiseId: w.shop.A.gid, quantity: 1 }, { merchandiseId: w.shop.B.gid, quantity: 2 }, { merchandiseId: C.gid, quantity: 3 }], ["SAVE10"], "ada@example.com");
    const made = await scenario("orderThreeLines", checkout, paidSession(checkout, "ada@example.com"));
    assert.equal(made?.created, true);
  });

  test("subscription, Canada market (a rate), with its contract", async () => {
    billing = await registerBillingRoute(w.db, w.shop.orgId);
    const checkout = await open("CA", [{ merchandiseId: w.shop.A.gid, quantity: 2, sellingPlanId: monthlyGid }, { merchandiseId: w.shop.B.gid, quantity: 1, sellingPlanId: monthlyGid }], [], "sub@example.com");
    const params = w.stripe.sessions.get(checkout.stripeSessionId!)!.params;
    const session = paidSession(checkout, "sub@example.com", {
      mode: "subscription", subscription: "sub_osql_1", customer: "cus_osql_1", invoice: "in_osql_1", payment_intent: null, metadata: { ...params.metadata } as SessionLike["metadata"],
    });
    const made = await scenario("orderSubscriptionMarket", checkout, session);
    assert.equal(made?.created, true);
  });

  test("the same session again: the same order, nothing written twice", async () => {
    const made = await scenario("orderRedelivery", first.checkout, first.session);
    assert.equal(made?.created, false);
  });

  // The checkout expired before its payment arrived: its holds and its code use were given back, a newer checkout took the code's last use and
  // some of the stock. The order commits what is left straight from stock, notes what it could not, and counts the code past its limit.
  test("a payment after the holds were released: short stock, a low-stock crossing, a code past its limit", async () => {
    const { orgId, locationId, A, B } = w.shop;
    const checkout = await open("US", [{ merchandiseId: A.gid, quantity: 2 }, { merchandiseId: B.gid, quantity: 1 }, { merchandiseId: C.gid, quantity: 1 }], ["FIVEOFF"], "late@example.com");
    assert.equal(await withTx(w.db, (tx) => releaseCheckout(tx, orgId, checkout.id), { orgId }), true);
    await open("US", [{ merchandiseId: A.gid, quantity: 1 }], ["FIVEOFF"], "other@example.com");
    const level = async (variantId: string) => (await w.db.select().from(inventoryLevels).where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantId))))[0];
    const a = await level(A.id);
    await setTestOnHand(w.db, orgId, A.id, locationId, a.committed + a.reserved + 1);
    const b = await level(B.id);
    await w.db.update(inventoryLevels).set({ lowStockThreshold: b.onHand - b.committed - b.reserved - 1 }).where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, B.id)));
    const [expired] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkout.id)));
    assert.equal(expired.status, "expired");
    const made = await scenario("orderReleasedHolds", expired, paidSession(expired, "late@example.com"));
    assert.equal(made?.created, true);
    assert.match(made!.order.attentionReason ?? "", /Insufficient stock to commit 2 of Tee \(Small\)/);
    assert.match(made!.order.attentionReason ?? "", /Discount code FIVEOFF was past its usage limit/);
  });

  // Completions take the shop's counter row and then every level their holds name, in (variant, location) order, in one statement; checkout starts take the
  // same levels in the same order without the counter row. Completions of carts that list the same variants in either order, run beside starts of
  // new checkouts of those variants, all finish: nothing deadlocks, every hold is consumed once and the stock adds up.
  test("concurrent completions and starts of the same variants in opposite line orders neither deadlock nor lose stock", async () => {
    if (PROFILE || WRITE) return;
    const { orgId, A, B, locationId } = w.shop;
    const level = async (variantId: string) => (await w.db.select().from(inventoryLevels).where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantId), eq(inventoryLevels.locationId, locationId))))[0];
    const deadlocks = async () => Number((await w.t.pool.query("select deadlocks from pg_stat_database where datname = current_database()")).rows[0].deadlocks);
    for (const v of [A.id, B.id]) { const l = await level(v); await setTestOnHand(w.db, orgId, v, locationId, l.committed + l.reserved + 100); }
    const pair = (i: number) => (i % 2 ? [{ merchandiseId: B.gid, quantity: 1 }, { merchandiseId: A.gid, quantity: 2 }] : [{ merchandiseId: A.gid, quantity: 2 }, { merchandiseId: B.gid, quantity: 1 }]);
    const ready = [];
    for (let i = 0; i < 8; i++) ready.push(await open("US", pair(i), [], `race${i}@example.com`));
    const carts = [];
    for (let i = 0; i < 8; i++) {
      const made = await writeCart({ ...w.shop.ctx, country: "US" }, { kind: "create", input: { lines: pair(i + 1), buyerIdentity: { email: `start${i}@example.com` } } });
      carts.push(made.cart!.credentials);
    }
    const a = await level(A.id), b = await level(B.id);
    const before = await deadlocks();
    const results = await Promise.allSettled([
      ...ready.map((c, i) => complete(paidSession(c, `race${i}@example.com`))),
      ...carts.map(({ token, key }) => withOrg(orgId, () => startCheckout(w.db, w.checkout as Parameters<typeof startCheckout>[1], token, key))),
    ]);
    assert.deepEqual(results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason)), []);
    assert.equal(results.slice(0, 8).filter((r) => (r as PromiseFulfilledResult<{ created: boolean } | null>).value?.created).length, 8);
    const holds = await w.db.select({ status: inventoryReservations.status }).from(inventoryReservations)
      .where(and(eq(inventoryReservations.orgId, orgId), inArray(inventoryReservations.checkoutId, ready.map((c) => c.id))));
    assert.deepEqual([...new Set(holds.map((h) => h.status))], ["consumed"]);
    assert.equal(holds.length, 16);
    const a2 = await level(A.id), b2 = await level(B.id);
    // Each completion moves its hold (A 2, B 1) from reserved to committed; each start reserves another (A 2, B 1).
    assert.deepEqual([a2.committed - a.committed, a2.reserved - a.reserved, a2.onHand], [16, 0, a.onHand]);
    assert.deepEqual([b2.committed - b.committed, b2.reserved - b.reserved, b2.onHand], [8, 0, b.onHand]);
    assert.equal(await deadlocks(), before);
  });

  test("async settlement creating an order already owns the code a failure would release", async () => {
    const { orgId, A } = w.shop;
    const email = "async-first@example.com";
    const checkout = await open("US", [{ merchandiseId: A.gid, quantity: 1 }], ["SAVE10"], email);
    const session = paidSession(checkout, email, { payment_status: "unpaid" });
    const [save10] = await w.db.select({ id: discountCodes.id }).from(discountCodes).where(and(eq(discountCodes.orgId, orgId), eq(discountCodes.code, "SAVE10")));
    await withTx(w.db, async (tx) => {
      const made = await ensureOrder(tx, { orgId, eventId: "evt_async_first", now: new Date() }, session, { livemode: false, settledBy: true });
      assert.equal(made?.created, true);
      // Uncapped SAVE10 locks its checkout shard row (db/0878), leaving base.cm__discount_codes unlocked for concurrent checkouts.
      await assert.rejects(w.t.pool.query(
        "select 1 from base.cm__discount_code_use_shards where org_id = $1 and discount_id = $2 and shard = $3 for no key update nowait",
        [orgId, save10.id, discountUseShard(checkout.id)],
      ), { code: "55P03" });
      const { rows } = await w.t.pool.query(
        "select 1 from base.cm__discount_codes where org_id = $1 and code = 'SAVE10' for no key update nowait",
        [orgId],
      );
      assert.equal(rows.length, 1, "uncapped SAVE10 master row stays unlocked");
    }, { orgId });
  });

  test("write the parity snapshot (PARITY_WRITE=1 only)", () => {
    if (WRITE) writeFileSync(PARITY_FILE, JSON.stringify(snapshots, null, 1) + "\n");
  });
});
