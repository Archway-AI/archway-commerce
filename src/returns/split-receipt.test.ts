// TAXREV2 P2 #4 and TR4-R1 B: a return is valued once, when it is reserved (cm__return_lines.credit_minor), and its offer, its restocking fee and the
// refund's execution read that value, whatever order the returns of one line arrive in and however many units each receipt brings. Each return pays
// its reservation less a fee on its own reserved value; together they pay the reservations less the fees. CAD (exponent 2) and JPY (exponent 0).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { deliver, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { computeRestockingFee } from "./policy.ts";

const permutations = (n: number): number[][] => n === 1 ? [[0]]
  : permutations(n - 1).flatMap(p => Array.from({ length: n }, (_, i) => [...p.slice(0, i), n - 1, ...p.slice(i)]));
const FEES = [0, 25, 50, 100];

let sharedDbPromise: Promise<Awaited<ReturnType<typeof testDatabase>>> | undefined;
const getSharedDb = () => (sharedDbPromise ??= testDatabase("splitret"));
after(async () => {
  await settleBackgroundEmails();
  if (sharedDbPromise) {
    const db = await sharedDbPromise.catch(() => undefined);
    await db?.drop();
  }
});

for (const currency of ["CAD", "JPY"] as const) {
  describe(`split returns of one line pay what each reserved, in any order of receipt (${currency})`, () => {
    let workers: OrderWorld[] = [];
    const makeWorker = async (idx: number) => {
      const shared = await getSharedDb();
      const w = await orderWorld(`splitret${currency.toLowerCase()}${idx}`, { shared, stockA: 50 });
      await w.t.pool.query("update base.cm__shops set tax_mode='stripe_tax', flat_shipping_minor=0 where org_id=$1", [w.shop.orgId]);
      await w.t.pool.query("update base.cm__variants set inventory_quantity = 100 where org_id = $1", [w.shop.orgId]).catch(() => {});
      w.stripe.taxRateBps = 1300;
      return w;
    };
    const ensureWorkers = async (count: number) => {
      while (workers.length < count) workers.push(await makeWorker(workers.length));
      return workers.slice(0, count);
    };
    before(async () => { workers = [await makeWorker(0)]; });
    after(async () => { await Promise.all(workers.map(w => w.done())); workers = []; });

    /** A paid order of `units` B (1000 each) with an order discount of `discountMinor`: tax 13% on the discounted price. */
    async function paidOrder(w: OrderWorld, units: number, discountMinor: number) {
      const draft = (await w.ok("POST", "/draft-orders", { email: "split@example.test", discountMinor, lines: [{ variantId: w.shop.B.id, quantity: units }],
        shippingAddress: { address1: "1 King St", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 2T6" } }, 201)).draftOrder;
      const order = (await w.ok("POST", `/draft-orders/${draft.id}/complete`, { expectedVersion: draft.version }, 201)).order;
      const [id, session] = [...w.stripe.sessions].at(-1)!;
      const paid = stripeEvent("checkout.session.completed", { id, object: "checkout.session", metadata: session.params.metadata, payment_status: "paid", status: "complete",
        amount_total: Number(draft.totals.totalMinor), currency: "cad", payment_intent: `pi_local_${draft.id}` });
      assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
      if (currency !== "CAD") {
        const c = await w.t.pool.connect();
        try {
          await c.query("set session_replication_role = replica");
          await c.query("update base.cm__orders set currency = $2 where id = $1", [order.id, currency]);
          await c.query("update base.cm__payment_transactions set currency = $2 where order_id = $1", [order.id, currency]);
        } finally {
          await c.query("reset session_replication_role");
          c.release();
        }
      }
      const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where order_id = $1", [order.id]);
      return { order, lineId: line.id as string };
    }

    /** Requests one return per entry of `sizes`, each with fee `fees[i]` percent; returns each one's id, line and reserved credit. */
    async function request(w: OrderWorld, order: { number: number }, lineId: string, sizes: number[], fees: number[]) {
      const out = [];
      for (const [i, quantity] of sizes.entries()) {
        const r = (await w.ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: lineId, quantity, restockingFee: { percentage: fees[i] } }] }, 201)).return;
        const { rows: [stored] } = await w.t.pool.query("select credit_minor from base.cm__return_lines where return_id = $1", [r.id]);
        const approved = (await w.ok("POST", `/returns/${r.id}/approve`, {})).return;
        out.push({ id: r.id as string, lineId: r.returnLineItems[0].id as string, version: approved.version as number, quantity, fee: fees[i], reserved: BigInt(stored.credit_minor) });
      }
      return out;
    }

    /** Receives `units` of a return and refunds what it offers: the offer, the status, and what Stripe was asked for. */
    async function receiveAndRefund(w: OrderWorld, ret: { id: string; lineId: string; version: number }, units: number) {
      const received = (await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: ret.version, returnLineItems: [{ returnLineItemId: ret.lineId, quantity: units }] })).return;
      ret.version = received.version;
      const offer = BigInt((await w.ok("GET", `/returns/${ret.id}`, undefined)).refund.refundableMinor);
      const calls = w.stripe.refundCalls.length;
      const paid = await w.admin("POST", `/returns/${ret.id}/refund`, {});
      return { offer, status: paid.status, paid: w.stripe.refundCalls.length > calls ? BigInt(w.stripe.refundCalls.at(-1)!.params.amount as number) : 0n };
    }

    for (const n of [2, 3, 4]) {
      test(`${n} returns of one unit each, every order of receipt, fees ${FEES.join("/")} %`, async () => {
        const perms = permutations(n);
        const pool = await ensureWorkers(Math.min(4, perms.length));
        await Promise.all(pool.map(async (w, workerIdx) => {
          for (let k = workerIdx; k < perms.length; k += pool.length) {
            const order = perms[k]!;
            const fees = Array.from({ length: n }, (_, i) => FEES[(i + k) % FEES.length]);
            const { order: placed, lineId } = await paidOrder(w, n, 7);
            const returns = await request(w, placed, lineId, Array(n).fill(1), fees);
            let paid = 0n, owed = 0n;
            for (const i of order) {
              const ret = returns[i];
              const want = ret.reserved - computeRestockingFee(ret.reserved, ret.fee);
              const got = await receiveAndRefund(w, ret, 1);
              assert.deepEqual({ offer: got.offer, status: want > 0n ? got.status : 201 }, { offer: want, status: 201 }, `receipt order ${order}, return ${i + 1} (${ret.fee}% fee, reserved ${ret.reserved})`);
              paid += got.paid;
              owed += want;
            }
            assert.equal(paid, owed, `receipt order ${order}: the payouts are the reservations less the fees`);
          }
        }));
      });
    }

    test("TR4-R1 B: 7 units less 5, returns of 3, 1 and 3 received second, third, first", async () => {
      const w = workers[0]!;
      const { order, lineId } = await paidOrder(w, 7, 5);
      const returns = await request(w, order, lineId, [3, 1, 3], [0, 0, 0]);
      let paid = 0n;
      for (const i of [1, 2, 0]) {
        const got = await receiveAndRefund(w, returns[i], returns[i].quantity);
        assert.deepEqual([got.offer, got.status, got.paid], [returns[i].reserved, 201, returns[i].reserved], `return ${i + 1}`);
        paid += got.paid;
      }
      const { rows: [o] } = await w.t.pool.query("select captured_minor, refunded_minor from base.cm__orders where id = $1", [order.id]);
      assert.equal(paid, BigInt(o.captured_minor), "every unit returned: the refunds are the capture");
    });

    test("TR4-R1 B: 4 units less 7, one return of 3 received one unit at a time with a refund after each", async () => {
      const w = workers[0]!;
      const { order, lineId } = await paidOrder(w, 4, 7);
      const [ret] = await request(w, order, lineId, [3], [0]);
      let paid = 0n;
      for (let unit = 1; unit <= 3; unit++) {
        const got = await receiveAndRefund(w, ret, 1);
        assert.equal(got.status, 201, `unit ${unit}: offered ${got.offer}`);
        assert.equal(got.paid, got.offer);
        paid += got.paid;
      }
      assert.equal(paid, ret.reserved);
      void order;
    });
  });
}
