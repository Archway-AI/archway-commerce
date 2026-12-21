// Returns made before return lines kept their credit (credit_minor and credit_tax_minor null). Such a return is valued once, at first use, by the rule a
// return now reserves with (the units at the positions it reserved, in the order the returns were made), and that value is stored: its offer and its
// refund read the same amount whatever order the returns arrive in.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { orderLines, shops } from "../db/schema.ts";
import { lineValue } from "./store.ts";
import { computeRestockingFee } from "./policy.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

const permutations = (n: number): number[][] => n === 1 ? [[0]]
  : permutations(n - 1).flatMap(p => Array.from({ length: n }, (_, i) => [...p.slice(0, i), n - 1, ...p.slice(i)]));

const ADDRESS = { address1: "1 King St", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 2T6" };

/**
 * `part` picks the tests one file registers: "receipt orders" is every receipt order of 2 to 4 old returns (the slowest, about half the time), "the rest" is
 * every other test. Each variant has one file per part, so the two halves run in separate test processes.
 */
export const legacyReturnCreditTests = ({ taxed, part }: { taxed: boolean; part: "receipt orders" | "the rest" }) => describe(`returns made before credits were stored${taxed ? ", taxed at 13%" : ""} (${part})`, () => {
  let w: OrderWorld;
  before(async () => {
    w = await orderWorld(`legacyret${taxed ? "tax" : ""}`, { stockA: 20 });
    if (taxed) {
      await w.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
      w.stripe.taxRateBps = 1300;
    }
  });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  /** A paid order of `units` of B (1000 each) less 5: CAD 19.95 for two before tax. */
  const paidOrder = async (units: number) => {
    const draft = (await w.ok("POST", "/draft-orders", { email: "legacy@example.com", lines: [{ variantId: w.shop.B.id, quantity: units }], discountMinor: 5, shippingAddress: ADDRESS }, 201)).draftOrder as Json;
    const done = await w.ok("POST", `/draft-orders/${draft.id}/complete`, { expectedVersion: draft.version }, 201);
    const [sessionId, session] = [...w.stripe.sessions.entries()].at(-1)!;
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", { id: sessionId, object: "checkout.session", metadata: session.params.metadata,
      payment_status: "paid", status: "complete", amount_total: Number(draft.totals.totalMinor), currency: "cad", payment_intent: `pi_legacy_${draft.id}` }))).status, 200);
    const order = done.order as Json;
    const [line] = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id as string)));
    return { order, line, total: BigInt(draft.totals.totalMinor as string) };
  };
  const requestOne = async (number: number, lineId: string, fee: number) =>
    (await w.ok("POST", `/orders/${number}/returns`, { returnLineItems: [{ lineItemId: lineId, quantity: 1, restockingFee: { percentage: fee } }] }, 201)).return as Json;
  /** What the previous revision wrote: no credit on the return's lines. */
  const forget = (ret: Json) => w.t.pool.query("update base.cm__return_lines set credit_minor = null, credit_tax_minor = null where return_id = $1", [ret.id]);
  const approve = async (ret: Json) => ((await w.ok("POST", `/returns/${ret.id}/approve`, {})).return as Json).version;
  const receiveAndRefund = async (ret: Json, version: unknown) => {
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: version, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
    const offered = BigInt(((await w.ok("GET", `/returns/${ret.id}`, undefined)).refund as Json).refundableMinor as string);
    if (!offered) return { offered, status: 0, paid: 0n };
    const out = await w.admin("POST", `/returns/${ret.id}/refund`, {});
    return { offered, status: out.status, paid: out.status === 201 ? BigInt(w.stripe.refundCalls.at(-1)!.params.amount as number) : 0n };
  };

  /** `units` one-unit returns, the first `old` of them written before credits, all open; received in `order`. Each pays the units it reserved, less its fee. */
  const run = async (units: number, old: number, order: number[], fee: number) => {
    const { order: o, line, total } = await paidOrder(units);
    const made: Json[] = [];
    for (let i = 0; i < units; i++) {
      if (i === old) for (const ret of made) await forget(ret);
      made.push(await requestOne(o.number as number, line.id, fee));
    }
    if (old === units) for (const ret of made) await forget(ret);
    const what = `${units} units, ${old} old, received ${order}, fee ${fee}%`;
    const versions = [];
    for (const ret of made) versions.push(await approve(ret));
    const results = new Map<number, Awaited<ReturnType<typeof receiveAndRefund>>>();
    for (const i of order) results.set(i, await receiveAndRefund(made[i], versions[i]));
    let sum = 0n;
    for (let i = 0; i < units; i++) {
      const credit = lineValue(line, i + 1) - lineValue(line, i);
      const owed = credit - computeRestockingFee(credit, fee);
      const r = results.get(i)!;
      assert.equal(r.offered, owed, `${what}: return ${i + 1} offered`);
      if (owed) assert.deepEqual([r.status, r.paid], [201, owed], `${what}: return ${i + 1} paid`);
      sum += credit;
    }
    assert.equal(sum, total, what);
  };

  const only = (wanted: typeof part) => (name: string, fn: () => Promise<void>) => { if (part === wanted) test(name, fn); };
  const rest = only("the rest"), orders = only("receipt orders");

  rest("two old returns of one line, received in reverse: each offered and paid what it reserved (9.98 and 9.97 untaxed)", async () => {
    await run(2, 2, [1, 0], 0);
  });

  orders("every receipt order of 2 to 4 old returns of one line", async () => {
    for (const units of [2, 3, 4]) for (const order of permutations(units)) await run(units, units, order, 0);
  });

  rest("restocking fees of 0, 25, 50 and 100%: each return offers and pays its own credit less its fee", async () => {
    for (const fee of [0, 25, 50, 100]) for (const units of [2, 3]) await run(units, units, Array.from({ length: units }, (_, i) => units - 1 - i), fee);
  });

  rest("three old returns of one line received out of order, and one or two old returns with new ones", async () => {
    for (const order of permutations(3)) {
      await run(3, 3, order, 0);
      await run(3, 1, order, 0);
      await run(3, 2, order, 25);
    }
  });
});
