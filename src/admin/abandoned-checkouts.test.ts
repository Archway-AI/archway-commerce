// GET /abandoned-checkouts and GET /abandoned-checkouts/:checkoutId: read-only views of incomplete and recovered checkouts.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { beginCheckout, deliver, seedShop, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { queueAbandonedReminders } from "../abandoned/queue.ts";
import { createKey } from "../governance/keys.ts";
import { opsRoutes } from "../ops/routes.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { checkouts, customers, orders, outbox } from "../db/schema.ts";

type Json = any;
const HOUR = 3_600_000;

describe("admin abandoned checkouts reads", () => {
  let w: OrderWorld;
  let staffKey: string;
  let agentKey: string;

  before(async () => {
    w = await orderWorld("adminparity4_abandoned");
    w.app.route("/", opsRoutes(w.db, w.runtime, {}));
    const staff = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sam Staff" });
    staffKey = staff.key;
    agentKey = (await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Ops Agent", onBehalfOf: staff.id })).key;
  });

  after(async () => {
    await w.done();
  });

  async function req(method: string, path: string, key: string, body?: unknown, idempotencyKey?: string) {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: (await res.json().catch(() => null)) as Json };
  }

  test("lists incomplete and recovered checkouts, deduplicates per cart, excludes smooth first-try orders, filters cleanly, and supports payment recovery", async () => {
    // 1. Smooth first-try paid checkout: should NOT appear in abandoned checkouts.
    const smooth = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.A, quantity: 1 }], [], "smooth@example.com");
    const smoothEv = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: smooth.checkout.id, orgId: w.shop.orgId, sessionId: smooth.sessionId,
      amountTotal: Number(smooth.checkout.totalMinor), paymentIntent: "pi_smooth_1", email: "smooth@example.com",
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, smoothEv)).status, 200);

    // 2. Incomplete abandoned checkout with a queued reminder email (still unpaid).
    const unpaid = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.B, quantity: 2 }], [], "unpaid@example.com");
    const sixHoursAgo = new Date(Date.now() - 6 * HOUR);
    await w.db.execute(sql`update base.cm__checkouts set created_at = ${sixHoursAgo} where id = ${unpaid.checkout.id}`);
    await w.db.execute(sql`update base.cm__carts set updated_at = ${sixHoursAgo} where id = ${unpaid.cart.id}`);
    const queued = await queueAbandonedReminders(w.db, { afterHours: 4, orgId: w.shop.orgId });
    assert.equal(queued.queued, 1);

    // 3. Reminder-recovered checkout: reminded, then shopper completed payment.
    const reminded = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.A, quantity: 1 }], [], "recovered-mail@example.com");
    const fiveHoursAgo = new Date(Date.now() - 5 * HOUR);
    await w.db.execute(sql`update base.cm__checkouts set created_at = ${fiveHoursAgo} where id = ${reminded.checkout.id}`);
    await w.db.execute(sql`update base.cm__carts set updated_at = ${fiveHoursAgo} where id = ${reminded.cart.id}`);
    assert.equal((await queueAbandonedReminders(w.db, { afterHours: 4, orgId: w.shop.orgId })).queued, 1);
    await w.db.update(outbox).set({ deliveredAt: new Date() }).where(eq(outbox.topic, "checkouts/abandoned"));
    const remindedEv = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: reminded.checkout.id, orgId: w.shop.orgId, sessionId: reminded.sessionId,
      amountTotal: Number(reminded.checkout.totalMinor), paymentIntent: "pi_reminded_1", email: "recovered-mail@example.com",
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, remindedEv)).status, 200);

    // 4. Paid on Stripe but webhook missed -> starts incomplete, then operator recovers via POST /checkouts/:id/recover.
    const stuck = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.B, quantity: 1 }], [], "stuck-paid@example.com");
    (w.stripe.listedSessions as unknown[]).push({
      ...sessionObject({
        checkoutId: stuck.checkout.id, orgId: w.shop.orgId, sessionId: stuck.sessionId,
        amountTotal: Number(stuck.checkout.totalMinor), paymentIntent: "pi_stuck_1", email: "stuck-paid@example.com",
      }),
      status: "complete",
      livemode: false,
    });

    // List all abandoned checkouts
    const allRes = await req("GET", "/abandoned-checkouts", staffKey);
    assert.equal(allRes.status, 200, JSON.stringify(allRes.json));
    const ids = (allRes.json.abandonedCheckouts as Json[]).map((r) => r.id);
    assert.ok(!ids.includes(smooth.checkout.id), "smooth paid checkout must not appear");
    assert.ok(ids.includes(unpaid.checkout.id), "unpaid checkout must appear");
    assert.ok(ids.includes(reminded.checkout.id), "reminder-recovered checkout must appear");
    assert.ok(ids.includes(stuck.checkout.id), "stuck unpaid-in-db checkout must appear");
    assert.equal(allRes.json.counts.notRecovered, 2);
    assert.equal(allRes.json.counts.recovered, 1);

    // Filter by recovery_status=not_recovered
    const openOnly = await req("GET", "/abandoned-checkouts?recovery_status=not_recovered", staffKey);
    assert.equal(openOnly.status, 200);
    assert.deepEqual(
      (openOnly.json.abandonedCheckouts as Json[]).map((r) => r.id).sort(),
      [unpaid.checkout.id, stuck.checkout.id].sort(),
    );

    // Filter by recovery_status=recovered
    const recOnly = await req("GET", "/abandoned-checkouts?recovery_status=recovered", staffKey);
    assert.equal(recOnly.status, 200);
    assert.equal(recOnly.json.abandonedCheckouts.length, 1);
    assert.equal(recOnly.json.abandonedCheckouts[0].id, reminded.checkout.id);
    assert.equal(recOnly.json.abandonedCheckouts[0].recoveredVia, "reminder");
    assert.ok(recOnly.json.abandonedCheckouts[0].recoveredOrder?.number > 0);

    // Search by email
    const searchRes = await req("GET", "/abandoned-checkouts?q=unpaid@example.com", staffKey);
    assert.equal(searchRes.status, 200);
    assert.equal(searchRes.json.abandonedCheckouts.length, 1);
    assert.equal(searchRes.json.abandonedCheckouts[0].id, unpaid.checkout.id);

    // Detail for incomplete checkout
    const detailUnpaid = await req("GET", `/abandoned-checkouts/${unpaid.checkout.id}`, staffKey);
    assert.equal(detailUnpaid.status, 200, JSON.stringify(detailUnpaid.json));
    assert.equal(detailUnpaid.json.abandonedCheckout.recoveryStatus, "not_recovered");
    assert.equal(detailUnpaid.json.abandonedCheckout.emailStatus, "sent");
    assert.equal(detailUnpaid.json.abandonedCheckout.canRecoverPayment, true);
    assert.equal(detailUnpaid.json.abandonedCheckout.lines.length, 1);
    assert.equal(detailUnpaid.json.abandonedCheckout.lines[0].quantity, 2);

    // Recover the stuck checkout via existing governed action POST /checkouts/:id/recover
    const recAction = await req("POST", `/checkouts/${stuck.checkout.id}/recover`, staffKey);
    assert.equal(recAction.status, 201, JSON.stringify(recAction.json));
    assert.equal(recAction.json.outcome, "created");

    // Deduplication: a second call returns already_ordered without creating a duplicate order
    const recAgain = await req("POST", `/checkouts/${stuck.checkout.id}/recover`, staffKey);
    assert.equal(recAgain.status, 200, JSON.stringify(recAgain.json));
    assert.equal(recAgain.json.outcome, "already_ordered");
    assert.equal(recAgain.json.order.id, recAction.json.order.id);

    // Re-read detail for stuck checkout: now recovered via payment_recovery, linked to the order
    const detailRecovered = await req("GET", `/abandoned-checkouts/${stuck.checkout.id}`, staffKey);
    assert.equal(detailRecovered.status, 200, JSON.stringify(detailRecovered.json));
    assert.equal(detailRecovered.json.abandonedCheckout.recoveryStatus, "recovered");
    assert.equal(detailRecovered.json.abandonedCheckout.recoveredVia, "payment_recovery");
    assert.equal(detailRecovered.json.abandonedCheckout.canRecoverPayment, false);
    assert.equal(detailRecovered.json.abandonedCheckout.recoveredOrder.id, recAction.json.order.id);

    // Agent without customer_pii cannot see buyer email or customer name
    const asAgent = await req("GET", `/abandoned-checkouts/${unpaid.checkout.id}`, agentKey);
    assert.equal(asAgent.status, 200);
    assert.equal(asAgent.json.abandonedCheckout.buyerEmail, null);
    // Nor a failed send's error: a bounce quotes the buyer's address.
    await w.t.pool.query("update base.cm__outbox set last_error = 'SMTP 550 <unpaid@example.com> unknown' where org_id = $1 and topic = 'checkouts/abandoned'", [w.shop.orgId]);
    assert.match((await req("GET", `/abandoned-checkouts/${unpaid.checkout.id}`, staffKey)).json.abandonedCheckout.emailLastError, /unpaid@example\.com/);
    for (const path of ["/abandoned-checkouts", `/abandoned-checkouts/${unpaid.checkout.id}`]) {
      assert.ok(!JSON.stringify((await req("GET", path, agentKey)).json).includes("unpaid@example.com"), path);
    }

    // Erased customer email is redacted even for staff
    await w.db.insert(customers).values({
      orgId: w.shop.orgId, id: randomUUID(), legacyId: 998801n, email: "unpaid@example.com", redactedAt: new Date(),
    });
    const afterErase = await req("GET", `/abandoned-checkouts/${unpaid.checkout.id}`, staffKey);
    assert.equal(afterErase.status, 200);
    assert.equal(afterErase.json.abandonedCheckout.buyerEmail, null);
    assert.equal(afterErase.json.abandonedCheckout.customerRedacted, true);

    // 404 for unknown id, 400 for invalid id
    assert.equal((await req("GET", `/abandoned-checkouts/${randomUUID()}`, staffKey)).status, 404);
    assert.equal((await req("GET", "/abandoned-checkouts/not-a-uuid", staffKey)).status, 400);
  });

  test("recovery after a failed attempt needs a fresh idempotency key: the failed key replays its failure, a new one creates the order once", async () => {
    const stuck = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.A, quantity: 1 }], [], "retry-after-outage@example.com");
    (w.stripe.listedSessions as unknown[]).push({
      ...sessionObject({
        checkoutId: stuck.checkout.id, orgId: w.shop.orgId, sessionId: stuck.sessionId,
        amountTotal: Number(stuck.checkout.totalMinor), paymentIntent: "pi_retry_1", email: "retry-after-outage@example.com",
      }),
      status: "complete",
      livemode: false,
    });
    const path = `/checkouts/${stuck.checkout.id}/recover`;
    const firstPress = randomUUID();
    w.stripe.failRetrieve = true;
    try {
      const down = await req("POST", path, staffKey, undefined, firstPress);
      assert.equal(down.status, 502, JSON.stringify(down.json));
    } finally {
      w.stripe.failRetrieve = false;
    }
    const sameKey = await req("POST", path, staffKey, undefined, firstPress);
    assert.equal(sameKey.status, 409, JSON.stringify(sameKey.json));
    assert.equal(sameKey.json.error, "request_failed");

    const created = await req("POST", path, staffKey, undefined, randomUUID());
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.outcome, "created");
    const again = await req("POST", path, staffKey, undefined, randomUUID());
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.equal(again.json.outcome, "already_ordered");
    assert.equal(again.json.order.id, created.json.order.id);
    const made = await w.db.select({ id: orders.id }).from(orders).where(eq(orders.checkoutId, stuck.checkout.id));
    assert.equal(made.length, 1);
  });

  test("pages with a stable (last activity, id) cursor, filters and searches in the query, and refuses a cursor it did not make", async () => {
    const before = await req("GET", "/abandoned-checkouts?first=100", staffKey);
    assert.equal(before.status, 200, JSON.stringify(before.json));
    const made: string[] = [];
    for (let i = 0; i < 5; i++) {
      const open = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.B, quantity: 1 }], [], `pager-${i}@example.com`);
      made.push(open.checkout.id);
    }
    // Two carts share one last-activity instant: the id breaks the tie, so neither is skipped or repeated.
    const tie = new Date(Date.now() - 30 * 60_000);
    await w.db.execute(sql`update base.cm__checkouts set created_at = ${tie} where id in (${made[1]}, ${made[2]})`);
    await w.db.execute(sql`update base.cm__carts set updated_at = ${tie} where id in (select cart_id from base.cm__checkouts where id in (${made[1]}, ${made[2]}))`);

    const all = await req("GET", "/abandoned-checkouts?first=100", staffKey);
    assert.equal(all.json.counts.all, before.json.counts.all + 5);
    const expected = (all.json.abandonedCheckouts as Json[]).map((r) => r.id);
    const walked: string[] = [];
    let after: string | null = null;
    for (let page = 0; page < 50; page++) {
      const res = await req("GET", `/abandoned-checkouts?first=2${after ? `&after=${encodeURIComponent(after)}` : ""}`, staffKey);
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.equal(res.json.counts.all, all.json.counts.all, "counts do not depend on the page");
      walked.push(...(res.json.abandonedCheckouts as Json[]).map((r) => r.id));
      if (!res.json.pageInfo.hasNextPage) break;
      after = res.json.pageInfo.nextCursor;
    }
    assert.deepEqual(walked, expected);
    const times = (all.json.abandonedCheckouts as Json[]).map((r) => Date.parse(r.lastActivityAt));
    assert.deepEqual(times, [...times].sort((a, b) => b - a));

    // Filters and search run before the page is cut.
    const notRecovered = await req("GET", "/abandoned-checkouts?first=2&recovery_status=not_recovered&q=pager-", staffKey);
    assert.equal(notRecovered.json.abandonedCheckouts.length, 2);
    assert.equal(notRecovered.json.pageInfo.hasNextPage, true);
    // A reader without personal-data access cannot find a checkout by its buyer's email; by its id it can.
    assert.equal((await req("GET", "/abandoned-checkouts?q=pager-3@example.com", agentKey)).json.abandonedCheckouts.length, 0);
    assert.equal((await req("GET", "/abandoned-checkouts?q=pager-3@example.com", staffKey)).json.abandonedCheckouts.length, 1);
    assert.equal((await req("GET", `/abandoned-checkouts?q=${made[3]!.slice(-8)}`, agentKey)).json.abandonedCheckouts[0]?.id, made[3]);

    for (const bad of [randomUUID(), "garbage", "123_not-a-uuid", `${Date.now()}`]) {
      const res = await req("GET", `/abandoned-checkouts?after=${encodeURIComponent(bad)}`, staffKey);
      assert.equal(res.status, 400, `${bad}: ${JSON.stringify(res.json)}`);
    }
  });

  test("another org's carts in the same database never appear in the list or the counts", async () => {
    const before = await req("GET", "/abandoned-checkouts?first=100", staffKey);
    const otherShop = await seedShop(w.db, { orgId: randomUUID() });
    const theirs = await beginCheckout(w.app, otherShop, w.stripe, [{ variant: otherShop.A, quantity: 1 }], [], "pager-0@example.com");
    const after = await req("GET", "/abandoned-checkouts?first=100", staffKey);
    assert.equal(after.status, 200);
    assert.deepEqual(after.json.counts, before.json.counts);
    assert.ok(!(after.json.abandonedCheckouts as Json[]).some((r) => r.id === theirs.checkout.id));
    assert.equal((await req("GET", `/abandoned-checkouts/${theirs.checkout.id}`, staffKey)).status, 404);
  });
});
