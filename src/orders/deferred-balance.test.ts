import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { orderPaymentSchedules, orders } from "../db/schema.ts";
import {
  runDuePaymentSchedules,
  TRANSIENT_BACKOFF_MIN_MS,
} from "./deferred-balance.ts";
import type { BalanceDeps } from "./deferred-balance.ts";
import { orderWorld } from "./test-support.ts";
import type { OrderWorld } from "./test-support.ts";

describe("runDuePaymentSchedules backoff and deadline", () => {
  let w: OrderWorld;

  before(async () => {
    w = await orderWorld("defbal_backoff");
  });
  after(async () => {
    await w?.done();
  });

  async function seedDueSchedule(dueAt: Date, customerId: string, paymentMethodId: string) {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.db
      .update(orders)
      .set({ financialStatus: "partially_paid", capturedMinor: 500n })
      .where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
    const scheduleId = randomUUIDv7();
    await w.db.insert(orderPaymentSchedules).values({
      orgId: w.shop.orgId,
      id: scheduleId,
      orderId: order.id,
      amountMinor: 1000n,
      currency: order.currency,
      dueAt,
      nextAttemptAt: dueAt,
      stripeCustomerId: customerId,
      stripePaymentMethodId: paymentMethodId,
      createdAt: new Date(dueAt.getTime() - 60_000),
      updatedAt: new Date(dueAt.getTime() - 60_000),
    });
    return { order, scheduleId };
  }

  const readSchedule = async (scheduleId: string) =>
    (await w.db
      .select()
      .from(orderPaymentSchedules)
      .where(and(eq(orderPaymentSchedules.orgId, w.shop.orgId), eq(orderPaymentSchedules.id, scheduleId))))[0]!;

  test("pushes nextAttemptAt forward with exponential backoff on transient 502 failures without pinning the queue or shifting idempotency key", async () => {
    const t0 = new Date("2027-04-01T12:00:00Z");
    const first = await seedDueSchedule(t0, "cus_transient", "pm_transient");
    const second = await seedDueSchedule(new Date(t0.getTime() + 1_000), "cus_healthy", "pm_healthy");

    let failCustomer: string | null = "cus_transient";
    const seenKeys: string[] = [];
    const stripe: BalanceDeps["stripe"] = Object.assign(Object.create(w.stripe), {
      createPaymentIntent: async (
        params: Parameters<BalanceDeps["stripe"]["createPaymentIntent"]>[0],
        idempotencyKey: string,
      ) => {
        if (params.customer === "cus_transient") seenKeys.push(idempotencyKey);
        if (params.customer === failCustomer) {
          throw Object.assign(new Error("Stripe temporary 503"), { statusCode: 503 });
        }
        return w.stripe.createPaymentIntent(params, idempotencyKey);
      },
    });
    const deps: BalanceDeps = { stripe, pay: w.checkout };

    assert.deepEqual(await runDuePaymentSchedules(w.db, deps, w.shop.orgId, t0, 1), { attempted: 1, failed: 1 });
    const afterFail1 = await readSchedule(first.scheduleId);
    assert.equal(afterFail1.status, "pending");
    assert.equal(afterFail1.attemptCount, 0);
    assert.equal(afterFail1.nextAttemptAt?.getTime(), t0.getTime() + TRANSIENT_BACKOFF_MIN_MS);
    assert.match(afterFail1.lastError ?? "", /outcome is unknown/i);

    const t5m = new Date(t0.getTime() + 5 * 60_000);
    assert.deepEqual(await runDuePaymentSchedules(w.db, deps, w.shop.orgId, t5m, 1), { attempted: 1, failed: 0 });
    assert.equal((await readSchedule(second.scheduleId)).status, "paid");

    const t15m = new Date(t0.getTime() + TRANSIENT_BACKOFF_MIN_MS);
    assert.deepEqual(await runDuePaymentSchedules(w.db, deps, w.shop.orgId, t15m, 1), { attempted: 1, failed: 1 });
    const afterFail2 = await readSchedule(first.scheduleId);
    assert.equal(afterFail2.attemptCount, 0);
    assert.equal(afterFail2.nextAttemptAt?.getTime(), t15m.getTime() + TRANSIENT_BACKOFF_MIN_MS * 2);

    failCustomer = null;
    const t45m = new Date(t15m.getTime() + TRANSIENT_BACKOFF_MIN_MS * 2);
    assert.deepEqual(await runDuePaymentSchedules(w.db, deps, w.shop.orgId, t45m, 1), { attempted: 1, failed: 0 });
    assert.equal((await readSchedule(first.scheduleId)).status, "paid");
    assert.deepEqual(seenKeys, [
      `bal:${w.shop.orgId}:${first.scheduleId}:1`,
      `bal:${w.shop.orgId}:${first.scheduleId}:1`,
      `bal:${w.shop.orgId}:${first.scheduleId}:1`,
    ]);
  });

  test("stops cleanly before remaining schedules when deadline is reached", async () => {
    const dueAt = new Date("2027-04-02T12:00:00Z");
    const a = await seedDueSchedule(dueAt, "cus_dl_a", "pm_dl_a");
    const b = await seedDueSchedule(new Date(dueAt.getTime() + 1_000), "cus_dl_b", "pm_dl_b");

    assert.deepEqual(
      await runDuePaymentSchedules(w.db, { stripe: w.stripe, pay: w.checkout }, w.shop.orgId, dueAt, 50, 1_000, () => 1_000),
      { attempted: 0, failed: 0 },
    );

    let nowMs = 1_000;
    const stripe: BalanceDeps["stripe"] = Object.assign(Object.create(w.stripe), {
      createPaymentIntent: async (
        params: Parameters<BalanceDeps["stripe"]["createPaymentIntent"]>[0],
        idempotencyKey: string,
      ) => {
        nowMs = 2_000;
        return w.stripe.createPaymentIntent(params, idempotencyKey);
      },
    });
    const res = await runDuePaymentSchedules(w.db, { stripe, pay: w.checkout }, w.shop.orgId, dueAt, 50, 1_500, () => nowMs);
    assert.deepEqual(res, { attempted: 1, failed: 0 });
    assert.equal((await readSchedule(a.scheduleId)).status, "paid");
    assert.equal((await readSchedule(b.scheduleId)).status, "pending");
  });
});
