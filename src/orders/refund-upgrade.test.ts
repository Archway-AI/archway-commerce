import { ADMIN_TOKEN, orderWorld } from "./test-support.ts";
import { accessForKey } from "../governance/keys.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { orderApiRoutes } from "../orders/api.ts";
import { buildRefundParams, checkRefund, parseStoredRefundParams } from "../orders/refund.ts";
import { calculateRefundMath, checkRequestedTenders, computeSuggestedTransactions, parseDecimalMinor } from "../orders/refund-calc.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import { govRequests, orders, orderLines, refunds, refundLines } from "../db/schema.ts";

const orgId = "00000000-0000-4000-8000-000000000001";
const lineId = "00000000-0000-4000-8000-000000000002";
const requestId = "00000000-0000-4000-8000-000000000003";

test("a gateway-only refund leaves the matching parent for an equally sized named leg", () => {
  const plan = [lineId, requestId].map(parentTransactionId => ({
    kind: "REFUND" as const, gateway: "stripe" as const, amountMinor: "500", maximumRefundableMinor: "500", parentTransactionId,
  }));
  const loose = { gateway: "stripe", amount: "5.00" };
  const named = { ...loose, parentId: lineId };
  checkRequestedTenders([loose, named], plan, "CAD");
  checkRequestedTenders([named, loose], plan, "CAD");
  assert.throws(() => checkRequestedTenders([named, named], plan, "CAD"), /transactions\[1\]/);
});

for (const currencyAtSubmission of [undefined, "CAD"]) {
  test(`refund replay returns the original receipt from a ${currencyAtSubmission ? "current" : "pre-REF"} ledger row`, async () => {
    const body = { amountMinor: 1000, reason: "Order adjustment" };
    const params = { idOrNumber: "1001", ...body, ...(currencyAtSubmission ? { currency: currencyAtSubmission } : {}) };
    const receipt = { refund: { id: "original-refund" } };
    const row = {
      id: requestId, action: "cm.payment.refund", params, paramsSha256: paramsDigest(params),
      requester: { id: "operator", orgId, kind: "person", role: "staff", display: "Operator" },
      status: "executed", outcome: { ok: true, detail: { status: 201, body: receipt } },
    };
    // Only the database reads are replaced. The handler, request hash, ledger and HTTP response are REF's.
    // BASE0's per-shop guard asks whether Base holds requests (a union of ledger reads, counted): none here.
    const db = { select(projection: Record<string, unknown> = {}) { return { from(table: unknown) {
      const held = "count" in projection;
      if (!held && table !== govRequests) throw Error("unexpected table");
      const result = Promise.resolve(held ? [] : [row]);
      const query: Record<string, unknown> = { then: result.then.bind(result), as: () => ({}) };
      for (const step of ["where", "unionAll", "innerJoin", "crossJoinLateral", "groupBy", "having", "orderBy", "limit"]) query[step] = () => query;
      return query;
    } }; } };
    const app = new Hono<{ Variables: { credential: unknown } }>();
    app.use("*", async (c, next) => {
      c.set("credential", { sharedToken: false, actor: { id: "operator", orgId, kind: "person", role: "staff" } });
      await next();
    });
    app.route("/", orderApiRoutes(db as never, {
      db: db as never,
      gov: standaloneGovernance(db as never),
      executors: { "cm.payment.refund": async () => { throw Error("a replay must use the receipt"); } },
    }));
    const res = await app.request(`/admin/v1/orgs/${orgId}/orders/1001/refunds`, {
      method: "POST", headers: { "Idempotency-Key": "prior-refund" }, body: JSON.stringify(body),
    });
    const actual = await res.json();
    assert.equal(res.status, 201, JSON.stringify(actual));
    assert.deepEqual(actual, receipt);
  });
}

const money = {
  currency: "CAD", subtotalMinor: 3000n, discountMinor: 2n, shippingMinor: 0n, taxMinor: 0n,
  capturedMinor: 2998n, refundedMinor: 0n, pendingRefundsMinor: 0n, alreadyRefundedShippingMinor: 0n,
  alreadyRefundedTaxMinor: 0n, alreadyRefundedLineSubtotalsMinor: 0n, sumOrderLinesTaxMinor: 0n,
};
const unit = {
  lineItemId: lineId, quantity: 1, restockType: "NO_RESTOCK" as const, locationId: null,
  restockable: false, placedQuantity: 3, unitPriceMinor: 1000n, discountMinor: 2n, taxMinor: 0n,
};

test("line rounding pays the original total over three refunds", () => {
  const shares = [0, 1, 2].map(alreadyRefundedQty => calculateRefundMath({
    ...money, lines: [{ ...unit, alreadyRefundedQty }],
  }).calculatedTotalMinor);
  assert.deepEqual(shares, [999n, 1000n, 999n]);
});

// Immutable snapshots answer the query builder's reads. The order has the
// original three units or a paid original item plus an unpaid edit addition.
function quoteDb(edited: boolean, priorCount = 0, editedQuantity: number | null = null) {
  const order = {
    ...money, id: "00000000-0000-4000-8000-000000000004", orgId, number: 1001,
    financialStatus: "paid", stripePaymentIntentId: "synthetic-payment", manualPaidEditMinor: 0n,
    ...(edited ? { subtotalMinor: 2000n, discountMinor: 0n, capturedMinor: 2000n } : {}),
    refundedMinor: priorCount ? 999n : 0n,
  };
  const merchandise = {
    id: lineId, quantity: 3, editedQuantity, unitPriceMinor: 1000n, discountMinor: 2n, editDiscountMinor: 0n, taxMinor: 0n,
    variantId: null, components: [], productTitle: "Merchandise", addedByEditId: null,
  };
  const lines = edited ? [
    { ...merchandise, id: "00000000-0000-4000-8000-000000000006", quantity: 1, unitPriceMinor: 2000n, discountMinor: 0n },
    { ...merchandise, quantity: 1, discountMinor: 0n, addedByEditId: "00000000-0000-4000-8000-000000000005" },
  ] : [merchandise];
  // A prepared statement (src/db/prepared.ts), here only the edits' Stripe payments (payment-intents.ts editPayments): this order has none.
  const _ = { session: { prepareQuery: () => ({ execute: async () => ({ rows: [] }) }) } };
  return { _, execute: async () => ({ rows: [] }), select(projection: Record<string, unknown> = {}) { return { from(table: unknown) {
    let rows: unknown[] = [];
    if (table === orders) rows = [order];
    else if (table === orderLines) rows = lines;
    else if (table === refunds) rows = [{ pendingAmount: "0", duty: "0", importTax: "0", customsFee: "0", refundedShipping: "0", refundedTax: "0" }];
    else if (table === refundLines && projection.lineId && priorCount) {
      rows = [{ lineId, quantity: priorCount, createdAt: new Date(0), amount: 999n, subtotal: 999n, tax: 0n }];
    }
    // Base's hold (heldByBase): a sum over the per-request subquery or over cm__gov_requests: none here.
    else if ("amount" in projection && table !== refundLines) rows = [{ amount: "0" }];
    const result = Promise.resolve(rows);
    const query = {
      then: result.then.bind(result),
      where() { return query; }, innerJoin() { return query; }, for() { return query; },
      limit() { return query; }, groupBy() { return query; }, orderBy() { return query; },
      // BASE0F's base-refund hold (taggedRefunds) groups, filters the groups and names the result as a subquery.
      having() { return query; }, as() { return {}; }, leftJoin() { return query; }, crossJoinLateral() { return query; },
    };
    return query;
  } }; } };
}

test("a stored line refund executes at its approved amount and refuses a changed quote", async () => {
  const spec = { refundLineItems: [{ lineItemId: lineId, quantity: 1, restockType: "NO_RESTOCK" as const, locationId: null }] };
  const quote = await checkRefund(quoteDb(false) as never, orgId, { idOrNumber: "1001", ...spec });
  assert.equal(quote.amountMinor, 999);
  const stored = buildRefundParams("1001", spec, quote.amountMinor, "CAD");
  const approved = parseStoredRefundParams(stored);
  assert.equal((await checkRefund(quoteDb(false) as never, orgId, approved, true)).amountMinor, quote.amountMinor);
  await assert.rejects(checkRefund(quoteDb(false, 1) as never, orgId, approved, true), { status: 409 });
});

test("a newly added, uninvoiced line has no paid merchandise to refund", async () => {
  const spec = { idOrNumber: "1001", refundLineItems: [{ lineItemId: lineId, quantity: 1, restockType: "NO_RESTOCK" as const, locationId: null }] };
  const quote = await checkRefund(quoteDb(true) as never, orgId, spec).catch((error) => {
    assert.equal(error.status, 409);
    return { amountMinor: 0 };
  });
  assert.equal(quote.amountMinor, 0);
});

test("a line refund counts the units an edit left on the line, not the three placed", async () => {
  const quote = (editedQuantity: number, quantity: number) => checkRefund(quoteDb(false, 0, editedQuantity) as never, orgId, {
    idOrNumber: "1001",
    refundLineItems: [{ lineItemId: lineId, quantity, restockType: "NO_RESTOCK", locationId: null }],
  });
  // The edit that took two units off gives their value back through the order's balance; the line refunds the one unit it still holds.
  // It is paid back what the line is worth at the one unit it holds (the edit's own price for it, lineNetAt: the placed discount's share of one unit of three is nothing)
  // and not a unit's third of the three placed, which would keep 1 of the 2998 the edit already gave back.
  assert.equal((await quote(1, 1)).amountMinor, 1000);
  await assert.rejects(quote(1, 2), { status: 409, message: /only 1 unit/ });
  // Raised to 4 with no edit left owed (the fake order has no edits): all four units were paid for, and go back for no more than the payment holds.
  assert.equal((await quote(4, 4)).amountMinor, 2998);
});

test("shipping-only refund returns the shipping tax actually charged at checkout", () => {
  // An older checkout only recorded total tax. Shipping has no recorded tax charge.
  const r = calculateRefundMath({
    ...money, subtotalMinor: 1000n, discountMinor: 0n, shippingMinor: 1000n, taxMinor: 100n,
    capturedMinor: 2100n, lines: [], shipping: { fullRefund: true },
  });
  assert.equal(r.shippingTaxMinor, 0n);
  assert.equal(r.calculatedTotalMinor, 1000n);
});

test("JPY, GBP and split tender amounts retain their smallest units", async () => {
  assert.equal(parseDecimalMinor("50", "JPY", "amount", { allowZero: false }), 50n);
  assert.equal(parseDecimalMinor("49.99", "GBP", "amount", { allowZero: false }), 4999n);
  const txs = await computeSuggestedTransactions(1100n, [
    { transactionId: "g1", giftCardId: "a", availableMinor: 600n, usable: false },
    { transactionId: "g2", giftCardId: "b", availableMinor: 500n, usable: true },
  ], async (remaining) => {
    assert.equal(remaining, 600n);
    return [{ transactionId: "c", gateway: "stripe", amountMinor: 400n, roomMinor: 400n }];
  });
  assert.deepEqual(txs.map(t => [t.gateway, t.amountMinor]), [
    ["gift_card", "500"], ["stripe", "400"], ["replacement_gift_card", "200"],
  ]);
});

test("a pre-REF approved request recovers its original refund after a lost response", async () => {
  const w = await orderWorld("oldreceipt");
  try {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const idOrNumber = String(order.number);
    const request = { amountMinor: 500, reason: "Partial refund" };
    const { actor } = (await accessForKey(w.db, w.shop.orgId, ADMIN_TOKEN))!;
    const key = "refund-before-rollout";
    const old = await standaloneGovernance(w.db).submit({
      action: "cm.payment.refund", actor, params: { idOrNumber, ...request }, idempotencyKey: key,
    });
    assert.equal(old.status, "approved");
    const retry = (body: unknown) => w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${idOrNumber}/refunds`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "idempotency-key": key }, body: JSON.stringify(body),
    });
    assert.equal((await retry({ ...request, amountMinor: 600 })).status, 409);
    w.stripe.refundFault = "timeout_after";
    assert.equal((await retry(request)).status, 502);
    const recovered = await retry(request);
    assert.equal(recovered.status, 201);
    assert.equal(recovered.headers.get("x-governance-request"), old.id);
    const replay = await retry(request);
    assert.deepEqual(await replay.json(), await recovered.json());
    assert.equal(w.stripe.refundCalls.length, 1);
  } finally {
    await settleBackgroundEmails();
    await w.done();
  }
});
