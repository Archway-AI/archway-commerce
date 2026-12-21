// Money and stock under pressure. Each scenario builds a throwaway Postgres database, starts the real app (createApp) on a real
// HTTP port with an in-process fake Stripe, drives it the way shoppers and Stripe do (Storefront GraphQL, the checkout URL, signed
// webhooks), and returns what it checked. scripts/pressure.ts (`pnpm pressure`, which CI and every lane run) prints them and fails on any failed check.
// The invariants in scripts/check-invariants.sql run after every phase.
import { createHash } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { and, eq, sql } from "drizzle-orm";
import pg from "pg";
import { createApp } from "../server.ts";
import { API_VERSION } from "../http/api-version.ts";
import { checkouts, discountCodes, inventoryAdjustments, inventoryLevels, orders, paymentTransactions, providerEvents, shops } from "../db/schema.ts";
import { checkInvariants, formatViolations } from "./invariants.ts";
import { signPayload } from "./stripe.ts";
import type { StripeEvent } from "./stripe.ts";
import { FakeStripe, WEBHOOK_SECRET, chargeObject, fakeDeps, refundHistory, seedShop, sessionObject, stripeEvent, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";

export type Check = { name: string; ok: boolean; detail: string };
export type Report = { scenario: string; ms: number; checks: Check[]; facts: Record<string, string | number> };
export type Options = { port?: number };

// ---- recording ---------------------------------------------------------------------------------------------------------

class Recorder {
  checks: Check[] = [];
  facts: Record<string, string | number> = {};
  check(name: string, ok: boolean, detail = "") { this.checks.push({ name, ok, detail }); }
  /** Passes when `actual` equals `expected`; the detail always shows both. */
  eq(name: string, actual: unknown, expected: unknown) {
    const show = (value: unknown) => JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? `${v}n` : v));
    this.check(name, show(actual) === show(expected), `got ${show(actual)}, want ${show(expected)}`);
  }
  fact(name: string, value: string | number) { this.facts[name] = value; }
  async invariants(label: string, w: World) {
    const violations = await checkInvariants(w.pool);
    this.check(`invariants hold ${label}`, violations.length === 0, violations.length ? `\n${formatViolations(violations)}` : "no violations");
  }
  report(scenario: string, started: number): Report { return { scenario, ms: Math.round(performance.now() - started), checks: this.checks, facts: this.facts }; }
}

// ---- the world: database, app, server, fake Stripe ---------------------------------------------------------------------

const TOKEN = "pressure-storefront-token";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

export type World = Awaited<ReturnType<typeof openWorld>>;

async function openWorld(tag: string, opts: { stock: number; port?: number }) {
  const t = await testDatabase(tag);
  const shop = await seedShop(t.db, { stockA: opts.stock });
  await t.db.update(shops).set({ storefrontTokenSha256: sha256(TOKEN) }).where(eq(shops.orgId, shop.orgId));
  const stripe = new FakeStripe();
  const app = await createApp(t.db, fakeDeps(stripe));
  const server = serve({ fetch: app.fetch, port: opts.port ?? 0, hostname: "127.0.0.1" }) as Server;
  await new Promise<void>((done) => server.once("listening", () => done()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    ...t, shop, stripe, baseUrl,
    async close() {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
      // Dropping the database kills backends that pg has only just been told to close; the pool logs that as an idle-client error.
      await quiet(async () => { await t.drop(); await sleep(100); });
    },
  };
}

// ---- shoppers -----------------------------------------------------------------------------------------------------------

async function graphql<T>(w: World, query: string, variables: object): Promise<T> {
  const res = await fetch(`${w.baseUrl}/api/${API_VERSION}/graphql.json`, {
    method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": TOKEN }, body: JSON.stringify({ query, variables }),
  });
  const body = await res.json() as { data?: T; errors?: unknown };
  if (!body.data) throw new Error(`GraphQL failed: ${JSON.stringify(body.errors)}`);
  return body.data;
}

export type Visit = { status: number; body: string; cartId: string; sessionId: string | null };

/** A cart made over HTTP: create it, add one line, and give back the path of its checkout URL. */
async function makeCart(w: World, variantGid: string, quantity: number, codes: string[] = []) {
  const created = await graphql<{ cartCreate: { cart: { id: string; checkoutUrl: string } | null; userErrors: { message: string }[] } }>(w,
    "mutation($input: CartInput!) { cartCreate(input: $input) { cart { id checkoutUrl } userErrors { message } } }", { input: { discountCodes: codes } });
  const cart = created.cartCreate.cart;
  if (!cart) throw new Error(`cartCreate: ${JSON.stringify(created.cartCreate.userErrors)}`);
  const added = await graphql<{ cartLinesAdd: { userErrors: { message: string }[] } }>(w,
    "mutation($cartId: ID!, $lines: [CartLineInput!]!) { cartLinesAdd(cartId: $cartId, lines: $lines) { userErrors { message } } }",
    { cartId: cart.id, lines: [{ merchandiseId: variantGid, quantity }] });
  if (added.cartLinesAdd.userErrors.length) throw new Error(`cartLinesAdd: ${JSON.stringify(added.cartLinesAdd.userErrors)}`);
  const url = new URL(cart.checkoutUrl);
  return { cartId: cart.id, path: `${url.pathname}${url.search}` };
}

/** Status recorded for a visit that opened a checkout, whichever checkout UI answered. */
const OPENED = 303;

async function startCheckout(w: World, cart: { cartId: string; path: string }): Promise<Visit> {
  const res = await fetch(`${w.baseUrl}${cart.path}`, { redirect: "manual" });
  const body = await res.text();
  // An opened checkout is either the Archway checkout page (200, ui_mode elements: the session id is the client secret's
  // prefix) or, with CHECKOUT_UI=hosted, a 303 to Stripe's hosted page.
  const location = res.headers.get("location");
  const hosted = res.status === 303 && location?.startsWith("https://checkout.stripe.test/") ? location.split("/").at(-1)! : null;
  const page = res.status === 200 ? /(cs_[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*?)_secret_/.exec(body)?.[1] ?? null : null;
  const sessionId = hosted ?? page;
  return { status: sessionId ? OPENED : res.status, body, cartId: cart.cartId, sessionId };
}

/** One shopper: create a cart, add `quantity` of a variant, open the checkout URL. */
const shopper = async (w: World, variantGid: string, quantity = 1, codes: string[] = []) => startCheckout(w, await makeCart(w, variantGid, quantity, codes));

// ---- Stripe's side: signed events over HTTP ---------------------------------------------------------------------------

type Open = { checkoutId: string; sessionId: string; total: bigint; intent: string; email: string };
type Delivery = { status: number; receipt?: string };

async function openCheckouts(w: World): Promise<Open[]> {
  const rows = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.status, "open")));
  return rows.sort((a, b) => a.id.localeCompare(b.id)).map((c, i) => ({
    checkoutId: c.id, sessionId: c.stripeSessionId!, total: c.totalMinor!, intent: `pi_${c.id.slice(-12)}`, email: `Shopper${i % 5}@Example.com`,
  }));
}

const sessionEvent = (w: World, type: string, o: Open, extra: { paymentStatus?: "paid" | "unpaid"; id?: string } = {}) =>
  stripeEvent(type, sessionObject({
    checkoutId: o.checkoutId, orgId: w.shop.orgId, sessionId: o.sessionId, amountTotal: Number(o.total), paymentIntent: o.intent, email: o.email,
    paymentStatus: extra.paymentStatus ?? (type === "checkout.session.expired" ? "unpaid" : "paid"),
  }), extra.id);

/** `cumulative` is the charge's running refunded total; the refund list that goes with it is built from the totals this charge has had so far. */
const listFor = refundHistory();
const refundEvent = (w: World, o: Open, cumulative: number, id?: string) =>
  stripeEvent("charge.refunded", chargeObject({ id: `ch_${o.checkoutId.slice(-12)}`, paymentIntent: o.intent, amountRefunded: cumulative, orgId: w.shop.orgId, refunds: listFor(o.checkoutId, cumulative) }), id);

async function deliver(w: World, event: StripeEvent): Promise<Delivery> {
  const body = JSON.stringify(event);
  const res = await fetch(`${w.baseUrl}/webhooks/stripe/${w.shop.orgId}`, {
    method: "POST", body, headers: { "stripe-signature": signPayload(body, WEBHOOK_SECRET), "content-type": "application/json" },
  });
  const json = await res.json().catch(() => ({})) as { receipt?: string };
  return { status: res.status, receipt: json.receipt };
}

/** Stripe marks the session complete when it sends `completed`, which the fake's retrieve and expire calls see. */
const markPaid = (w: World, o: Open) => { w.stripe.sessions.get(o.sessionId)!.status = "complete"; };

// ---- database readers --------------------------------------------------------------------------------------------------

const ordersOf = (w: World) => w.db.select().from(orders).where(eq(orders.orgId, w.shop.orgId)).orderBy(orders.number);
const levelA = async (w: World) => (await w.db.select().from(inventoryLevels).where(and(eq(inventoryLevels.orgId, w.shop.orgId), eq(inventoryLevels.variantId, w.shop.A.id))))[0];
const orderOf = async (w: World, sessionId: string) => (await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, sessionId))));
const salesOf = (w: World, orderId: string) => w.db.select().from(paymentTransactions)
  .where(and(eq(paymentTransactions.orgId, w.shop.orgId), eq(paymentTransactions.orderId, orderId)));
const codeUses = async (w: World, code: string) => (await w.db.select().from(discountCodes).where(and(eq(discountCodes.orgId, w.shop.orgId), eq(discountCodes.code, code))))[0].usedCount;

/** Polls the stock levels while a scenario runs, on a connection of its own. Reports the worst values it ever saw. */
function watchStock(w: World) {
  const seen = { samples: 0, maxHeld: 0, minFree: Number.POSITIVE_INFINITY, maxOnHandShortfall: 0 };
  let stop = false;
  const done = (async () => {
    const client = new pg.Client({ connectionString: w.url });
    await client.connect();
    try {
      while (!stop) {
        const { rows: [r] } = await client.query(
          "select max(reserved) as held, min(on_hand - committed - reserved) as free, max(reserved + committed - on_hand) as over from base.cm__inventory_levels");
        seen.samples++;
        seen.maxHeld = Math.max(seen.maxHeld, r.held);
        seen.minFree = Math.min(seen.minFree, r.free);
        seen.maxOnHandShortfall = Math.max(seen.maxOnHandShortfall, r.over);
        await sleep(2);
      }
    } finally { await client.end(); }
  })();
  return { seen, async stop() { stop = true; await done; return seen; } };
}

/** Runs `run` with console.error silenced: the app logs a failed webhook, which is the point of some steps. */
async function quiet<T>(run: () => Promise<T>): Promise<T> {
  const original = console.error;
  console.error = () => {};
  try { return await run(); } finally { console.error = original; }
}

const count = <T>(items: T[], test: (item: T) => boolean) => items.filter(test).length;

// ---- scenario 1: the race -----------------------------------------------------------------------------------------------

/**
 * 100 shoppers, 10 units, all starting checkout at once; then all 10 winners pay at once.
 * `staged`: every cart is filled before any checkout starts, so all 100 reach the checkout with stock showing and the database
 * decides (90 refusals are all the checkout's own out-of-stock). Not staged: each shopper runs the whole journey at once, so a
 * late cart can also be refused when the line is added (stock already held), which leaves the cart empty.
 */
export async function raceScenario({ port, shoppers = 100, units = 10, staged = true }: Options & { shoppers?: number; units?: number; staged?: boolean } = {}): Promise<Report> {
  const started = performance.now();
  const w = await openWorld(staged ? "race" : "jrny", { stock: units, port });
  const r = new Recorder();
  try {
    const watcher = watchStock(w);
    const carts = staged ? await Promise.all(Array.from({ length: shoppers }, () => makeCart(w, w.shop.A.gid, 1))) : [];
    const raceStarted = performance.now();
    const visits = staged
      ? await Promise.all(carts.map((cart) => startCheckout(w, cart)))
      : await Promise.all(Array.from({ length: shoppers }, () => shopper(w, w.shop.A.gid)));
    r.fact(`${staged ? "race" : "journey race"}: ${shoppers} shoppers finished in ms`, Math.round(performance.now() - raceStarted));
    const seen = await watcher.stop();
    const won = visits.filter((v) => v.status === 303);
    const refused = visits.filter((v) => v.status === 409);
    const emptied = visits.filter((v) => v.status === 400 && /empty/i.test(v.body));
    r.eq(`${units} checkouts open and redirect to Stripe`, won.length, units);
    if (staged) {
      r.eq(`${shoppers - units} shoppers are refused (409)`, refused.length, shoppers - units);
      r.check("every refusal is the out-of-stock page", refused.every((v) => /out of stock/i.test(v.body)), `${count(refused, (v) => !/out of stock/i.test(v.body))} refusals said something else`);
    } else {
      r.eq(`${shoppers - units} shoppers are refused, at checkout (409 out of stock) or at the cart (empty)`, refused.length + emptied.length, shoppers - units);
      r.check("every 409 is the out-of-stock page", refused.every((v) => /out of stock/i.test(v.body)), `${refused.length} checkout refusals, ${emptied.length} empty carts`);
      r.fact("journey race: refused at checkout / at the cart", `${refused.length} / ${emptied.length}`);
    }
    r.eq("no other status (no 5xx, no 404)", visits.filter((v) => ![303, 409, 400].includes(v.status) || (v.status === 400 && !emptied.includes(v))).map((v) => v.status), []);
    r.check("held never exceeded on_hand while the race ran", seen.maxHeld <= units && seen.minFree >= 0 && seen.maxOnHandShortfall <= 0,
      `${seen.samples} samples: most held ${seen.maxHeld} of ${units}, least free ${seen.minFree}`);
    const level = await levelA(w);
    r.eq("level after the race: on_hand, reserved, committed", [level.onHand, level.reserved, level.committed], [units, units, 0]);
    r.eq("one Stripe session per winner, none for a loser", w.stripe.sessions.size, units);
    r.eq("each winner has its own session", new Set(won.map((v) => v.sessionId)).size, units);
    await r.invariants("after the race", w);

    const opens = await openCheckouts(w);
    const completions = await Promise.all(opens.map((o) => { markPaid(w, o); return deliver(w, sessionEvent(w, "checkout.session.completed", o)); }));
    r.eq("every completion is accepted and processed", completions.map((d) => `${d.status} ${d.receipt}`).filter((s) => s !== "200 processed"), []);
    const placed = await ordersOf(w);
    r.eq("exactly one order per winner", placed.length, units);
    r.eq("order numbers are 1001.. with no repeat or gap", placed.map((o) => o.number), Array.from({ length: units }, (_, i) => 1001 + i));
    r.eq("order legacy ids are distinct", new Set(placed.map((o) => o.legacyId)).size, units);
    r.check("each order captured exactly its total, and Stripe's amount matches", placed.every((o) => o.capturedMinor === o.totalMinor && o.stripeAmountTotalMinor === o.totalMinor && o.financialStatus === "paid" && !o.attentionReason),
      placed.filter((o) => o.capturedMinor !== o.totalMinor || o.attentionReason).map((o) => `#${o.number}: captured ${o.capturedMinor} total ${o.totalMinor} ${o.attentionReason ?? ""}`).join("; ") || "all paid in full");
    const sales = (await Promise.all(placed.map((o) => salesOf(w, o.id)))).flat();
    r.eq("one successful sale per order, so no second charge", count(sales, (s) => s.kind === "sale" && s.status === "succeeded"), units);
    const after = await levelA(w);
    r.eq("level after payment: on_hand, committed, reserved", [after.onHand, after.committed, after.reserved], [units, units, 0]);
    await r.invariants("after payment", w);

    const lateCart = await makeCart(w, w.shop.A.gid, 1).catch(() => null);
    const late = lateCart ? await startCheckout(w, lateCart) : null;
    r.check("a shopper arriving after the stock is sold gets nothing: no checkout opens", !late || late.status !== 303, `status ${late?.status}`);
    await r.invariants("after the late shopper", w);
    return r.report(staged ? "race: 100 carts filled, 100 checkouts at once, 10 units" : "journey race: 100 whole journeys at once, 10 units", started);
  } finally { await w.close(); }
}

// ---- scenario 1b: the double click --------------------------------------------------------------------------------------

/** Each shopper opens the same checkout URL twice at the same moment. Nothing may be held twice or left payable without a hold. */
export async function doubleClickScenario({ port, shoppers = 30 }: Options & { shoppers?: number } = {}): Promise<Report> {
  const started = performance.now();
  const w = await openWorld("dbl", { stock: shoppers * 2, port });
  const r = new Recorder();
  try {
    const carts = await Promise.all(Array.from({ length: shoppers }, () => makeCart(w, w.shop.A.gid, 1)));
    const pairs = await Promise.all(carts.flatMap((cart) => [startCheckout(w, cart), startCheckout(w, cart)]));
    r.eq("every request ends in a redirect or a clean refusal", pairs.filter((v) => v.status !== 303 && v.status !== 409).map((v) => v.status), []);
    const open = await openCheckouts(w);
    const perCart = new Map<string, number>();
    for (const row of await w.db.select().from(checkouts).where(eq(checkouts.status, "open"))) perCart.set(row.cartId, (perCart.get(row.cartId) ?? 0) + 1);
    r.check("at most one open checkout per cart", [...perCart.values()].every((n) => n === 1), `${perCart.size} carts with an open checkout`);
    r.eq("every cart ended with one open checkout or none, never a hold without one", (await levelA(w)).reserved, open.length);
    const liveSessions = count([...w.stripe.sessions.values()], (s) => s.status === "open");
    r.eq("Stripe has no payable session without a hold", liveSessions, open.length);
    r.fact("double click: carts that kept a checkout", `${open.length} of ${shoppers}`);
    await r.invariants("after the double clicks", w);
    return r.report("double click: 30 shoppers open their checkout twice at once", started);
  } finally { await w.close(); }
}

// ---- scenario 2: replay, reorder, late and conflicting events -------------------------------------------------------------

/** Webhooks delivered twice, together, out of order, after the fact and before the order: still one order per session, right money. */
export async function replayScenario({ port }: Options = {}): Promise<Report> {
  const started = performance.now();
  const w = await openWorld("replay", { stock: 40, port });
  const r = new Recorder();
  const expected = new Map<string, { label: string; captured: bigint; refunded: bigint; financial: string }>();
  try {
    // 18 carts, 3 of them with a discount code, all through HTTP. SAVE10 has no limit.
    const sessions = 18;
    const visits = [];
    for (let i = 0; i < sessions; i++) visits.push(await shopper(w, w.shop.A.gid, 1, i < 3 ? ["SAVE10"] : []));
    r.eq(`${sessions} checkouts started`, visits.filter((v) => v.status === 303).length, sessions);
    const opens = await openCheckouts(w);
    const take = (n: number) => opens.splice(0, n);
    const paid = (label: string, o: Open, extra: { refunded?: bigint; financial?: string; captured?: bigint } = {}) =>
      expected.set(o.sessionId, { label, captured: extra.captured ?? o.total, refunded: extra.refunded ?? 0n, financial: extra.financial ?? "paid" });
    const twice = (event: StripeEvent) => Promise.all([deliver(w, event), deliver(w, event)]);

    // A. `completed` delivered twice, together, with the same event id: one processes, one is a duplicate.
    const groupA = take(4);
    const receiptsA = await Promise.all(groupA.map((o) => { markPaid(w, o); return twice(sessionEvent(w, "checkout.session.completed", o)); }));
    r.check("A: a doubled delivery is processed once and answered twice with 200",
      receiptsA.every((pair) => pair.every((d) => d.status === 200) && pair.filter((d) => d.receipt === "processed").length === 1 && pair.filter((d) => d.receipt === "duplicate").length === 1),
      JSON.stringify(receiptsA.map((pair) => pair.map((d) => `${d.status}/${d.receipt}`))));
    groupA.forEach((o, i) => paid(`A${i}`, o));

    // B. The same session completed by two different event ids, together.
    const groupB = take(2);
    const receiptsB = await Promise.all(groupB.map((o) => { markPaid(w, o); return Promise.all([deliver(w, sessionEvent(w, "checkout.session.completed", o)), deliver(w, sessionEvent(w, "checkout.session.completed", o))]); }));
    r.eq("B: two different events for one session both succeed", receiptsB.flat().map((d) => d.status), [200, 200, 200, 200]);
    groupB.forEach((o, i) => paid(`B${i}`, o));

    // C. Async payment. Completed-unpaid then succeeded; succeeded then completed (stale, unpaid); both at once, each doubled.
    const [c1, c2, c3, c4] = take(4);
    for (const o of [c1, c2, c3, c4]) markPaid(w, o);
    await deliver(w, sessionEvent(w, "checkout.session.completed", c1, { paymentStatus: "unpaid" }));
    await deliver(w, sessionEvent(w, "checkout.session.async_payment_succeeded", c1));
    await deliver(w, sessionEvent(w, "checkout.session.async_payment_succeeded", c2));
    await deliver(w, sessionEvent(w, "checkout.session.completed", c2, { paymentStatus: "unpaid" }));
    const doubled = await Promise.all([c3, c4].map((o) => Promise.all([
      deliver(w, sessionEvent(w, "checkout.session.completed", o, { paymentStatus: "unpaid" })),
      deliver(w, sessionEvent(w, "checkout.session.async_payment_succeeded", o)),
      deliver(w, sessionEvent(w, "checkout.session.async_payment_succeeded", o)),
    ])));
    r.eq("C: every async delivery is accepted", doubled.flat().map((d) => d.status), [200, 200, 200, 200, 200, 200]);
    [c1, c2, c3, c4].forEach((o, i) => paid(`C${i + 1}`, o));

    // D. `expired` after `completed` must not release a consumed hold or reopen the cart; and `expired` racing `completed`.
    const [d1, d2, d3, d4] = take(4);
    const beforeD = await levelA(w);
    for (const o of [d1, d2]) { markPaid(w, o); await deliver(w, sessionEvent(w, "checkout.session.completed", o)); }
    const afterCompleted = await levelA(w);
    for (const o of [d1, d2]) await deliver(w, sessionEvent(w, "checkout.session.expired", o));
    const afterExpired = await levelA(w);
    r.eq("D: a late `expired` changes neither reserved nor committed", [afterExpired.reserved, afterExpired.committed], [afterCompleted.reserved, afterCompleted.committed]);
    r.eq("D: the two orders committed two units out of the holds", afterCompleted.committed - beforeD.committed, 2);
    const cartRows = await w.db.execute<{ status: string }>(sql`select ca.status from base.cm__carts ca join base.cm__checkouts c on c.cart_id = ca.id and c.org_id = ca.org_id where c.id in (${d1.checkoutId}, ${d2.checkoutId})`);
    r.eq("D: carts stay completed after a late `expired`", cartRows.rows.map((c) => c.status), ["completed", "completed"]);
    [d1, d2].forEach((o, i) => paid(`D${i + 1}`, o));
    for (const o of [d3, d4]) markPaid(w, o);
    const raced = await Promise.all([d3, d4].flatMap((o) => [deliver(w, sessionEvent(w, "checkout.session.completed", o)), deliver(w, sessionEvent(w, "checkout.session.expired", o))]));
    r.eq("D: `completed` racing `expired` never errors", raced.map((d) => d.status), [200, 200, 200, 200]);
    [d3, d4].forEach((o, i) => paid(`D${i + 3}`, o));

    // E. A refund before its order. The first delivery cannot be applied (no order yet), and Stripe will not necessarily try again.
    const [e1, e2] = take(2);
    for (const o of [e1, e2]) markPaid(w, o);
    const early = await quiet(() => Promise.all([e1, e2].map((o, i) => deliver(w, refundEvent(w, o, i === 0 ? 500 : Number(o.total), `evt_refund_early_${i}`)))));
    r.check("E: a refund that arrives before its order is refused so Stripe retries it, and the event is stored", early.every((d) => d.status === 500),
      early.map((d) => d.status).join(","));
    const stored = await w.db.select().from(providerEvents).where(and(eq(providerEvents.orgId, w.shop.orgId), eq(providerEvents.type, "charge.refunded")));
    r.check("E: the early refunds are stored, unprocessed, with their error", stored.length === 2 && stored.every((e) => e.processedAt === null && /no order/.test(e.lastError ?? "")),
      stored.map((e) => `${e.eventId}: processed=${e.processedAt !== null} error=${e.lastError}`).join("; "));
    for (const o of [e1, e2]) await deliver(w, sessionEvent(w, "checkout.session.completed", o));
    const applied = await Promise.all([e1, e2].map((o) => orderOf(w, o.sessionId)));
    r.eq("E: once the order exists the stored refunds are applied (partial, full)", applied.map(([o]) => [o?.refundedMinor, o?.financialStatus]),
      [[500n, "partially_refunded"], [e2.total, "refunded"]]);
    const dupes = await Promise.all([twice(refundEvent(w, e1, 500, "evt_refund_early_0")), twice(refundEvent(w, e2, Number(e2.total), "evt_refund_early_1"))]);
    r.eq("E: Stripe's retry of those refunds is a duplicate, applied once", dupes.flat(2).map((d) => `${d.status}/${d.receipt}`), Array(4).fill("200/duplicate"));
    const stale = await deliver(w, refundEvent(w, e1, 200));
    r.eq("E: an older, lower cumulative refund changes nothing", stale.status, 200);
    paid("E1", e1, { refunded: 500n, financial: "partially_refunded" });
    paid("E2", e2, { refunded: e2.total, financial: "refunded" });
    // A second partial refund, delivered twice together, adds only the difference.
    const [f1] = take(1);
    markPaid(w, f1);
    await deliver(w, sessionEvent(w, "checkout.session.completed", f1));
    await deliver(w, refundEvent(w, f1, 300));
    await Promise.all([deliver(w, refundEvent(w, f1, 700)), deliver(w, refundEvent(w, f1, 700))]);
    paid("F1", f1, { refunded: 700n, financial: "partially_refunded" });

    // G. A refund before an order that is still unpaid (async payment): it must wait for the capture, not be refused as "nothing captured".
    const [g1] = take(1);
    markPaid(w, g1);
    await quiet(() => deliver(w, refundEvent(w, g1, 500, "evt_refund_early_g")));
    await deliver(w, sessionEvent(w, "checkout.session.completed", g1, { paymentStatus: "unpaid" }));
    const [unpaid] = await orderOf(w, g1.sessionId);
    const [waiting] = await w.db.select().from(providerEvents).where(and(eq(providerEvents.orgId, w.shop.orgId), eq(providerEvents.eventId, "evt_refund_early_g")));
    r.eq("G: an unpaid order does not take the early refund yet (nothing captured, no flag)", [unpaid.capturedMinor, unpaid.refundedMinor, unpaid.attentionReason, waiting.processedAt === null], [0n, 0n, null, true]);
    await deliver(w, sessionEvent(w, "checkout.session.async_payment_succeeded", g1));
    paid("G1", g1, { refunded: 500n, financial: "partially_refunded" });
    const retriedG = await deliver(w, refundEvent(w, g1, 500, "evt_refund_early_g"));
    r.eq("G: when the payment succeeds the waiting refund is applied, and Stripe's retry is a duplicate", retriedG.receipt, "duplicate");

    // Everything above, from the database's side.
    const all = await ordersOf(w);
    r.eq(`one order per session: ${sessions} sessions started, ${sessions} orders, none twice`, [expected.size, all.length, new Set(all.map((o) => o.stripeCheckoutSessionId)).size], [sessions, sessions, sessions]);
    r.check("every order has the right captured and refunded money, status, and no flag", all.every((o) => {
      const e = o.stripeCheckoutSessionId && expected.get(o.stripeCheckoutSessionId);
      return e && o.capturedMinor === e.captured && o.refundedMinor === e.refunded && o.financialStatus === e.financial && !o.attentionReason;
    }), all.flatMap((o) => { const e = o.stripeCheckoutSessionId && expected.get(o.stripeCheckoutSessionId); return e && (o.capturedMinor !== e.captured || o.refundedMinor !== e.refunded || o.financialStatus !== e.financial || o.attentionReason)
      ? [`${e.label} #${o.number}: captured ${o.capturedMinor}/${e.captured} refunded ${o.refundedMinor}/${e.refunded} ${o.financialStatus}/${e.financial} ${o.attentionReason ?? ""}`] : []; }).join("; ") || `all ${sessions} match`);
    const txs = (await Promise.all(all.map((o) => salesOf(w, o.id)))).flat();
    r.check("no order has more than one successful sale", all.every((o) => count(txs.filter((t) => t.orderId === o.id), (t) => t.kind === "sale" && t.status === "succeeded") <= 1),
      `${count(txs, (t) => t.kind === "sale" && t.status === "succeeded")} succeeded sales for ${all.length} orders`);
    const level = await levelA(w);
    r.eq(`stock: ${sessions} committed, none held, all 40 on hand`, [level.committed, level.reserved, level.onHand], [sessions, 0, 40]);
    r.eq("SAVE10: the three discounted carts count three uses", await codeUses(w, "SAVE10"), 3);
    const allCheckouts = await w.db.select().from(checkouts).where(eq(checkouts.orgId, w.shop.orgId));
    r.eq("every checkout is completed", count(allCheckouts, (c) => c.status === "completed"), sessions);
    await r.invariants("after the replay storm", w);
    return r.report("replay: doubled, reordered, late and early events", started);
  } finally { await w.close(); }
}

// ---- scenario 3: the discount limit ---------------------------------------------------------------------------------------

/** A code with a limit of 3 and 20 shoppers who all carry it into checkout together. */
export async function discountScenario({ port, shoppers = 20, limit = 3 }: Options & { shoppers?: number; limit?: number } = {}): Promise<Report> {
  const started = performance.now();
  const w = await openWorld("disc", { stock: 100, port });
  const r = new Recorder();
  try {
    await w.db.insert(discountCodes).values({ orgId: w.shop.orgId, id: crypto.randomUUID(), code: "LIMITED", kind: "percentage", percentOff: "10.00", usageLimit: limit });
    // Carts are made first, one at a time, so each prices the code as available; the race is in checkout.
    const carts = [];
    for (let i = 0; i < shoppers; i++) carts.push(await makeCart(w, w.shop.A.gid, 1, ["LIMITED"]));
    const visits = await Promise.all(carts.map((c) => startCheckout(w, c)));
    r.eq("no status other than redirect and refusal", visits.filter((v) => v.status !== 303 && v.status !== 409).map((v) => v.status), []);
    const rows = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.status, "open")));
    const discounted = rows.filter((c) => c.discountCodes.includes("LIMITED"));
    r.check(`at most ${limit} checkouts carry the code`, discounted.length <= limit, `${discounted.length} carry it`);
    r.eq(`the limit is used up, not undershot`, discounted.length, limit);
    r.eq("used_count equals the checkouts that carry the code", await codeUses(w, "LIMITED"), discounted.length);
    r.check("every discounted checkout got 10% off, every other paid full price", rows.every((c) => c.discountMinor === (c.discountCodes.length ? c.subtotalMinor / 10n : 0n)),
      `${discounted.length} discounted, ${rows.length - discounted.length} full price`);
    const refusedForCode = visits.filter((v) => v.status === 409);
    r.check("every refusal names the discount", refusedForCode.every((v) => /discount/i.test(v.body)), `${refusedForCode.length} refused`);
    r.fact("discount race: discounted / full price / refused", `${discounted.length} / ${rows.length - discounted.length} / ${refusedForCode.length}`);
    r.eq("stock held equals checkouts open", (await levelA(w)).reserved, rows.length);
    await r.invariants("after the discount race", w);

    const opens = await openCheckouts(w);
    await Promise.all(opens.map((o) => { markPaid(w, o); return deliver(w, sessionEvent(w, "checkout.session.completed", o)); }));
    r.eq("after payment the code still has its uses", await codeUses(w, "LIMITED"), discounted.length);
    const placed = await ordersOf(w);
    r.eq("orders carry the discount only where the checkout did", placed.filter((o) => o.discountMinor > 0n).length, discounted.length);
    await r.invariants("after the discounted orders", w);
    return r.report("discount limit: 20 checkouts, limit 3", started);
  } finally { await w.close(); }
}

// ---- the invariant checker must not be vacuous ---------------------------------------------------------------------------

/** One refund row with one refund line on the first order's first line: `amount` and `units` are SQL over that line (ol). */
const lineRefund = (amount: string, units: string) => `with r as (insert into base.cm__refunds (org_id, id, order_id, amount_minor, status) select org_id, gen_random_uuid(), id, 1, 'succeeded' from base.cm__orders limit 1 returning org_id, id, order_id)
  insert into base.cm__refund_lines (org_id, refund_id, order_id, order_line_id, quantity, amount_minor)
  select r.org_id, r.id, r.order_id, ol.id, ${units}, ${amount} from r join base.cm__order_lines ol on ol.org_id = r.org_id and ol.order_id = r.order_id limit 1`;

/** Breaks a healthy database in several ways, one at a time, and requires the checker to name each. */
export async function checkerScenario(): Promise<Report> {
  const started = performance.now();
  const w = await openWorld("chk", { stock: 5 });
  const r = new Recorder();
  try {
    const v = await shopper(w, w.shop.A.gid);
    const [o] = await openCheckouts(w);
    markPaid(w, o);
    await deliver(w, sessionEvent(w, "checkout.session.completed", o));
    const second = await shopper(w, w.shop.A.gid);
    r.check("a healthy database has no violations", (await checkInvariants(w.pool)).length === 0, `statuses ${v.status}/${second.status}`);
    const breaks: [string, string][] = [
      ["on_hand_equals_ledger", "update base.cm__inventory_levels set on_hand = on_hand + 1"],
      ["bucket_equals_ledger", "update base.cm__inventory_levels set damaged = damaged + 1"],
      ["committed_equals_ledger", "update base.cm__inventory_levels set committed = committed + 1"],
      ["reserved_equals_active_reservations", "update base.cm__inventory_levels set reserved = reserved + 1"],
      ["order_lines_add_up", "update base.cm__orders set subtotal_minor = subtotal_minor + 1, total_minor = total_minor + 1, stripe_amount_total_minor = stripe_amount_total_minor + 1"],
      ["captured_equals_succeeded_sales", "update base.cm__orders set captured_minor = captured_minor + 1"],
      ["refunded_equals_succeeded_refunds", "update base.cm__orders set refunded_minor = 1"],
      ["refund_rows_equal_refunded", "insert into base.cm__refunds (org_id, id, order_id, amount_minor, status) select org_id, gen_random_uuid(), id, 1, 'succeeded' from base.cm__orders limit 1"],
      ["refund_row_has_its_transaction", "insert into base.cm__refunds (org_id, id, order_id, amount_minor, stripe_refund_id, status) select org_id, gen_random_uuid(), id, 1, 're_nothing', 'succeeded' from base.cm__orders limit 1"],
      ["order_matches_stripe_or_is_flagged", "update base.cm__orders set stripe_amount_total_minor = stripe_amount_total_minor + 1"],
      ["completed_cart_has_no_open_checkout", "update base.cm__carts set status = 'completed' where id = (select cart_id from base.cm__checkouts where status = 'open')"],
      ["discount_uses_equal_live_checkouts", "update base.cm__discount_codes set used_count = 1 where code = 'SAVE10'"],
      ["active_hold_belongs_to_open_checkout", "update base.cm__checkouts set status = 'expired' where status = 'open'"],
      ["fulfilled_line_has_stock_movement", "with f as (insert into base.cm__fulfillments (org_id, id, order_id, location_id, status) select o.org_id, gen_random_uuid(), o.id, (select id from base.cm__locations limit 1), 'success' from base.cm__orders o limit 1 returning org_id, id, order_id) insert into base.cm__fulfillment_lines (org_id, fulfillment_id, order_id, order_line_id, quantity) select f.org_id, f.id, f.order_id, ol.id, 1 from f join base.cm__order_lines ol on ol.org_id = f.org_id and ol.order_id = f.order_id limit 1"],
      // A refund line over the line's value net of its discount, tax reversed above the order's, and a unit refunded more times than it was sold.
      ["refund_line_within_line_value", lineRefund("ol.unit_price_minor * ol.quantity - ol.discount_minor + 1", "1")],
      ["tax_reversed_within_tax_collected", "insert into base.cm__refunds (org_id, id, order_id, amount_minor, tax_minor, status) select org_id, gen_random_uuid(), id, tax_minor + 1, tax_minor + 1, 'succeeded' from base.cm__orders limit 1"],
      ["unit_refunded_or_returned_once", lineRefund("1", "ol.quantity + 1")],
    ];
    for (const [invariant, statement] of breaks) {
      const client = new pg.Client({ connectionString: w.url });
      await client.connect();
      try {
        await client.query("begin");
        await client.query(statement);
        const found = (await checkInvariants(client)).map((x) => x.invariant);
        r.check(`the checker names ${invariant} when it is broken`, found.includes(invariant), `found ${found.join(", ") || "nothing"}`);
        await client.query("rollback");
      } catch (error) {
        await client.query("rollback").catch(() => {});
        r.check(`the checker names ${invariant} when it is broken`, false, `the break itself failed: ${(error as Error).message}`);
      } finally { await client.end(); }
    }
    r.check("the database is healthy again after the rolled-back breaks", (await checkInvariants(w.pool)).length === 0);
    return r.report("invariant checker catches planted faults", started);
  } finally { await w.close(); }
}
