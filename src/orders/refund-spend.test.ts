// Every path that spends an order's money serialises on the order's lock, and each event takes its place in the order's money timeline under that
// lock (VTAXCALC4 P2, TAXCALC6). A refund may take what the order received less earlier refunds, as Shopify allows. A person's refund, or one made
// in Stripe's dashboard, that takes credit an edit spent on items the order keeps books no debt and flags the order with the amount and who made
// it, and so does a Base refund asked after the spend. Only a late Base refund (Base was asked for credit the order had, an edit spent it before
// the refund was recorded) is owed for that credit, with a flag, whatever lines it names.
// The reviewers' case: B at 1130, an edit removes two (a 2260 credit), and an edit spends it on A (2260). Never "refund held, owed 0, no flag".
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { chargeObject, deliver, stripeEvent } from "../checkout/test-support.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { baseGovernance } from "../governance/base.ts";
import { FakeBase } from "../governance/fake-base.ts";
import { baseRefundAskSeq } from "./money-clock.ts";
import { insertRequest } from "../governance/ledger.ts";
import { ADMIN_TOKEN } from "./test-support.ts";
import { orderWorld, type OrderWorld } from "./test-support.ts";

describe("money spent by edits and refunds of one order", () => {
  let w: OrderWorld;
  before(async () => {
    w = await orderWorld("spend", { stockA: 500 });
    await w.t.pool.query("update base.cm__shops set tax_mode='stripe_tax', flat_shipping_minor=0 where org_id=$1", [w.shop.orgId]);
    w.stripe.taxRateBps = 1300;
  });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  /** Three units of B, two removed by a committed edit: 3390 paid, a 2260 credit. */
  async function withCredit() {
    const order = await w.place([{ variant: w.shop.B, quantity: 3 }], { tax: 390, shippingTax: 0 });
    const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
    const { calculatedOrder: removal } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
    await w.ok("PUT", `/edit-sessions/${removal.id}/line-items/${line.id}/quantity`, { quantity: 1 });
    assert.equal((await w.ok("POST", `/edit-sessions/${removal.id}/commit`, {}, 201)).refundOffer.amountMinor, "2260");
    return { order, lineId: line.id as string };
  }

  /** An edit session that adds A for 2260, staged and not committed. */
  async function stageAddition(orderId: string) {
    const { calculatedOrder: session } = await w.ok("POST", `/orders/${orderId}/edit-sessions`, {}, 201);
    const { addedLineId } = await w.ok("POST", `/edit-sessions/${session.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    return { commit: () => w.admin("POST", `/edit-sessions/${session.id}/commit`, { collectBalance: "payment_link" }), addedLineId: addedLineId as string };
  }

  /** What Commerce stores when Base answers that it ran a refund (governance/base.ts submit). Stripe has not reported it yet: only the reservation knows. */
  /** Where Base is asked now among the order's money writes, as the Base adapter takes it before it calls Base (money-clock.ts baseRefundAskSeq). */
  const askNow = (orderId: string) => baseRefundAskSeq(w.t.db, w.shop.orgId, { idOrNumber: orderId });
  const baseRefund = (orderId: string, amountMinor: number, extra: Record<string, unknown> = {}, askedSeq?: bigint | null) => insertRequest(w.t.db, "base", {
    orgId: w.shop.orgId, action: "cm.payment.refund", params: { idOrNumber: orderId, amountMinor, ...extra }, paramsSha256: crypto.randomUUID(),
    movesMoney: true, level: 1, requester: { kind: "person", role: "owner", display: "Owner", orgId: w.shop.orgId, id: crypto.randomUUID() },
    idempotencyKey: crypto.randomUUID(), status: "executed", executor: "base", approval: "policy", baseRequestId: `breq_${crypto.randomUUID()}`, reason: "Edit credit", now: new Date(),
    ...(askedSeq ? { askedSeq } : {}),
  });
  /** The newest refund request on the order: what the Base route stored. */
  const lastRequest = async (orderId: string) => (await w.t.pool.query("select id from base.cm__gov_requests where org_id=$1 and action='cm.payment.refund' and params->>'idOrNumber'=$2 order by id desc limit 1",
    [w.shop.orgId, orderId])).rows[0].id as string;

  const state = async (orderId: string) => {
    const { order } = await w.ok("GET", `/orders/${orderId}`, undefined);
    return { owed: BigInt(order.amountOwedMinor), attention: order.attentionReason as string | null };
  };

  /** n units of B; `split`: the swap of two B for A is one edit, or a removal (2260 credit) then an addition, as a staged second edit. */
  async function swapped(n: number, split: "one" | "two") {
    const order = await w.place([{ variant: w.shop.B, quantity: n }], { tax: 130 * n, shippingTax: 0 });
    const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
    const { calculatedOrder: session } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
    await w.ok("PUT", `/edit-sessions/${session.id}/line-items/${line.id}/quantity`, { quantity: n - 2 });
    if (split === "two") {
      await w.ok("POST", `/edit-sessions/${session.id}/commit`, {}, 201);
      return { order, lineId: line.id as string, ...(await stageAddition(order.id)) };
    }
    const { addedLineId } = await w.ok("POST", `/edit-sessions/${session.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    return { order, lineId: line.id as string, addedLineId: addedLineId as string, commit: () => w.admin("POST", `/edit-sessions/${session.id}/commit`, { collectBalance: "payment_link" }) };
  }

  const refund = (orderId: string, amountMinor: number, reason: string, extra: Record<string, unknown> = {}) => w.admin("POST", `/orders/${orderId}/refunds`, { amountMinor, reason, ...extra });

  /** The real refund route with Base deciding (FakeBase). `slow`: Base holds its reply for three seconds. */
  async function withBase<T>(run: (ask: (orderId: string, amountMinor: number, extra?: Record<string, unknown>) => Response | Promise<Response>, fake: FakeBase) => Promise<T>) {
    const fake = await new FakeBase().start();
    try {
      fake.setRule(w.shop.orgId, "cm.payment.refund", { level: 2 });
      const base = w.adminWith(baseGovernance(w.t.db, { url: fake.url, key: fake.agentKey, timeoutMs: 10_000 }));
      return await run((orderId, amountMinor, extra = {}) => base.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${orderId}/refunds`, {
        method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
        body: JSON.stringify({ amountMinor, reason: "Edit credit", ...extra }) }), fake);
    } finally {
      await fake.stop();
    }
  }

  test("an unedited order takes a goodwill refund with no flag", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 3 }], { tax: 390, shippingTax: 0 });
    assert.equal((await refund(order.id, 3390, "Goodwill")).status, 201);
    assert.deepEqual(await state(order.id), { owed: 0n, attention: null });
  });

  test("a person's refund of credit an edit spent on A is accepted: nothing is owed, and the order is flagged with the amount and who made it", async () => {
    const { order } = await withCredit();
    assert.equal((await (await stageAddition(order.id)).commit()).json.balance.kind, "settled");
    const made = await refund(order.id, 2260, "Edit credit");
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const after = await state(order.id);
    assert.equal(after.owed, 0n);
    assert.match(after.attention ?? "", /Refund [0-9a-f-]{36} by test owner \([0-9a-f-]{36}\) of CAD 2260 \(minor units\): refund exceeds what edits left: 1130\./);
  });

  test("removing A gives its credit back: the 2260 is refunded with no flag", async () => {
    const { order } = await withCredit();
    const { commit, addedLineId } = await stageAddition(order.id);
    assert.equal((await commit()).status, 201);
    const { calculatedOrder: removal } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
    await w.ok("PUT", `/edit-sessions/${removal.id}/line-items/${addedLineId}/quantity`, { quantity: 0 });
    await w.ok("POST", `/edit-sessions/${removal.id}/commit`, {}, 201);
    assert.equal((await refund(order.id, 2260, "Edit credit")).status, 201);
    assert.deepEqual(await state(order.id), { owed: 0n, attention: null });
  });

  test("returning A, which the credit paid for, refunds 2260 and gives the credit back: a goodwill refund on the B that is left is not flagged", { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses a return on an edited order; PR #39 expects the return to go through. Open question in TAXREC1 REPORT.md" }, async () => {
    const { order } = await withCredit();
    const { commit, addedLineId } = await stageAddition(order.id);
    assert.equal((await commit()).status, 201);
    const { return: ret } = await w.ok("POST", `/orders/${order.id}/returns`, { returnLineItems: [{ lineItemId: addedLineId, quantity: 1 }] }, 201);
    const { return: approved } = await w.ok("POST", `/returns/${ret.id}/approve`, {});
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: approved.version, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
    assert.equal((await w.ok("POST", `/returns/${ret.id}/refund`, {}, 201)).refund.amountMinor, 2260);
    assert.equal((await refund(order.id, 500, "Goodwill: late delivery")).status, 201);
    assert.deepEqual(await state(order.id), { owed: 0n, attention: null });
  });

  for (const n of [3, 4]) for (const split of ["one", "two"] as const) {
    test(`the flag does not depend on how the edits were split: ${n} x B, the swap in ${split} edit(s)`, async () => {
      // Goodwill within what edits left: no flag.
      const goodwill = await swapped(n, split);
      assert.equal((await goodwill.commit()).json.balance.kind, "settled");
      assert.equal((await refund(goodwill.order.id, 500, "Goodwill")).status, 201);
      assert.deepEqual(await state(goodwill.order.id), { owed: 0n, attention: null });
      // Everything received, items kept: accepted, nothing owed, flagged for the 2260 that A took of the credit.
      const all = await swapped(n, split);
      assert.equal((await all.commit()).json.balance.kind, "settled");
      assert.equal((await refund(all.order.id, 1130 * n, "Refund the order")).status, 201);
      const after = await state(all.order.id);
      assert.equal(after.owed, 0n);
      assert.match(after.attention ?? "", /refund exceeds what edits left: 2260\./);
    });
  }

  test("a refund that names the added line is that item's refund: no flag", { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses an item refund on an edited order; PR #39 expects the item refund to go through. Open question in TAXREC1 REPORT.md" }, async () => {
    const { order } = await withCredit();
    const { commit, addedLineId } = await stageAddition(order.id);
    assert.equal((await commit()).json.balance.kind, "settled");
    const made = await refund(order.id, 2260, "A arrived damaged", { refundLineItems: [{ lineItemId: addedLineId, quantity: 1 }] });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    assert.deepEqual(await state(order.id), { owed: 0n, attention: null });
    const again = await refund(order.id, 100, "A again", { refundLineItems: [{ lineItemId: addedLineId, quantity: 1 }] });
    assert.equal(again.status, 409, "its one unit was named by the first refund");
    assert.match(again.json.error, /0 unit\(s\) left to refund, not 1/);
  });

  test("named lines are checked as strictly as the cap: on the order, units left, and what they are worth", { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses an item refund on an edited order; PR #39 expects each named line to be checked on its own (not on order, units left, worth). Open question in TAXREC1 REPORT.md" }, async () => {
    const { order, lineId } = await withCredit();
    assert.equal((await (await stageAddition(order.id)).commit()).json.balance.kind, "settled");
    const other = await w.place([{ variant: w.shop.B, quantity: 1 }], { tax: 130, shippingTax: 0 });
    const { rows: [foreign] } = await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, other.id]);
    const cases: [string, Record<string, unknown>, RegExp][] = [
      ["a line of another order", { refundLineItems: [{ lineItemId: foreign.id, quantity: 1 }] }, /is not on order/],
      ["a line id no order has", { refundLineItems: [{ lineItemId: crypto.randomUUID(), quantity: 1 }] }, /is not on order/],
      ["more units than the line has left", { refundLineItems: [{ lineItemId: lineId, quantity: 2 }] }, /1 unit\(s\) left to refund, not 2/],
      ["more money than the units are worth", { refundLineItems: [{ lineItemId: lineId, quantity: 1 }] }, /worth CAD 1130 \(minor units\), not 2260/],
    ];
    for (const [name, extra, error] of cases) {
      const r = await refund(order.id, 2260, "Named", extra);
      assert.equal(r.status, 409, `${name}: ${JSON.stringify(r.json)}`);
      assert.match(r.json.error, error, name);
    }
    assert.deepEqual(await state(order.id), { owed: 0n, attention: null });
  });

  /** Returns one unit of the order's B and refunds it (1130). */
  async function returnOneB(orderId: string, lineId: string) {
    const { return: ret } = await w.ok("POST", `/orders/${orderId}/returns`, { returnLineItems: [{ lineItemId: lineId, quantity: 1 }] }, 201);
    const { return: approved } = await w.ok("POST", `/returns/${ret.id}/approve`, {});
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: approved.version, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
    assert.equal((await w.ok("POST", `/returns/${ret.id}/refund`, {}, 201)).refund.amountMinor, 1130);
  }

  test("the flag counts a refunded return: what is left unspent after it, not before", { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses an edit on an order with a live return; PR #39 expects the edit to go through. Open question in TAXREC1 REPORT.md" }, async () => {
    // 4 x B paid 4520; one B returned and refunded (1130); an edit removes two B (2260 credit) and spends it on A. One B is left, paid by 1130.
    const order = await w.place([{ variant: w.shop.B, quantity: 4 }], { tax: 520, shippingTax: 0 });
    const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
    await returnOneB(order.id, line.id);
    const { calculatedOrder: removal } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
    await w.ok("PUT", `/edit-sessions/${removal.id}/line-items/${line.id}/quantity`, { quantity: 2 });
    assert.equal((await w.ok("POST", `/edit-sessions/${removal.id}/commit`, {}, 201)).refundOffer.amountMinor, "2260");
    assert.equal((await (await stageAddition(order.id)).commit()).json.balance.kind, "settled");
    assert.equal((await refund(order.id, 1130, "Goodwill")).status, 201);
    assert.deepEqual(await state(order.id), { owed: 0n, attention: null });
    assert.equal((await refund(order.id, 870, "More goodwill")).status, 201);
    assert.match((await state(order.id)).attention ?? "", /refund exceeds what edits left: 870\./);
  });

  test("a late Base refund that equals everything left still took a spent credit: owed, with a flag", { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses an edit on an order with a live return; PR #39 expects the edit to go through. Open question in TAXREC1 REPORT.md" }, async () => {
    // 2 x B paid 2260; one B returned and refunded; an edit removes the other (1130 credit), and another spends it on a new B (1130).
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }], { tax: 260, shippingTax: 0 });
    const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
    await returnOneB(order.id, line.id);
    const { calculatedOrder: removal } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
    await w.ok("PUT", `/edit-sessions/${removal.id}/line-items/${line.id}/quantity`, { quantity: 1 });
    assert.equal((await w.ok("POST", `/edit-sessions/${removal.id}/commit`, {}, 201)).refundOffer.amountMinor, "1130");
    // Base is asked here, while the order holds the 1130 credit; the refund is recorded after the next edit spent it.
    const asked = await askNow(order.id);
    const { calculatedOrder: add } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
    await w.ok("POST", `/edit-sessions/${add.id}/variants`, { variantId: w.shop.B.id, quantity: 1, allowDuplicates: true }, 201);
    assert.equal((await w.admin("POST", `/edit-sessions/${add.id}/commit`, { collectBalance: "payment_link" })).json.balance.kind, "settled");
    const request = await baseRefund(order.id, 1130, {}, asked);
    const after = await state(order.id);
    assert.equal(after.owed, 1130n);
    assert.match(after.attention ?? "", new RegExp(`Base refund request ${request.id} .*1130 is owed`));
  });

  test("a late Base refund is owed whatever lines it names; lines the order cannot refund are flagged as well", async () => {
    const { order, lineId } = await withCredit();
    const asked = await askNow(order.id);
    assert.equal((await (await stageAddition(order.id)).commit()).json.balance.kind, "settled");
    const named = await baseRefund(order.id, 2260, { lineItems: [{ lineItemId: crypto.randomUUID(), quantity: 1 }] }, asked);
    const after = await state(order.id);
    assert.equal(after.owed, 2260n, "Base was asked for the 2260 credit, and A spent it before the refund was recorded");
    assert.match(after.attention ?? "", new RegExp(`Base refund request ${named.id} names lines this order cannot refund`));
    assert.match(after.attention ?? "", new RegExp(`Base refund request ${named.id} .*2260 is owed`));
    const { order: second } = await withCredit();
    assert.equal((await (await stageAddition(second.id)).commit()).json.balance.kind, "settled");
    const { rows: [b] } = await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2 and added_by_edit_id is null", [w.shop.orgId, second.id]);
    const valid = await baseRefund(second.id, 1130, { lineItems: [{ lineItemId: b.id, quantity: 1 }] });
    assert.deepEqual(await state(second.id), { owed: 0n, attention: null }, `${valid.id}: B's own price, named, takes nothing an edit spent`);
    void lineId;
  });

  test("a cancelled order keeps nothing an edit added, so what it spent can be refunded with no flag", async () => {
    const { order } = await withCredit();
    assert.equal((await (await stageAddition(order.id)).commit()).json.balance.kind, "settled");
    await w.ok("POST", `/orders/${order.id}/cancel`, { reason: "customer", restock: true, by: "Owner" });
    assert.equal((await refund(order.id, 2260, "Cancelled")).status, 201);
    assert.deepEqual(await state(order.id), { owed: 0n, attention: null });
  });

  test("a refund made in Stripe's dashboard after the edit spent the credit books no debt and is flagged, as a person's refund is", async () => {
    const { order } = await withCredit();
    assert.equal((await (await stageAddition(order.id)).commit()).json.balance.kind, "settled");
    const id = `re_dashboard_${crypto.randomUUID().slice(0, 8)}`;
    // Stripe's time is before the edit; the refund is booked after it, under the order's lock, and that is its place.
    const event = stripeEvent("charge.refunded", chargeObject({ paymentIntent: order.stripePaymentIntentId!, orgId: w.shop.orgId, amountRefunded: 2260,
      refunds: [{ id, amount: 2260, reason: "requested_by_customer", created: 1_700_000_000, metadata: {} }] }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const after = await state(order.id);
    assert.equal(after.owed, 0n);
    assert.match(after.attention ?? "", new RegExp(`Stripe refund ${id}, made outside Commerce, of CAD 2260 \\(minor units\\): refund exceeds what edits left: 1130`));
  });

  test("through the real refund route in Base mode: Base's reply is held while the edit spends the credit, then the credit it was asked against is owed, with a flag", async () => {
    await withBase(async (ask, fake) => {
      for (const [n, owed] of [[3, 2260n], [4, 2260n]] as const) {
        const { order, commit } = await swapped(n, "two");
        fake.mode = "slow";
        const asked = ask(order.id, 2260);
        while (!fake.calls.includes("POST /requests")) await new Promise((r) => setTimeout(r, 5));
        const committed = await commit();
        assert.deepEqual([committed.status, committed.json.balance?.kind], [201, "settled"], "the refund has not been recorded yet: the edit spends the credit");
        const answered = await asked;
        fake.mode = "ok";
        assert.equal((await answered.json() as { error: string }).error, "executed_by_base", "Base ran the refund; Commerce recorded it");
        const after = await state(order.id);
        assert.equal(after.owed, owed, `${n} x B: Base was asked for the 2260 credit, and A spent it before the refund was recorded`);
        assert.match(after.attention ?? "", /Base refund request .* took credit that edits spent .*: 2260 is owed/);
        fake.calls.length = 0;
      }
      // The check before Base is asked: a line not on the order is refused there.
      const { order } = await swapped(3, "two");
      const posts = fake.calls.filter((call) => call === "POST /requests").length;
      const named = await ask(order.id, 1130, { refundLineItems: [{ lineItemId: crypto.randomUUID(), quantity: 1 }] });
      assert.equal(named.status, 409, "the check refuses before Base is asked");
      assert.equal(fake.calls.filter((call) => call === "POST /requests").length, posts);
    });
  });

  test("a Base refund asked after the edit spent the credit books nothing owed: what it took beyond the room is flagged with the amount and who asked", async () => {
    const { order } = await withCredit();
    assert.equal((await (await stageAddition(order.id)).commit()).json.balance.kind, "settled");
    const request = await baseRefund(order.id, 2260);
    const after = await state(order.id);
    assert.equal(after.owed, 0n, "1130 of the refund was B's own price; the other 1130 paid for A, and Base was asked after A spent it");
    assert.match(after.attention ?? "", new RegExp(`Base refund request ${request.id} by Owner \\([0-9a-f-]{36}\\) of CAD 2260 \\(minor units\\): refund exceeds what edits left: 1130\\..*nothing is booked as owed`));
  });

  test("through the real refund route in Base mode, asked after the edit spent the credit: nothing is owed, the flag names the amount and who asked, and the next payment link asks only for the next edit (N1, A1)", async () => {
    await withBase(async (ask) => {
      for (const [amount, beyond] of [[2260, 1130], [1130, 0], [3390, 2260]] as const) {
        const { order, lineId } = await withCredit();
        assert.equal((await (await stageAddition(order.id)).commit()).json.balance.kind, "settled");
        const answered = await ask(order.id, amount);
        assert.equal((await answered.json() as { error: string }).error, "executed_by_base", "Base ran the refund; Commerce recorded it");
        const request = await lastRequest(order.id);
        const after = await state(order.id);
        assert.equal(after.owed, 0n, `Base refund of ${amount} asked after the spend`);
        if (beyond) assert.match(after.attention ?? "", new RegExp(`Base refund request ${request} by test owner \\([0-9a-f-]{36}\\) of CAD ${amount} \\(minor units\\): refund exceeds what edits left: ${beyond}\\..*nothing is booked as owed`));
        else assert.equal(after.attention, null, `${amount} is within what the edits left`);
        if (amount !== 2260) continue;
        // A1: the next edit adds one B (1130); its payment link asks for that alone, not for the refund too.
        const { calculatedOrder: more } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
        await w.ok("PUT", `/edit-sessions/${more.id}/line-items/${lineId}/quantity`, { quantity: 2 });
        const committed = await w.admin("POST", `/edit-sessions/${more.id}/commit`, { collectBalance: "payment_link" });
        assert.deepEqual([committed.status, committed.json.balance], [201, { kind: "owed", amountMinor: "1130" }]);
        const link = [...w.stripe.sessions.values()].at(-1)!.params as { line_items?: { price_data?: { unit_amount?: number } }[] };
        assert.deepEqual(link.line_items?.map((l) => l.price_data?.unit_amount), [1130]);
      }
    });
  });

  test("the same through the order edit API (VTAX4 B3, sequential): a Base refund of the spent credit asked after the edits books nothing owed", async () => {
    await withBase(async (ask) => {
      const order = await w.place([{ variant: w.shop.B, quantity: 3 }], { tax: 390, shippingTax: 0 });
      const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
      await w.ok("POST", `/orders/${order.id}/edits`, { by: "staff", changes: [{ op: "set_quantity", lineId: line.id, quantity: 1 }] }, 201);
      await w.ok("POST", `/orders/${order.id}/edits`, { by: "staff", changes: [{ op: "add", variantId: w.shop.A.id, quantity: 1 }] }, 201);
      assert.equal((await state(order.id)).owed, 0n, "the credit paid for A");
      assert.equal((await (await ask(order.id, 2260)).json() as { error: string }).error, "executed_by_base");
      const after = await state(order.id);
      assert.equal(after.owed, 0n);
      assert.match(after.attention ?? "", /refund exceeds what edits left: 1130\..*nothing is booked as owed/);
    });
  });

  test("a Base refund asked while an edit holds the order's lock is asked after the edit, however long the edit holds it before it is stamped", async () => {
    // The coordinator's ruling: the database lock order decides. The edit has the lock; Base is asked and answers while the edit is still inside its
    // locked section; the refund is recorded when the edit lets go. The edit read the credit and spent it first, so nothing is owed and the order is
    // flagged, however late in its section the edit mints its id. The edit's own session row, which it locks right after the order, is held by
    // another connection, so the edit stays inside its section, before its id exists, for as long as the test likes.
    await withBase(async (ask, fake) => {
      const { order } = await withCredit();
      const { commit } = await stageAddition(order.id);
      const { rows: [session] } = await w.t.pool.query("select id from base.cm__order_edit_sessions where org_id=$1 and order_id=$2 and status='open'", [w.shop.orgId, order.id]);
      const holder = await w.t.pool.connect();
      try {
        await holder.query("begin");
        await holder.query("select 1 from base.cm__order_edit_sessions where id = $1 for update", [session.id]);
        const editing = commit();
        let locked = false;
        for (let i = 0; i < 600 && !locked; i++) {
          const probe = await w.t.pool.connect();
          try { await probe.query("select 1 from base.cm__orders where id = $1 for update nowait", [order.id]); } catch { locked = true; } finally { probe.release(); }
          if (!locked) await new Promise((r) => setTimeout(r, 5));
        }
        assert.ok(locked, "the edit holds the order's lock");
        await new Promise((r) => setTimeout(r, 150));
        // The ask takes its place among the order's writes under the order's lock (db/0732 asked_seq), so it waits for the edit: Base is not called
        // while the edit holds the lock, and the ask is numbered after it.
        const asked = ask(order.id, 2260);
        await new Promise((r) => setTimeout(r, 150));
        assert.ok(!fake.calls.includes("POST /requests"), "Base is not asked while the edit holds the order's lock");
        await holder.query("commit");
        const committed = await editing;
        assert.deepEqual([committed.status, committed.json.balance?.kind], [201, "settled"]);
        assert.equal((await (await asked).json() as { error: string }).error, "executed_by_base");
      } finally {
        holder.release();
      }
      const after = await state(order.id);
      assert.equal(after.owed, 0n, "the ask came after the edit took the lock: the edit spent the credit first, and none of it is owed");
      assert.match(after.attention ?? "", /Base refund request .* by test owner .*refund exceeds what edits left: 1130\..*nothing is booked as owed/);
    });
  });

  test("credit that another refund settled between Base's ask and the record is not owed: no edit spent it", async () => {
    const { order } = await withCredit();
    const asked = await askNow(order.id);
    const first = await baseRefund(order.id, 2260, {}, asked);
    const second = await baseRefund(order.id, 2260, {}, asked);
    const after = await state(order.id);
    assert.equal(after.owed, 0n, "both were asked against the same 2260 credit; the first settled it, and no edit spent anything");
    assert.doesNotMatch(after.attention ?? "", new RegExp(first.id));
    assert.match(after.attention ?? "", new RegExp(`Base refund request ${second.id} by Owner .*refund exceeds what edits left: 1130\\..*nothing is booked as owed`));
  });

  test("a lined refund of the added A, then a Base goodwill of 500 asked after: nothing is owed", { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses an item refund on an edited order; PR #39 expects the item refund to go through. Open question in TAXREC1 REPORT.md" }, async () => {
    const { order } = await withCredit();
    const { commit, addedLineId } = await stageAddition(order.id);
    assert.equal((await commit()).json.balance.kind, "settled");
    assert.equal((await refund(order.id, 2260, "Refund A", { refundLineItems: [{ lineItemId: addedLineId, quantity: 1 }] })).status, 201);
    await baseRefund(order.id, 500);
    assert.equal((await state(order.id)).owed, 0n);
  });

  test("a person's refund and an edit spending the credit, both waiting for the order, twenty times: the edit goes first, and the refund is placed after it", async () => {
    // 4 x B, credit 2260. A transaction holds the order's lock; the edit's commit and then a goodwill refund of 500 queue behind it. The edit
    // wins the lock first, so it spends the credit, and the refund takes 500 of the paid money no edit spent: nothing owed, no flag. That is
    // the result of the two run one after the other, whatever time each transaction began.
    const waiters = async () => (await w.t.pool.query("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rows[0].n as number;
    const until = async (n: number) => { for (let i = 0; i < 600 && (await waiters()) < n; i++) await new Promise((r) => setTimeout(r, 5)); return waiters(); };
    for (let run = 0; run < 20; run++) {
      const { order, commit } = await swapped(4, "two");
      const holder = await w.t.pool.connect();
      try {
        await holder.query("begin");
        await holder.query("select 1 from base.cm__orders where id = $1 for update", [order.id]);
        const editing = commit();
        assert.equal(await until(1), 1, `run ${run}: the edit waits for the order`);
        const refunding = refund(order.id, 500, "Goodwill: late delivery");
        assert.equal(await until(2), 2, `run ${run}: the refund waits behind it`);
        await holder.query("commit");
        const [e, r] = await Promise.all([editing, refunding]);
        assert.deepEqual([e.status, e.json.balance?.kind, r.status], [201, "settled", 201], `run ${run}`);
      } finally {
        holder.release();
      }
      assert.deepEqual(await state(order.id), { owed: 0n, attention: null }, `run ${run}`);
    }
  });

  test("a return's refund that a full refund overtakes is refused with 409, not an internal error", async () => {
    const statuses = new Set<string>();
    for (let run = 0; run < 6; run++) {
      const order = await w.place([{ variant: w.shop.B, quantity: 3 }], { tax: 390, shippingTax: 0 });
      const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
      const { return: ret } = await w.ok("POST", `/orders/${order.id}/returns`, { returnLineItems: [{ lineItemId: line.id, quantity: 1 }] }, 201);
      const { return: approved } = await w.ok("POST", `/returns/${ret.id}/approve`, {});
      await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: approved.version, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
      const [back, all] = await Promise.all([w.admin("POST", `/returns/${ret.id}/refund`, {}), refund(order.id, 3390, "Refund the order")]);
      statuses.add(`${back.status}/${all.status}`);
      assert.ok([201, 409].includes(back.status) && [201, 409].includes(all.status), `run ${run}: return ${back.status} ${JSON.stringify(back.json)}, order ${all.status}`);
      assert.ok(back.status === 201 || all.status === 201, `run ${run}: one of them is made`);
    }
    console.log(`# outcomes ${[...statuses].join(", ")}`);
  });

  test("a Base refund and an edit spending the same credit, raced twenty times, never leave the refund unpaid for and unflagged", async () => {
    // The barrier, on even runs: a test-only trigger holds the edit's transaction inside its locked section, after it has read the balance and
    // before it commits, until the refund has been sent on another connection. Odd runs race freely.
    await w.t.pool.query(`create or replace function base.zz_hold_edit() returns trigger language plpgsql as $$
      begin perform pg_sleep(0.4); return new; end $$`);
    const hold = (on: boolean) => w.t.pool.query(on
      ? "create trigger zz_hold_edit before insert on base.cm__order_edits for each row execute function base.zz_hold_edit()"
      : "drop trigger if exists zz_hold_edit on base.cm__order_edits");
    try {
      const outcomes = { editSawRefund: 0, refundAfterEdit: 0 };
      for (let run = 0; run < 20; run++) {
        const { order } = await withCredit();
        const { commit } = await stageAddition(order.id);
        let request: Awaited<ReturnType<typeof baseRefund>>;
        let committed: Awaited<ReturnType<typeof commit>>;
        if (run % 2 === 0) {
          await hold(true);
          const editing = commit();
          let waiting = false;
          for (let i = 0; i < 400 && !waiting; i++) {
            const { rows } = await w.t.pool.query("select 1 from pg_stat_activity where datname = current_database() and wait_event = 'PgSleep'");
            waiting = rows.length > 0;
            if (!waiting) await new Promise((r) => setTimeout(r, 5));
          }
          assert.ok(waiting, `run ${run}: the edit reached the barrier`);
          [request, committed] = await Promise.all([baseRefund(order.id, 2260), editing]);
          await hold(false);
        } else {
          [request, committed] = await Promise.all([baseRefund(order.id, 2260), commit()]);
        }
        const after = await state(order.id);
        if (committed.status === 409) {
          // The refund landed first: the commit re-reads the balance under the order's lock, finds it owes 2260 where 0 was approved, and refuses.
          outcomes.editSawRefund++;
          assert.equal(committed.json.userErrors?.[0]?.code, "TERMS_CHANGED", `run ${run}: ${JSON.stringify(committed.json)}`);
          assert.equal(after.owed, 0n, `run ${run}: the refund settled the credit and nothing was added`);
          assert.equal(after.attention, null, `run ${run}`);
        } else if (committed.json.balance?.kind === "owed") {
          // The refund landed before the commit priced its terms: the edit saw it and asks for A in full.
          outcomes.editSawRefund++;
          assert.equal(committed.json.balance.amountMinor, "2260", `run ${run}`);
          assert.equal(after.owed, 2260n, `run ${run}`);
          assert.equal(after.attention, null, `run ${run}`);
        } else {
          outcomes.refundAfterEdit++;
          assert.equal(committed.status, 201, JSON.stringify(committed.json));
          assert.equal(committed.json.balance.kind, "settled", `run ${run}`);
          // Asked before the edit took the lock: the 2260 credit it was asked against is owed. Asked after: nothing is owed, and what it took
          // beyond the room (1130) is flagged. A held run asks only once the edit holds the lock and has minted its id, so it is always after.
          if (run % 2 === 0) assert.equal(after.owed, 0n, `run ${run}: Base was asked after the edit took the lock`);
          else assert.ok(after.owed === 0n || after.owed === 2260n, `run ${run}: the refund came after the edit spent the credit, owed ${after.owed}`);
          assert.match(after.attention ?? "", new RegExp(request.id), `run ${run}`);
        }
      }
      console.log(`# outcomes ${JSON.stringify(outcomes)}`);
      assert.ok(outcomes.refundAfterEdit >= 10, "every held run ends with the refund after the edit");
    } finally {
      await hold(false);
      await w.t.pool.query("drop function if exists base.zz_hold_edit()");
    }
  });
});
