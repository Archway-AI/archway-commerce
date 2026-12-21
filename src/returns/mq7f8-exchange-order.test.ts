// FENCE1: a test marked skip sets up an exchange, or an item refund or return on an edited order (or an edit after one), which orders/fence.ts now refuses (409).
// They stay for the ledger lanes (B3 edits, B4 exchanges), which lift the fence. The refusals are tested in src/orders/fence.test.ts and fence-sequences.test.ts.
// What a return may draw from an exchange does not depend on the order the returns were made, received or refunded.
// B (10.00) x2 is bought (20.00 and 5.00 shipping) and exchanged up for A (20.00) x2; the 20.00 balance is paid and A x2 ships. Until B comes back the
// customer holds it for good, so at most 20.00 can go back; once B is back, all 40.00 paid for goods can. Each A then goes back on a plain return or is
// swapped for a new A that is returned in turn. Every step runs through the admin routes on orders made by the default checkout path.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

describe("an exchange's money goes to whichever return takes it first, in any order", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("f8order", { stockA: 400 }); });
  after(async () => { await w.done(); });

  async function createReturn(order: Json, lineItemId: string, exchange?: { variantId: string; quantity: number }[]) {
    return (await w.ok("POST", `/orders/${order.number}/returns/create`, {
      returnLineItems: [{ lineItemId, quantity: 1, returnReason: "OTHER" }], ...(exchange ? { exchangeLineItems: exchange } : {}),
    }, 201)).return as Json;
  }
  async function receiveAll(id: string) {
    const r = await w.ok("GET", `/returns/${id}`, undefined);
    const ret = (r.return ?? r) as Json;
    await w.ok("POST", `/returns/${id}/receive`, { expectedVersion: ret.version, returnLineItems: ret.returnLineItems.map((l: Json) => ({ returnLineItemId: l.id, quantity: l.quantity })) });
  }
  /** Asks for the whole refundable amount: answers what was paid, or 0 when refused. */
  async function refund(id: string) {
    const res = await w.admin("POST", `/returns/${id}/refund`, {});
    if (res.status === 201) return Number(res.json.refund.amountMinor);
    assert.equal(res.status, 409, JSON.stringify(res.json));
    return 0;
  }
  const addedBy = async (order: Json, retId: string) =>
    (await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2 and added_by_return_id = $3", [w.shop.orgId, order.id, retId])).rows[0].id as string;
  const ship = (order: Json, lineId: string, quantity: number) => w.ok("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: lineId, quantity }] }, 201);
  const sentToStripe = () => w.stripe.refundCalls.reduce((n, c) => n + Number(c.params.amount), 0);
  const refunded = async (order: Json) => Number((await w.t.pool.query("select refunded_minor from base.cm__orders where org_id = $1 and id = $2", [w.shop.orgId, order.id])).rows[0].refunded_minor);
  // This order's violations: those that name it (#N, "#N line ...") and those that name one of its lines by id ("order line <id>").
  const violations = async (order: Json) => {
    const { rows } = await w.t.pool.query("select id from base.cm__order_lines where order_id = $1", [order.id]);
    const lines = new Set(rows.map((r: { id: string }) => r.id));
    return formatViolations((await checkInvariants(w.t.pool)).filter((v) =>
      v.ref === `#${order.number}` || v.ref.startsWith(`#${order.number} `) || lines.has(v.ref.replace(/^order line /, ""))));
  };

  /** B x`n` bought, shipped and exchanged for A x`n`: the balance is paid and A ships. B is not back. */
  async function upgrade(n: number) {
    const order = await w.place([{ variant: w.shop.B, quantity: n }]);
    const { rows: [b] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const x = (await w.ok("POST", `/orders/${order.number}/returns/create`, {
      returnLineItems: [{ lineItemId: b.id, quantity: n, returnReason: "OTHER" }], exchangeLineItems: [{ variantId: w.shop.A.id, quantity: n }],
    }, 201)).return as Json;
    const s = (await w.ok("POST", `/returns/${x.id}/settle`, { mode: "payment_link" }, 201)).settlement as Json;
    assert.equal(s.amountMinor, String(1000 * n));
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", {
      id: s.stripeCheckoutSessionId, object: "checkout.session", payment_status: "paid", amount_total: 1000 * n, currency: "cad", payment_intent: `pi_f8_${x.id}`,
      metadata: { org_id: w.shop.orgId, order_id: order.id, return_id: x.id, return_settlement_id: s.id },
    }))).status, 200);
    const a = await addedBy(order, x.id);
    await ship(order, a, n);
    return { order, a, x };
  }

  test.skip("O2: two plain returns of A, the younger received and refunded first: 20.00 goes back once", async () => {
    const s0 = sentToStripe();
    const { order, a } = await upgrade(2);
    const r1 = await createReturn(order, a);
    const r2 = await createReturn(order, a);
    await receiveAll(r2.id);
    assert.equal(await refund(r2.id), 2000);
    await receiveAll(r1.id);
    const detail = await w.ok("GET", `/returns/${r1.id}`, undefined);
    assert.equal(String(detail.refund.refundableMinor), "0", JSON.stringify(detail.refund));
    assert.equal(await refund(r1.id), 0);
    assert.equal(sentToStripe() - s0, 2000, "B x2 never came back: only the 20.00 paid for A goes out");
    assert.equal(await refunded(order), 2000);
    assert.equal(await violations(order), "");
  });

  test.skip("O3: an A swapped for a new A, and a plain return of the other A refunded first: the new A's return finds nothing left", async () => {
    const s0 = sentToStripe();
    const { order, a } = await upgrade(2);
    const swap = await createReturn(order, a, [{ variantId: w.shop.A.id, quantity: 1 }]);
    const plain = await createReturn(order, a);
    await receiveAll(plain.id);
    assert.equal(await refund(plain.id), 2000);
    await receiveAll(swap.id);
    const fresh = await addedBy(order, swap.id);
    await ship(order, fresh, 1);
    const back = await createReturn(order, fresh);
    await receiveAll(back.id);
    assert.equal(await refund(back.id), 0);
    assert.equal(sentToStripe() - s0, 2000);
    assert.equal(await violations(order), "");
  });

  test.skip("N1: both A swapped for new A; the younger swap's new A is refunded first, then the older's: 20.00 goes back once", async () => {
    const s0 = sentToStripe();
    const { order, a } = await upgrade(2);
    const older = await createReturn(order, a, [{ variantId: w.shop.A.id, quantity: 1 }]);
    const younger = await createReturn(order, a, [{ variantId: w.shop.A.id, quantity: 1 }]);
    const paid: number[] = [];
    for (const swap of [younger, older]) {
      await receiveAll(swap.id);
      const fresh = await addedBy(order, swap.id);
      await ship(order, fresh, 1);
      const back = await createReturn(order, fresh);
      await receiveAll(back.id);
      paid.push(await refund(back.id));
    }
    assert.deepEqual(paid, [2000, 0]);
    assert.equal(sentToStripe() - s0, 2000);
    assert.equal(await violations(order), "");
  });

  for (const first of ["older", "younger"] as const) {
    test.skip(`N2: both swaps and both new A returns received before any refund; the ${first} chain asks first: one pays 20.00, the other nothing`, async () => {
      const s0 = sentToStripe();
      const { order, a } = await upgrade(2);
      const swaps = [await createReturn(order, a, [{ variantId: w.shop.A.id, quantity: 1 }]), await createReturn(order, a, [{ variantId: w.shop.A.id, quantity: 1 }])];
      const backs: Json[] = [];
      for (const swap of swaps) {
        await receiveAll(swap.id);
        const fresh = await addedBy(order, swap.id);
        await ship(order, fresh, 1);
        const back = await createReturn(order, fresh);
        await receiveAll(back.id);
        backs.push(back);
      }
      const ordered = first === "older" ? backs : [...backs].reverse();
      assert.deepEqual([await refund(ordered[0].id), await refund(ordered[1].id)], [2000, 0]);
      assert.equal(sentToStripe() - s0, 2000);
      assert.equal(await violations(order), "");
    });
  }

  for (const [first, bBack] of [["edit", false], ["return", false], ["edit", true]] as const) {
    test.skip(`an edit takes one unshipped A off and the other A is returned, the ${first} first${bBack ? ", B back" : ""}: the money for goods back goes out once`, async () => {
      const s0 = sentToStripe();
      const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
      const { rows: [b] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
      await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
      const x = (await w.ok("POST", `/orders/${order.number}/returns/create`, {
        returnLineItems: [{ lineItemId: b.id, quantity: 2, returnReason: "OTHER" }], exchangeLineItems: [{ variantId: w.shop.A.id, quantity: 2 }],
      }, 201)).return as Json;
      const s = (await w.ok("POST", `/returns/${x.id}/settle`, { mode: "payment_link" }, 201)).settlement as Json;
      assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", {
        id: s.stripeCheckoutSessionId, object: "checkout.session", payment_status: "paid", amount_total: 2000, currency: "cad", payment_intent: `pi_f8e_${x.id}`,
        metadata: { org_id: w.shop.orgId, order_id: order.id, return_id: x.id, return_settlement_id: s.id },
      }))).status, 200);
      if (bBack) await receiveAll(x.id);
      const a = await addedBy(order, x.id);
      let paid = 0;
      const cut = async () => {
        const session = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "owner" }, 201)).calculatedOrder as Json;
        await w.ok("PUT", `/edit-sessions/${session.id}/line-items/${a}/quantity`, { quantity: 1 });
        const done = await w.ok("POST", `/edit-sessions/${session.id}/commit`, {}, 201);
        const offered = Number(done.refundOffer?.amountMinor ?? 0);
        if (offered > 0) {
          const res = await w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor: offered, reason: "the edit took an A off" });
          assert.equal(res.status, 201, JSON.stringify(res.json));
          paid += offered;
        }
      };
      if (first === "edit") await cut();
      await ship(order, a, 1);
      const back = await createReturn(order, a);
      await receiveAll(back.id);
      paid += await refund(back.id);
      if (first === "return") await cut();
      const fair = bBack ? 4000 : 2000;
      assert.equal(paid, fair);
      assert.equal(sentToStripe() - s0, fair);
      assert.equal(await violations(order), "");
    });
  }

  // The property: every way of interleaving the steps of the returns on one exchange pays back no more than the money for goods that came back, and
  // (once every item is back and every return has been asked again) exactly that much, so no order leaves a return stuck.
  type Kind = "plain" | "swap" | "late";
  /** The steps of one return, in their own order. A plain return is received, then refunded; a swap is received, its new A ships and comes back on
   * a return of its own, which is then refunded. `late` is B arriving on the exchange itself. */
  function stepsOf(kind: Kind): string[] {
    if (kind === "plain") return ["receive", "refund"];
    if (kind === "swap") return ["receive", "ship+return", "receive back", "refund back"];
    return ["receive"];
  }
  function interleavings(lengths: number[]): number[][] {
    const out: number[][] = [];
    const left = [...lengths];
    const walk = (seq: number[]) => {
      if (left.every((n) => n === 0)) { out.push([...seq]); return; }
      for (let i = 0; i < left.length; i++) if (left[i] > 0) { left[i]--; seq.push(i); walk(seq); seq.pop(); left[i]++; }
    };
    walk([]);
    return out;
  }
  /** A fixed, seeded choice of `n` of `all`, so a failing interleaving can be run again. */
  function sample<T>(all: T[], n: number, seed: number): T[] {
    if (all.length <= n) return all;
    let s = seed;
    const next = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
    const copy = [...all];
    for (let i = copy.length - 1; i > 0; i--) { const j = Math.floor(next() * (i + 1)); [copy[i], copy[j]] = [copy[j], copy[i]]; }
    return copy.slice(0, n);
  }
  const PER = Number(process.env.EXCHANGE_ORDER_PERMUTATIONS ?? 6);
  const configs: { units: number; kinds: Kind[] }[] = [
    { units: 2, kinds: ["plain", "plain"] },
    { units: 2, kinds: ["plain", "swap"] },
    { units: 2, kinds: ["swap", "swap"] },
    { units: 2, kinds: ["plain", "plain", "late"] },
    { units: 2, kinds: ["plain", "swap", "late"] },
    { units: 3, kinds: ["plain", "plain", "swap"] },
    { units: 3, kinds: ["plain", "swap", "swap"] },
  ];
  for (const { units, kinds } of configs) {
    test.skip(`property: ${units} A over ${kinds.join(" + ")}, in ${PER} orders of their steps`, async () => {
      const orders = sample(interleavings(kinds.map((k) => stepsOf(k).length)), PER, units * 31 + kinds.length);
      for (const sequence of orders) {
        const s0 = sentToStripe();
        const { order, a, x } = await upgrade(units);
        const rets = [];
        for (const kind of kinds) rets.push(kind === "late" ? { kind, id: x.id as string, back: null as string | null } : { kind, id: (await createReturn(order, a, kind === "swap" ? [{ variantId: w.shop.A.id, quantity: 1 }] : undefined)).id as string, back: null as string | null });
        const done = kinds.map(() => 0);
        const trace: string[] = [];
        let paid = 0;
        for (const i of sequence) {
          const r = rets[i];
          const step = stepsOf(r.kind)[done[i]++];
          if (step === "receive") await receiveAll(r.id);
          else if (step === "refund") paid += await refund(r.id);
          else if (step === "ship+return") {
            const fresh = await addedBy(order, r.id);
            await ship(order, fresh, 1);
            r.back = (await createReturn(order, fresh)).id as string;
          } else if (step === "receive back") await receiveAll(r.back!);
          else if (step === "refund back") paid += await refund(r.back!);
          trace.push(`${r.kind}${i} ${step}`);
        }
        // Everything is back where it will come back; ask every return once more, as a person finishing the order would.
        for (const r of rets) if (r.kind !== "late") paid += await refund(r.back ?? r.id);
        const bBack = kinds.includes("late");
        // What was paid for goods that came back: A's balance always; B's 10.00 a unit once B is back. Shipping and anything still held stay.
        const fair = 1000 * units + (bBack ? 1000 * units : 0) - (units - kinds.filter((k) => k !== "late").length) * (bBack ? 2000 : 1000);
        const label = `${trace.join(", ")}`;
        assert.equal(sentToStripe() - s0, paid, label);
        assert.equal(paid, fair, `paid ${paid}, fair ${fair}: ${label}`);
        assert.equal(await violations(order), "", label);
      }
    });
  }
});
