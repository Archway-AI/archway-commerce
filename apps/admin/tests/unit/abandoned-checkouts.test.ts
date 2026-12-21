import { describe, expect, test } from "vitest";
import {
  canRecoverCheckoutRole,
  checkoutStatusMeta,
  emailStatusMeta,
  presentRecoveryResult,
  recoveryStatusMeta,
  sendRecovery,
  type RecoveryAttempt,
} from "../../src/lib/abandoned-checkouts.ts";

/**
 * The engine's recover route as the admin sees it: a governed write stores its outcome under the idempotency key and answers a repeat of
 * that key from the store (a failed request answers 409 request_failed and never runs again). The order itself is unique per checkout.
 */
function fakeEngine() {
  const state = { stripeUp: true, paid: true, orders: 0, stripeReads: 0, dropNextAnswer: false, running: false };
  const byKey = new Map<string, { status: number; body: Record<string, unknown> }>();
  const order = { id: "o1", number: 1001 };
  const run = (): { status: number; body: Record<string, unknown> } => {
    if (state.orders > 0) return { status: 200, body: { outcome: "already_ordered", order } };
    state.stripeReads += 1;
    if (!state.stripeUp) return { status: 502, body: { error: "session cs_1 could not be read from Stripe: stripe is down" } };
    if (!state.paid) return { status: 409, body: { error: "Stripe reports session cs_1 as complete but unpaid, not paid: no order is created for it" } };
    state.orders += 1;
    return { status: 201, body: { outcome: "created", order } };
  };
  const send = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const key = new Headers(init?.headers).get("idempotency-key");
    if (!key) throw new Error("the admin must send an idempotency key");
    if (state.running) return Response.json({ error: "in_progress", message: "this request is being run by another call" }, { status: 409 });
    const stored = byKey.get(key);
    if (stored) {
      return stored.status >= 400
        ? Response.json({ error: "request_failed", message: "the request is failed" }, { status: 409 })
        : Response.json(stored.body, { status: stored.status });
    }
    const answer = run();
    byKey.set(key, answer);
    if (state.dropNextAnswer) {
      state.dropNextAnswer = false;
      throw new TypeError("network error");
    }
    return Response.json(answer.body, { status: answer.status });
  };
  return { state, send };
}

const CHECKOUT = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

describe("recovering a checkout from the admin", () => {
  test("a failed attempt does not block the next press: Stripe down, then paid, gives created, then already_ordered, one order", async () => {
    const engine = fakeEngine();
    const attempt: RecoveryAttempt = { current: null };
    engine.state.stripeUp = false;
    expect((await sendRecovery(CHECKOUT, attempt, engine.send)).kind).toBe("error");
    engine.state.stripeUp = true;
    expect(await sendRecovery(CHECKOUT, attempt, engine.send)).toMatchObject({ kind: "success", orderNumber: 1001 });
    expect(await sendRecovery(CHECKOUT, attempt, engine.send)).toMatchObject({ kind: "info", orderNumber: 1001 });
    expect(engine.state.orders).toBe(1);
    expect(engine.state.stripeReads).toBe(2);
  });

  test("an unpaid answer does not block the press after Stripe reports the session paid", async () => {
    const engine = fakeEngine();
    const attempt: RecoveryAttempt = { current: null };
    engine.state.paid = false;
    expect(await sendRecovery(CHECKOUT, attempt, engine.send)).toMatchObject({ kind: "error", message: expect.stringContaining("unpaid") });
    engine.state.paid = true;
    expect(await sendRecovery(CHECKOUT, attempt, engine.send)).toMatchObject({ kind: "success", orderNumber: 1001 });
    expect(engine.state.orders).toBe(1);
  });

  test("a second staff member is not handed the first one's failed request", async () => {
    const engine = fakeEngine();
    engine.state.stripeUp = false;
    expect((await sendRecovery(CHECKOUT, { current: null }, engine.send)).kind).toBe("error");
    engine.state.stripeUp = true;
    expect(await sendRecovery(CHECKOUT, { current: null }, engine.send)).toMatchObject({ kind: "success", orderNumber: 1001 });
  });

  test("a press whose answer was lost retries under the same key, so the engine replays it instead of running it again", async () => {
    const engine = fakeEngine();
    const attempt: RecoveryAttempt = { current: null };
    engine.state.dropNextAnswer = true;
    expect((await sendRecovery(CHECKOUT, attempt, engine.send)).kind).toBe("error");
    expect(attempt.current).not.toBeNull();
    expect(await sendRecovery(CHECKOUT, attempt, engine.send)).toMatchObject({ kind: "success", orderNumber: 1001 });
    expect(engine.state.stripeReads).toBe(1);
    expect(attempt.current).toBeNull();
  });

  test("an in_progress answer keeps the key for the retry", async () => {
    const engine = fakeEngine();
    const attempt: RecoveryAttempt = { current: null };
    engine.state.running = true;
    expect((await sendRecovery(CHECKOUT, attempt, engine.send)).kind).toBe("error");
    expect(attempt.current).not.toBeNull();
    engine.state.running = false;
    expect(await sendRecovery(CHECKOUT, attempt, engine.send)).toMatchObject({ kind: "success" });
    expect(engine.state.orders).toBe(1);
  });
});

describe("abandoned checkouts domain helpers", () => {
  test("maps recovery, email, and checkout statuses to clear badges", () => {
    expect(recoveryStatusMeta("not_recovered")).toEqual({ label: "Not recovered", tone: "warning" });
    expect(recoveryStatusMeta("recovered", "payment_recovery")).toEqual({ label: "Recovered", tone: "success", detail: "Recovered from Stripe payment" });
    expect(recoveryStatusMeta("recovered", "reminder")).toEqual({ label: "Recovered", tone: "success", detail: "Recovered after reminder email" });
    expect(emailStatusMeta("not_sent")).toEqual({ label: "Not sent", tone: "neutral" });
    expect(emailStatusMeta("scheduled")).toEqual({ label: "Scheduled", tone: "info" });
    expect(emailStatusMeta("sent")).toEqual({ label: "Sent", tone: "success" });
    expect(emailStatusMeta("failed")).toEqual({ label: "Delivery failed", tone: "critical" });
    expect(checkoutStatusMeta("open")).toEqual({ label: "Open", tone: "info" });
    expect(checkoutStatusMeta("expired")).toEqual({ label: "Expired", tone: "neutral" });
  });

  test("gates recovery permission by role and shared token", () => {
    expect(canRecoverCheckoutRole({ role: "owner", kind: "person" })).toEqual({ allowed: true });
    expect(canRecoverCheckoutRole({ role: "staff", kind: "person" })).toEqual({ allowed: true });
    expect(canRecoverCheckoutRole({ role: "agent", kind: "agent" })).toEqual({
      allowed: false,
      reason: "Only an owner or staff member can recover a checkout order from admin.",
    });
  });

  test("presents visible feedback for created, settled, already_ordered, pending approval, permission denial, and unpaid conflict", () => {
    expect(presentRecoveryResult(201, { outcome: "created", order: { id: "o1", number: 1042 } })).toEqual({
      kind: "success",
      message: "Recovered paid session and created Order #1042.",
      orderNumber: 1042,
    });
    expect(presentRecoveryResult(200, { outcome: "settled", order: { id: "o2", number: 1043 } })).toEqual({
      kind: "success",
      message: "Settled pending payment on Order #1043.",
      orderNumber: 1043,
    });
    expect(presentRecoveryResult(200, { outcome: "already_ordered", order: { id: "o3", number: 1044 } })).toEqual({
      kind: "info",
      message: "Already recovered as Order #1044. No duplicate order was created.",
      orderNumber: 1044,
    });
    expect(presentRecoveryResult(202, { requestId: "req-99" })).toEqual({
      kind: "approval",
      message: "Recovery request sent for approval.",
      approvalId: "req-99",
    });
    expect(presentRecoveryResult(403, { error: "Forbidden" })).toEqual({
      kind: "error",
      message: "You do not have permission to recover this checkout.",
    });
    expect(presentRecoveryResult(409, { error: "Stripe session is not paid yet" })).toEqual({
      kind: "error",
      message: "Stripe session is not paid yet",
    });
  });
});
