// A resume keeps every skip the contract holds: Stripe is given the pause the contract's rows imply, not no pause. Real routes (Admin REST for staff,
// the Customer Account API for a customer), governance, Postgres and FakeStripe. FakeStripe does not bill: `bill` below stands in for Stripe's
// schedule, by Stripe's rule that an invoice made while `pause_collection` (void) holds, before its `resumes_at`, is voided and charges nothing.
// Each contract: two Tees at 9.00 every week (18.00 a cycle), free shipping. Its cycles are weeks 0 to 3 from a first one two weeks after the day
// the file starts (`at`), and every Stripe event is dated by the contract's own last change: nothing here expires as the calendar moves on.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { query } from "../customer/test-support.ts";
import { orders, sellingPlans, subscriptionBillingAttempts, subscriptionContracts, subscriptionSkips } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { recoverCheckout } from "../ops/recover.ts";
import { changeContract, unskipContract } from "./contracts.ts";
import { GROUP_BODY, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "./test-support.ts";
import { fakeDeps, stripeEvent } from "../checkout/test-support.ts";
import { receiveEvent } from "../webhooks/stripe.ts";
import type { StripeEvent } from "../checkout/stripe.ts";
import type { Json, World } from "./test-support.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** The first cycle: midnight UTC, two weeks after the day this file runs. */
const FIRST = Math.floor(Date.now() / DAY) * DAY + 14 * DAY;
/** Cycle `i` (0 to 3), a week apart. */
const at = (i: number) => new Date(FIRST + 7 * DAY * i);
const seconds = (d: Date) => d.getTime() / 1000;
/** The pause a skip of cycle `i` leaves at Stripe: until 12 hours after it. */
const skipPause = (i: number) => ({ behavior: "void", resumes_at: seconds(at(i)) + 12 * 3600 });
/** The event, made at `created` (Stripe's seconds). */
const dated = (event: StripeEvent, created: number) => Object.assign(event, { created });
/** The pause an event says Stripe holds. */
const pauseIn = (event: StripeEvent) => (event.data.object as Json).pause_collection;

describe("a resume keeps the skips the contract holds", () => {
  let w: World;
  let restoreLog: () => void;
  let weekly: string;
  /** Runs before an update reaches FakeStripe. */
  let beforeUpdate: ((key: string) => Promise<void>) | null = null;
  /** Whether an update Stripe has taken is answered with a lost connection instead (the caller never learns that it landed). */
  let lostAnswer: ((key: string) => boolean) | null = null;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("skipresume", { flatShippingMinor: 0n });
    w.stripe.beforeSubscriptionUpdate = null;
    const update = w.stripe.updateSubscription.bind(w.stripe);
    w.stripe.updateSubscription = async (id, params, key) => {
      await beforeUpdate?.(key);
      const answer = await update(id, params, key);
      if (lostAnswer?.(key)) throw Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });
      return answer;
    };
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    weekly = `gid://shopify/SellingPlan/${plan.legacyId}`;
  });
  after(async () => { restoreLog(); await w.t.drop(); });
  beforeEach(() => { beforeUpdate = null; lostAnswer = null; });

  let n = 0;
  const subscribe = async () => {
    const sub = `sub_keep_${++n}`;
    const email = `${sub}@example.com`;
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: weekly }], email));
    const now = Math.floor(Date.now() / 1000) + 1;
    assert.equal((await deliver(w.app, w.shop.orgId, dated(subscriptionSessionEvent(w, started, { email, subscription: sub, invoice: `in_${sub}` }), now))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, dated(subscriptionEvent(w, "created", started.checkout.id, { id: sub, current_period_end: seconds(at(0)) }), now))).status, 200);
    const [c] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.stripeSubscriptionId, sub));
    assert.equal(c.nextBillingAt?.toISOString(), at(0).toISOString());
    return { id: c.id, sub, email, checkoutId: started.checkout.id };
  };
  type K = Awaited<ReturnType<typeof subscribe>>;

  const act = async (k: K, action: "skip" | "pause" | "resume") => {
    const res = await w.admin(`/subscription-contracts/${k.id}/${action}`);
    assert.equal(res.status, 200, `${action}: ${await res.clone().text()}`);
  };
  const direct = (k: K, action: "skip" | "pause" | "resume", now: Date) =>
    changeContract(w.t.db, w.stripe, w.shop.orgId, action, { contractId: k.id, customerId: null, by: "staff", requestId: randomUUIDv7() }, now);
  const row = async (k: K) => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.id, k.id)))[0];
  const stripeSub = (k: K) => w.stripe.subscriptionObjects.get(k.sub) as Json;
  const held = (k: K) => (stripeSub(k).pause_collection ?? null) as Json | null;
  const state = async (k: K) => {
    const c = await row(k);
    return { status: c.status, next: c.nextBillingAt?.toISOString(), skipped: c.skippedDates.map((d) => d.toISOString()), stripe: held(k) };
  };
  const expected = (status: string, next: number, skipped: number[], stripe: Json | null) =>
    ({ status, next: at(next).toISOString(), skipped: skipped.map((i) => at(i).toISOString()), stripe });
  /** Stripe's seconds `after` seconds past the contract's last change: an event Stripe made after it. */
  const later = async (k: K, after = 1) => Math.floor((await row(k)).updatedAt.getTime() / 1000) + after;

  /** Stripe's customer.subscription.updated, made at `created`: the pause `pause` (by default the one it holds now), and its period ending on cycle `periodEnd`. */
  const updated = (k: K, periodEnd: number, created: number, pause: Json | null = held(k)) =>
    dated(subscriptionEvent(w, "updated", k.checkoutId, { id: k.sub, pause_collection: pause, current_period_end: seconds(at(periodEnd)) }), created);
  const send = async (event: StripeEvent) => assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
  /** Stripe's customer.subscription.updated, made after the contract's last change: the pause it holds now, and its period's end (the next cycle it has not yet invoiced). */
  const stripeSays = async (k: K, periodEnd: number) => send(updated(k, periodEnd, await later(k)));
  /** The event on a server with a webhook secret and no STRIPE_SECRET_KEY: there is no reader of Stripe's subscription. */
  const unread = async (event: StripeEvent) => assert.equal(await receiveEvent(w.t.db, w.shop.orgId, event, {}), "processed");

  const money = async (k: K) => {
    const made = await w.t.db.select().from(orders).where(eq(orders.subscriptionContractId, k.id));
    const paid = await w.t.db.select().from(subscriptionBillingAttempts).where(and(eq(subscriptionBillingAttempts.contractId, k.id), eq(subscriptionBillingAttempts.status, "success")));
    return { orders: made.filter((o) => o.stripeInvoiceId?.startsWith("in_cycle_")).map((o) => o.totalMinor), paid: paid.map((a) => a.amountMinor), cyclesBilled: (await row(k)).cyclesBilled };
  };

  /**
   * Stripe's schedule reaches cycle `i`. Paused then: the invoice is voided, nothing is charged and Stripe's period moves on. Not paused: the
   * invoice is paid. The pause whose `resumes_at` has passed is gone from then on.
   */
  const bill = async (k: K, i: number): Promise<"voided" | "charged"> => {
    const sub = stripeSub(k);
    let pause = held(k);
    if (pause?.resumes_at && pause.resumes_at <= seconds(at(i))) pause = sub.pause_collection = null;
    if (pause) {
      await stripeSays(k, i + 1);
      if (pause.resumes_at && pause.resumes_at < seconds(at(i + 1))) {
        sub.pause_collection = null;
        await stripeSays(k, i + 1);
      }
      return "voided";
    }
    const invoice = invoiceObject(w, k.checkoutId, { id: `in_cycle_${k.sub}_${i}`, subscription: k.sub, total: 1800, periodEnd: seconds(at(i + 1)) });
    await send(dated(stripeEvent("invoice.paid", invoice), await later(k)));
    return "charged";
  };
  /** Cycle `i` is charged once: one order and one successful attempt of 18.00 more, and the next billing date is a week on. */
  const chargedOnce = async (k: K, i: number) => {
    assert.equal((await row(k)).nextBillingAt?.toISOString(), at(i).toISOString(), "the contract states this date as its next");
    const before = await money(k);
    assert.equal(await bill(k, i), "charged");
    assert.deepEqual(await money(k), { orders: [...before.orders, 1800n], paid: [...before.paid, 1800n], cyclesBilled: before.cyclesBilled + 1 });
    assert.equal((await row(k)).nextBillingAt?.toISOString(), at(i + 1).toISOString());
  };
  const skippedNotCharged = async (k: K, i: number) => {
    const before = await money(k);
    assert.equal(await bill(k, i), "voided", `the skipped cycle ${i} is not charged`);
    assert.deepEqual(await money(k), before);
  };

  const viaStaff = (k: K) => act(k, "resume");
  const customer = async (k: K, mutation: "subscriptionContractActivate" | "subscriptionContractPause") => {
    const token = (await w.signIn(k.email)).tokens.access_token;
    const id = (await query(w.c, token, `{ customer { subscriptionContracts(first: 1) { nodes { id } } } }`, {})).json.data.customer.subscriptionContracts.nodes[0].id;
    const out = (await query(w.c, token, `mutation($id: ID!) { ${mutation}(subscriptionContractId: $id) { contract { status } userErrors { message } } }`, { id })).json.data[mutation];
    return { errors: out.userErrors as Json[], status: out.contract?.status as string | undefined };
  };
  const viaCustomer = async (k: K) => assert.deepEqual(await customer(k, "subscriptionContractActivate"), { errors: [], status: "ACTIVE" });

  for (const [who, resume] of [["staff", viaStaff], ["the customer", viaCustomer]] as const) {
    test(`skip, pause, resume by ${who}: Stripe keeps the skip's pause, the skipped cycle is not charged, the cycle after is charged once`, async () => {
      const k = await subscribe();
      await act(k, "skip");
      await stripeSays(k, 0);
      await act(k, "pause");
      await stripeSays(k, 0);
      await resume(k);
      assert.deepEqual(held(k), skipPause(0), "Stripe holds the skip's pause");
      await stripeSays(k, 0);
      assert.deepEqual(await state(k), expected("active", 1, [0], skipPause(0)));
      await skippedNotCharged(k, 0);
      // Stripe's event after `resumes_at`: the pause is gone, and the contract is as it was.
      assert.deepEqual(await state(k), expected("active", 1, [0], null));
      await chargedOnce(k, 1);
    });
  }

  for (const [when, hours, stripe] of [["within the 12 hours after the skipped date", 1, skipPause(0)], ["a day after the skipped date", 24, null]] as const) {
    test(`resume ${when}: the voided cycle stays uncharged and the next is charged once`, async () => {
      const k = await subscribe();
      await act(k, "skip");
      await act(k, "pause");
      await stripeSays(k, 0);
      await skippedNotCharged(k, 0);
      await direct(k, "resume", new Date(at(0).getTime() + hours * HOUR));
      assert.deepEqual(await state(k), expected("active", 1, [0], stripe));
      if (stripe) {
        stripeSub(k).pause_collection = null;
        await stripeSays(k, 1);
      }
      assert.deepEqual(await state(k), expected("active", 1, [0], null));
      await chargedOnce(k, 1);
    });
  }

  test("two skips held: resume keeps both (until after the later one); neither is charged, and the third cycle is charged once", async () => {
    const k = await subscribe();
    await act(k, "skip");
    await act(k, "skip");
    await act(k, "pause");
    await stripeSays(k, 0);
    await act(k, "resume");
    await stripeSays(k, 0);
    assert.deepEqual(await state(k), expected("active", 2, [0, 1], skipPause(1)));
    await skippedNotCharged(k, 0);
    await skippedNotCharged(k, 1);
    assert.deepEqual(await state(k), expected("active", 2, [0, 1], null));
    await chargedOnce(k, 2);
  });

  test("two skips held, paused and resumed, then a skip again: it skips the third cycle and drops neither of the two", async () => {
    const k = await subscribe();
    await act(k, "skip");
    await act(k, "skip");
    await act(k, "pause");
    await stripeSays(k, 0);
    await act(k, "resume");
    await act(k, "skip");
    assert.deepEqual(await state(k), expected("active", 3, [0, 1, 2], skipPause(2)));
  });

  test("skip then resume with no pause in between: refused before Stripe, which keeps the skip's pause", async () => {
    const k = await subscribe();
    await act(k, "skip");
    const calls = w.stripe.subscriptionCalls.length;
    const res = await w.admin(`/subscription-contracts/${k.id}/resume`);
    assert.deepEqual([res.status, w.stripe.subscriptionCalls.length], [409, calls]);
    assert.deepEqual(await state(k), expected("active", 1, [0], skipPause(0)));
    await skippedNotCharged(k, 0);
    await chargedOnce(k, 1);
  });

  test("a second resume and a skip, asked while a resume is at Stripe, cannot run under it: its late change does not drop a skip", async () => {
    const k = await subscribe();
    await act(k, "pause");
    const resume = () => changeContract(w.t.db, w.stripe, w.shop.orgId, "resume", { contractId: k.id, customerId: null, by: "staff", requestId: randomUUIDv7() });
    let inside = false;
    beforeUpdate = async (key) => {
      if (!key.startsWith("sub-resume-") || inside) return;
      inside = true;
      // At most 8 s: a resume that waits on the first one's lock gives up at the lock limit (5 s).
      await Promise.race([resume().then(() => act(k, "skip")).catch(() => {}), sleep(8000)]);
    };
    await resume().catch(() => {});
    const c = await row(k);
    assert.equal(c.status, "active");
    assert.deepEqual(held(k), c.skippedDates.length ? skipPause(0) : null, "Stripe holds what the contract's rows imply");
  });

  test("a customer's resume that Stripe takes but whose answer is lost: Stripe's event brings the contract back to active, and the customer can pause it", async () => {
    const k = await subscribe();
    await act(k, "skip");
    await act(k, "pause");
    lostAnswer = (key) => key.startsWith("sub-resume-");
    assert.notDeepEqual((await customer(k, "subscriptionContractActivate")).errors, [], "the customer is told the resume failed");
    lostAnswer = null;
    assert.deepEqual(await state(k), expected("paused", 1, [0], skipPause(0)), "Stripe took the resume; the row did not");
    await send(updated(k, 0, await later(k, 5)));
    assert.deepEqual(await state(k), expected("active", 1, [0], skipPause(0)));
    assert.deepEqual(await customer(k, "subscriptionContractPause"), { errors: [], status: "PAUSED" });
    assert.deepEqual(await state(k), expected("paused", 1, [0], { behavior: "void" }));
  });

  // Stripe dates its events to the second, so an event of the second of the contract's last change cannot be ordered against that change by its date.
  for (const order of ["in order", "out of order"] as const) {
    test(`pause and resume in the same second, Stripe's two events ${order}: the contract ends active with the skip Stripe holds`, async () => {
      const k = await subscribe();
      await act(k, "skip");
      const second = await later(k, 10);
      await direct(k, "pause", new Date(second * 1000));
      const paused = updated(k, 0, second);
      await direct(k, "resume", new Date(second * 1000 + 200));
      const resumed = updated(k, 0, second);
      assert.deepEqual([pauseIn(paused), pauseIn(resumed)], [{ behavior: "void" }, skipPause(0)]);
      for (const event of order === "in order" ? [paused, resumed] : [resumed, paused]) await send(event);
      assert.deepEqual(await state(k), expected("active", 1, [0], skipPause(0)));
      await skippedNotCharged(k, 0);
      await chargedOnce(k, 1);
    });

    test(`skip and pause in the same second, Stripe's two events ${order}: the skip's late event does not bring the contract back to active`, async () => {
      const k = await subscribe();
      const second = await later(k, 10);
      await direct(k, "skip", new Date(second * 1000));
      const skipped = updated(k, 0, second);
      await direct(k, "pause", new Date(second * 1000 + 200));
      const paused = updated(k, 0, second);
      assert.deepEqual([pauseIn(skipped), pauseIn(paused)], [skipPause(0), { behavior: "void" }]);
      for (const event of order === "in order" ? [skipped, paused] : [paused, skipped]) await send(event);
      assert.deepEqual(await state(k), expected("paused", 1, [0], { behavior: "void" }));
    });
  }

  // The skip's event can be dated after the pause's recorded second: Stripe's clock is its own, and a pause records its time before it takes the lock.
  for (const after of [1, 2]) {
    test(`skip, pause, then the skip's late event dated ${after} s after the pause's recorded second: the contract stays paused`, async () => {
      const k = await subscribe();
      await act(k, "skip");
      await act(k, "pause");
      await send(updated(k, 0, await later(k, after), skipPause(0)));
      assert.deepEqual(await state(k), expected("paused", 1, [0], { behavior: "void" }));
    });
  }

  // `skipAt`, `pauseAt`: milliseconds from a second S, on this server's clock. `created`: the second Stripe dates both events, from S.
  for (const [name, skipAt, pauseAt, created] of [
    ["skip and pause 100 ms apart, Stripe's clock 200 ms ahead into the next second", 850, 950, 1],
    ["a pause that recorded its time before the lock, 3 s earlier than the skip Stripe took first", 0, -3000, 0],
  ] as const) {
    test(`${name}: the skip's late event leaves the contract paused`, async () => {
      const k = await subscribe();
      const second = await later(k, 10);
      await direct(k, "skip", new Date(second * 1000 + skipAt));
      const skipped = updated(k, 0, second + created);
      await direct(k, "pause", new Date(second * 1000 + pauseAt));
      await send(updated(k, 0, second + created));
      await send(skipped);
      assert.deepEqual(await state(k), expected("paused", 1, [0], { behavior: "void" }));
    });
  }

  for (const after of [0, 2]) {
    test(`with no Stripe reader, the skip's late event dated ${after} s after the pause is processed and changes nothing on the paused contract`, async () => {
      const k = await subscribe();
      await act(k, "skip");
      await act(k, "pause");
      await unread(updated(k, 0, await later(k, after), skipPause(0)));
      assert.deepEqual(await state(k), expected("paused", 1, [0], { behavior: "void" }));
    });
  }

  test("with no Stripe reader, an event of the second of the last change is applied as it arrives, not kept failing", async () => {
    const k = await subscribe();
    await act(k, "pause");
    stripeSub(k).pause_collection = null;
    await unread(updated(k, 0, await later(k, 0)));
    assert.deepEqual(await state(k), expected("active", 0, [], null));
  });

  test("a recovery that reads a resume Stripe took (the answer lost) brings the contract back to active", async () => {
    const k = await subscribe();
    await act(k, "skip");
    await act(k, "pause");
    lostAnswer = (key) => key.startsWith("sub-resume-");
    await assert.rejects(direct(k, "resume", new Date()));
    lostAnswer = null;
    assert.deepEqual(await state(k), expected("paused", 1, [0], skipPause(0)));
    await recoverCheckout(w.t.db, fakeDeps(w.stripe), w.shop.orgId, k.checkoutId);
    assert.deepEqual(await state(k), expected("active", 1, [0], skipPause(0)));
  });

  test("collection resumed outside Commerce while a skip is held: the skipped date is the next billing date again, as Stripe charges it", async () => {
    const k = await subscribe();
    await act(k, "skip");
    stripeSub(k).pause_collection = null;
    await stripeSays(k, 0);
    assert.deepEqual(await state(k), expected("active", 0, [0], null));
  });

  test("a held skip written before its record was kept (db/0281): the resume sends the pause that skip sent, and the skipped cycle is not charged", async () => {
    const k = await subscribe();
    await act(k, "skip");
    await act(k, "pause");
    await w.t.db.delete(subscriptionSkips).where(eq(subscriptionSkips.contractId, k.id));
    await act(k, "resume");
    assert.deepEqual(await state(k), expected("active", 1, [0], skipPause(0)));
    await stripeSays(k, 0);
    assert.deepEqual(await state(k), expected("active", 1, [0], skipPause(0)));
    // Unchanged by this fix: with no record, the skip cannot be given back.
    await assert.rejects(unskipContract(w.t.db, w.stripe, w.shop.orgId, { contractId: k.id, skippedAt: at(0).toISOString(), requestId: randomUUIDv7() }), { status: 409 });
    await skippedNotCharged(k, 0);
    await chargedOnce(k, 1);
  });

  // The pause a resume sends for a skip of the first cycle, asked `before` ms ahead of that pause's end. `skippedMs`: the skipped date's milliseconds.
  // Stripe refuses a `resumes_at` that is not in its future, so a derived one within seconds of now is over: no pause is sent.
  for (const [name, recorded, skippedMs, before, sent] of [
    ["no record, the date's milliseconds put the pause's whole second behind now", false, 800, -500, ""],
    ["no record, the pause ends half a second from now", false, 0, 500, ""],
    ["no record, the pause ends a minute from now", false, 0, 60_000, skipPause(0)],
    ["a recorded skip whose pause ends half a second from now", true, 0, 500, skipPause(0)],
  ] as const) {
    test(`resume with ${name}: Stripe is sent ${sent ? "the skip's pause" : "no pause"}`, async () => {
      const k = await subscribe();
      await act(k, "skip");
      await act(k, "pause");
      if (!recorded) await w.t.db.delete(subscriptionSkips).where(eq(subscriptionSkips.contractId, k.id));
      await w.t.db.update(subscriptionContracts).set({ skippedDates: [new Date(at(0).getTime() + skippedMs)] }).where(eq(subscriptionContracts.id, k.id));
      await direct(k, "resume", new Date(at(0).getTime() + 12 * HOUR - before));
      assert.deepEqual(w.stripe.subscriptionCalls.at(-1)?.params, { pause_collection: sent });
      assert.equal((await row(k)).status, "active");
    });
  }
});
