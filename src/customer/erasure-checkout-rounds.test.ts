// An erasure that runs while the same shopper checks out never deadlocks either side, and every lock failure on these paths answers a retryable 409, never 500.
//
// The cycle: the erasure holds the customer's row (FOR UPDATE) and then wants the person's carts; the paid-checkout webhook held the cart and then, at the order insert, wanted the
// same customer row (the foreign key takes KEY SHARE). Each waited for the other and Postgres killed one. The fix is ONE lock order, customer rows before carts, written beside src/customer/holders.ts: every
// path that makes an order takes the customers it names first.
//
// Part 1 parks the cycle deterministically: the test's own session does what the erasure does first (holds the customer FOR UPDATE, then asks for the cart), and a paid webhook for that buyer runs.
// Part 2 is the lesson-39 rounds on an idle machine: the real routes (admin API, the storefront GraphQL, Stripe's webhook), the erasure and every writer of the same person at the same moment, round after round.
// Part 3 is the answers: a lock that cannot be had is a 409 the caller sends again.
//
// The three parts are split across erasure-checkout.test.ts (part 1), erasure-checkout-rounds.test.ts (part 2) and erasure-checkout-answers.test.ts (part 3).
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { beginCheckout, deliver, newCart, testDatabase } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { checkouts } from "../db/schema.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { storefront, custId, deadlocks, deadlocksNow, timed, paidEvent, line, ordersOfSession, rounds, TOKEN } from "./erasure-checkout-test-support.ts";

let sharedDbPromise: Promise<Awaited<ReturnType<typeof testDatabase>>> | undefined;
const getSharedDb = () => (sharedDbPromise ??= testDatabase("b15rounds"));
after(async () => {
  if (sharedDbPromise) {
    const db = await sharedDbPromise.catch(() => undefined);
    await db?.drop();
  }
});

async function makeWorkers(tag: string, count: number) {
  const shared = await getSharedDb();
  const worlds = await Promise.all(Array.from({ length: count }, (_, i) => orderWorld(`${tag}_${i}`, { shared })));
  const sfs = await Promise.all(worlds.map((w) => storefront(w, `${TOKEN}-${w.shop.orgId}`)));
  return {
    workers: worlds.map((w, i) => ({ w, sf: sfs[i]! })),
    done: () => Promise.all(worlds.map((w) => w.done())),
  };
}

// ---- Part 2: rounds on an idle machine ------------------------------------------------------------------------------------------------------------------------------------------------------------------

// Unlike w.place, a racing checkout can legitimately ask for a retry at either route.
async function placeDuringRace(w: OrderWorld, email: string) {
  const { shop, app, stripe } = w;
  const cart = await newCart(shop, line(w), [], email);
  const start = await withOrg(shop.orgId, () => app.request(`/checkout/${cart.token}?key=${cart.key}`));
  if (start.status === 409 || start.status >= 500) return { status: start.status };
  assert.ok(start.status === 200 || start.status === 303, `checkout did not start: ${start.status}`);
  const [checkout] = await shop.ctx.db.select().from(checkouts).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.cartId, cart.id), eq(checkouts.status, "open")));
  const sessionId = checkout.stripeSessionId!;
  const started = { cart, checkout, sessionId, session: stripe.sessions.get(sessionId)! };
  const res = await deliver(app, shop.orgId, paidEvent(w, started, email, `pi_b15_${sessionId}`));
  assert.ok(res.status === 200 || res.status === 409 || res.status >= 500, `unexpected webhook status: ${res.status}`);
  return { status: res.status, json: await res.json() };
}

test("the erasure of A against A's checkout, cart, customer write, draft and order-note writers, and a bystander's checkout, round after round", { timeout: 600_000 }, async () => {
  const { workers, done } = await makeWorkers("b15t4", 3);
  try {
    const primary = workers[0]!.w;
    const before = await deadlocksNow(primary);
    const outcomes: Record<string, number> = {};
    const bad: string[] = [];
    await Promise.all(workers.map(async ({ w, sf }, workerIdx) => {
      for (let i = workerIdx; i < rounds; i += workers.length) {
        const A = `t4-a${i}@zqr-b15.test`, L = `t4-l${i}@yqr-b15.test`;
        const [ord, , dRes] = await Promise.all([
          w.place(line(w), { email: A }),
          w.place(line(w), { email: L }),
          w.ok("POST", "/draft-orders", { note: "d", lines: [{ title: "l", quantity: 1, priceMinor: 500 }] }, 201),
        ]);
        const d = dRes.draftOrder;
        const [a, l] = await Promise.all([custId(w, A), custId(w, L)]);
        const [dlRes, cvRes] = await Promise.all([
          w.ok("POST", "/draft-orders", { customerId: l, note: "dl", lines: [{ title: "l", quantity: 1, priceMinor: 500 }] }, 201),
          w.admin("GET", `/customers/${a}`),
        ]);
        const dl = dlRes.draftOrder;
        const cv = cvRes.json as any;
        const res = await Promise.all([
          timed(() => w.admin("POST", `/customers/${a}/privacy/redact`, { force: true, by: "mike", reason: "t4" })),
          timed(() => placeDuringRace(w, A)),
          timed(() => placeDuringRace(w, L)),
          timed(() => sf.cartCreate(A)),
          timed(() => w.admin("PATCH", `/customers/${a}`, { note: `n${i}`, expectedVersion: cv.version ?? cv.customer?.version })),
          timed(() => w.admin("PATCH", `/draft-orders/${d.id}`, { expectedVersion: d.version, customerId: a })),
          timed(() => w.admin("PATCH", `/draft-orders/${dl.id}`, { expectedVersion: dl.version, email: A })),
          timed(() => w.admin("PATCH", `/orders/${ord.number}`, { note: `o${i}` })),
          timed(() => w.admin("POST", "/draft-orders", { customerId: l, email: A, note: "mix", lines: [{ title: "l", quantity: 1, priceMinor: 500 }] })),
        ]);
        const key = res.map((r) => r.status).join("/");
        outcomes[key] = (outcomes[key] ?? 0) + 1;
        for (const r of res) if (r.status >= 500) bad.push(`${key} ${JSON.stringify(r.json)}`);
      }
    }));
    assert.deepEqual({ answers500: bad, deadlocks: (await deadlocks(primary)) - before }, { answers500: [], deadlocks: 0 }, `outcomes ${JSON.stringify(outcomes)}`);
    assert.deepEqual(await primary.violations(), []);
  } finally { await done(); }
});

test("the erasure of A against subsets of the writers of A, each subset for as many rounds", { timeout: 600_000 }, async () => {
  const subsets = [["placeA"], ["placeA", "cartA"], ["placeA", "patchA", "assignA", "noteA"]];
  const { workers, done } = await makeWorkers("b15t6", subsets.length);
  try {
    const primary = workers[0]!.w;
    const before = await deadlocksNow(primary);
    const outcomes: Record<string, number> = {};
    const bad: string[] = [];
    await Promise.all(subsets.map(async (subset, idx) => {
      const { w, sf } = workers[idx]!;
      for (let i = 0; i < rounds; i++) {
        const A = `t6-${subset.length}-a${i}@zqr-b15.test`;
        const [ord, dRes] = await Promise.all([
          w.place(line(w), { email: A }),
          w.ok("POST", "/draft-orders", { note: "d", lines: [{ title: "l", quantity: 1, priceMinor: 500 }] }, 201),
        ]);
        const d = dRes.draftOrder;
        const a = await custId(w, A);
        const cv = (await w.admin("GET", `/customers/${a}`)).json as any;
        const all: Record<string, () => Promise<any>> = {
          placeA: () => placeDuringRace(w, A), cartA: () => sf.cartCreate(A),
          patchA: () => w.admin("PATCH", `/customers/${a}`, { note: `n${i}`, expectedVersion: cv.version ?? cv.customer?.version }),
          assignA: () => w.admin("PATCH", `/draft-orders/${d.id}`, { expectedVersion: d.version, customerId: a }),
          noteA: () => w.admin("PATCH", `/orders/${ord.number}`, { note: `o${i}` }),
        };
        const res = await Promise.all([timed(() => w.admin("POST", `/customers/${a}/privacy/redact`, { force: true, by: "mike", reason: "t6" })), ...subset.map((k) => timed(all[k]))]);
        const key = `${subset.join("+")}: ${res.map((r) => r.status).join("/")}`;
        outcomes[key] = (outcomes[key] ?? 0) + 1;
        for (const r of res) if (r.status >= 500) bad.push(`${key} ${JSON.stringify(r.json)}`);
      }
    }));
    assert.deepEqual({ answers500: bad, deadlocks: (await deadlocks(primary)) - before }, { answers500: [], deadlocks: 0 }, JSON.stringify(outcomes));
  } finally { await done(); }
});

test("the erasure of A against A's whole checkout (cart, session, Stripe's paid webhook), alone and with more writers: the order is made once and nothing is stamped with A", { timeout: 600_000 }, async () => {
  const { workers, done } = await makeWorkers("b15t7", 3);
  try {
    const primary = workers[0]!.w;
    const before = await deadlocksNow(primary);
    const tally: Record<string, number> = {};
    const bad: string[] = [];
    await Promise.all(workers.map(async ({ w, sf }, workerIdx) => {
      for (let i = workerIdx; i < 2 * rounds; i += workers.length) {
        const A = `t7-a${i}@zqr-b15.test`, L = `t7-l${i}@yqr-b15.test`;
        await Promise.all([w.place(line(w), { email: A }), w.place(line(w), { email: L })]);
        const a = await custId(w, A);
        // Even rounds run A's whole checkout with the erasure and nothing else; odd rounds also run a second cart for A and a checkout of a bystander: `rounds` of each.
        const solo = i % 2 === 0;
        let sessionId = "";
        let paidEvt: ReturnType<typeof paidEvent> | null = null;
        const checkoutA = async () => {
          const started = await beginCheckout(w.app, w.shop, w.stripe, line(w), [], A);
          sessionId = started.sessionId;
          paidEvt = paidEvent(w, started, A, `pi_b15_t7_${i}`);
          return deliver(w.app, w.shop.orgId, paidEvt);
        };
        const [er, co] = await Promise.all([
          timed(() => w.admin("POST", `/customers/${a}/privacy/redact`, { force: true, by: "mike", reason: "t7" })),
          timed(checkoutA),
          ...(solo ? [] : [timed(() => sf.cartCreate(A)), timed(() => w.place(line(w), { email: L }).then(() => ({ status: 200 })))]),
        ]);
        for (const r of [er, co]) if (r.status >= 500) bad.push(JSON.stringify(r));
        // A busy erasure (409, IN_PROGRESS) is sent again; Stripe retries a webhook that failed.
        let erased = er.status === 200;
        if (!erased) { assert.equal(er.status, 409, JSON.stringify(er)); erased = (await w.admin("POST", `/customers/${a}/privacy/redact`, { force: true, by: "mike", reason: "t7 again" })).status === 200; }
        assert.equal(erased, true, `round ${i}: A is erased`);
        let paid = co.status === 200;
        if (!paid) {
          assert.equal(co.status, 409, `round ${i}: unexpected paid webhook status (${JSON.stringify(co)})`);
          assert.ok(paidEvt, `round ${i}: paid event missing before webhook 409`);
          const retry = await deliver(w.app, w.shop.orgId, paidEvt);
          assert.equal(retry.status, 200, `round ${i}: retried paid webhook returned ${retry.status} (initial ${JSON.stringify(co)})`);
          paid = true;
        }
        assert.equal(paid, true, `round ${i}: the paid webhook is answered 200 (${JSON.stringify(co)})`);
        assert.equal(await ordersOfSession(w, sessionId), 1, `round ${i}: Stripe's paid event makes exactly one order`);
        // One more repeat, as an operator does: it changes nothing that is left.
        const own = `'%t7-a${i}@zqr%'`;
        const stamped = (await w.t.pool.query(`
          select 'cart:' || id k from base.cm__carts c where org_id = $1 and (email_holder_id = $2 or verified_customer_id = $2) and to_jsonb(c)::text ilike ${own}
          union all select 'draft:' || id from base.cm__draft_orders d where org_id = $1 and email_holder_id = $2 and to_jsonb(d)::text ilike ${own}
          union all select 'order:' || id from base.cm__orders o where org_id = $1 and customer_id = $2 and to_jsonb(o)::text ilike ${own}
          union all select 'outbox:' || topic from base.cm__outbox where org_id = $1 and subject_customer_ids && array[$2]::uuid[] and payload::text ilike ${own}
          union all select 'request:' || action from base.cm__gov_requests where org_id = $1 and subject_customer_ids && array[$2]::uuid[] and action not like 'cm.customers.redact' and params::text ilike ${own}`, [w.shop.orgId, a])).rows;
        assert.deepEqual(stamped, [], `round ${i}: nothing stamped with or owned by the erased person carries their address`);
        const key = `erasure=${er.status} webhook=${co.status} solo=${solo}`;
        tally[key] = (tally[key] ?? 0) + 1;
      }
    }));
    assert.deepEqual({ answers500: bad, deadlocks: (await deadlocks(primary)) - before }, { answers500: [], deadlocks: 0 }, JSON.stringify(tally));
    assert.deepEqual(await primary.violations(), []);
  } finally { await done(); }
});

test("normal load, no erasure: every writer of one customer at once, no deadlock and no 500", { timeout: 600_000 }, async () => {
  const { workers, done } = await makeWorkers("b15t3", 3);
  try {
    const primary = workers[0]!.w;
    const before = await deadlocksNow(primary);
    const bad: string[] = [];
    await Promise.all(workers.map(async ({ w, sf }, workerIdx) => {
      for (let i = workerIdx; i < rounds; i += workers.length) {
        const B = `t3-b${i}@yqr-b15.test`;
        const [ord, dRes] = await Promise.all([
          w.place(line(w), { email: B }),
          w.ok("POST", "/draft-orders", { note: "d", lines: [{ title: "l", quantity: 1, priceMinor: 500 }] }, 201),
        ]);
        const d = dRes.draftOrder;
        const [b, d2Res] = await Promise.all([
          custId(w, B),
          w.ok("POST", "/draft-orders", { email: B, note: "d2", lines: [{ title: "l", quantity: 1, priceMinor: 500 }] }, 201),
        ]);
        const d2 = d2Res.draftOrder;
        const cv = (await w.admin("GET", `/customers/${b}`)).json as any;
        const res = await Promise.all([
          timed(() => sf.cartCreate(B)),
          timed(() => sf.cartCreate(B)),
          timed(() => w.admin("POST", "/draft-orders", { email: B, note: "n", lines: [{ title: "l", quantity: 1, priceMinor: 500 }] })),
          timed(() => w.admin("PATCH", `/draft-orders/${d.id}`, { expectedVersion: d.version, customerId: b })),
          timed(() => w.admin("PATCH", `/draft-orders/${d2.id}`, { expectedVersion: d2.version, email: B, note: "again" })),
          timed(() => w.admin("PATCH", `/customers/${b}`, { note: `n${i}`, expectedVersion: cv.version ?? cv.customer?.version })),
          timed(() => w.admin("PATCH", `/orders/${ord.number}`, { note: `o${i}` })),
          timed(() => placeDuringRace(w, B)),
          timed(() => w.admin("POST", `/draft-orders/${d2.id}/complete`, { paymentPending: true, expectedVersion: d2.version })),
        ]);
        for (const r of res) if (r.status >= 500) bad.push(JSON.stringify(r));
      }
    }));
    assert.deepEqual({ answers500: bad, deadlocks: (await deadlocks(primary)) - before }, { answers500: [], deadlocks: 0 });
  } finally { await done(); }
});
