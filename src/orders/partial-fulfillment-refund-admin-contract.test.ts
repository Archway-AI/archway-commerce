// End-to-end PostgreSQL contract tests for P1-3: partial-fulfillment refund capacities on GET /orders/:ref
// and quote (/refunds/suggest) vs submit (/refunds) parity for CANCEL, RETURN, and NO_RESTOCK dispositions.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { locations, orderLines } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { orderWorld } from "./test-support.ts";
import type { OrderWorld } from "./test-support.ts";

describe("partial-fulfillment refund admin contract", () => {
  let w: OrderWorld;
  let secondLocationId: string;

  before(async () => {
    w = await orderWorld("p13ref", { stockA: 100 });
    secondLocationId = randomUUIDv7();
    await w.t.db.insert(locations).values({
      orgId: w.shop.orgId,
      id: secondLocationId,
      name: "Return Depot",
      isDefault: false,
      active: true,
    });
  });

  after(async () => {
    await settleBackgroundEmails();
    await w.done();
  });

  const lineOf = async (orderId: string, variantId: string) => {
    const [row] = await w.t.db
      .select({ id: orderLines.id })
      .from(orderLines)
      .where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, orderId), eq(orderLines.variantId, variantId)));
    assert.ok(row);
    return row.id;
  };

  const levelAt = async (variantId: string, locationId: string) =>
    (await w.t.pool.query(
      "select on_hand, committed, reserved from base.cm__inventory_levels where org_id = $1 and variant_id = $2 and location_id = $3",
      [w.shop.orgId, variantId, locationId],
    )).rows[0] as { on_hand: number; committed: number; reserved: number } | undefined;

  test("order 3 -> fulfill 1 -> GET /orders exposes cancellableQuantity=2 & returnableQuantity=1 -> CANCEL 2 then RETURN 1 succeed with quote parity", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 3 }], { email: "p13-split@example.com" });
    const lineId = await lineOf(order.id, w.shop.A.id);

    await w.ok("POST", `/orders/${order.number}/fulfillments`, {
      lines: [{ orderLineId: lineId, quantity: 1 }],
    }, 201);

    const beforeCancelStock = await w.level(w.shop.A.id);
    const detailAfterFulfill = await w.ok("GET", `/orders/${order.number}`, undefined);
    const line = detailAfterFulfill.lines[0];
    assert.deepEqual(
      {
        quantity: line.quantity,
        fulfilledQuantity: line.fulfilledQuantity,
        refundedQuantity: line.refundedQuantity,
        refundableQuantity: line.refundableQuantity,
        cancellableQuantity: line.cancellableQuantity,
        returnableQuantity: line.returnableQuantity,
      },
      {
        quantity: 3,
        fulfilledQuantity: 1,
        refundedQuantity: 0,
        refundableQuantity: 3,
        cancellableQuantity: 2,
        returnableQuantity: 1,
      },
    );

    // Quote parity: invalid RETURN of 2 (only 1 shipped) fails at /refunds/suggest BEFORE submission.
    const invalidReturnQuote = await w.admin("POST", `/orders/${order.number}/refunds/suggest`, {
      refundLineItems: [{ lineItemId: lineId, quantity: 2, restockType: "RETURN" }],
    });
    assert.equal(invalidReturnQuote.status, 409, JSON.stringify(invalidReturnQuote.json));

    // Quote & submit CANCEL qty 2 using the exact same refundLineItems payload.
    const cancelItems = [{ lineItemId: lineId, quantity: 2, restockType: "CANCEL" }];
    const cancelQuote = await w.ok("POST", `/orders/${order.number}/refunds/suggest`, {
      refundLineItems: cancelItems,
    }, 200);
    assert.equal(Number(cancelQuote.suggestedRefund.subtotalMinor) > 0, true);

    await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: cancelItems,
    }, 201);

    const afterCancelStock = await w.level(w.shop.A.id);
    assert.equal(afterCancelStock.committed, beforeCancelStock.committed - 2);

    const detailAfterCancel = await w.ok("GET", `/orders/${order.number}`, undefined);
    assert.deepEqual(
      {
        refundedQuantity: detailAfterCancel.lines[0].refundedQuantity,
        refundableQuantity: detailAfterCancel.lines[0].refundableQuantity,
        cancellableQuantity: detailAfterCancel.lines[0].cancellableQuantity,
        returnableQuantity: detailAfterCancel.lines[0].returnableQuantity,
      },
      {
        refundedQuantity: 2,
        refundableQuantity: 1,
        cancellableQuantity: 0,
        returnableQuantity: 1,
      },
    );

    // Quote & submit RETURN qty 1 into the explicit Return Depot location.
    const returnItems = [{ lineItemId: lineId, quantity: 1, restockType: "RETURN", locationId: secondLocationId }];
    const returnQuote = await w.ok("POST", `/orders/${order.number}/refunds/suggest`, {
      refundLineItems: returnItems,
    }, 200);
    assert.equal(Number(returnQuote.suggestedRefund.subtotalMinor) > 0, true);

    await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: returnItems,
    }, 201);

    const depotLevel = await levelAt(w.shop.A.id, secondLocationId);
    assert.equal(depotLevel?.on_hand, 1);

    const detailAfterAll = await w.ok("GET", `/orders/${order.number}`, undefined);
    assert.deepEqual(
      {
        refundedQuantity: detailAfterAll.lines[0].refundedQuantity,
        refundableQuantity: detailAfterAll.lines[0].refundableQuantity,
        cancellableQuantity: detailAfterAll.lines[0].cancellableQuantity,
        returnableQuantity: detailAfterAll.lines[0].returnableQuantity,
      },
      {
        refundedQuantity: 3,
        refundableQuantity: 0,
        cancellableQuantity: 0,
        returnableQuantity: 0,
      },
    );

    assert.deepEqual(await w.violations(), []);
  });

  test("prior NO_RESTOCK refund bounds cancellableQuantity and returnableQuantity by refundableQuantity", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 3 }], { email: "p13-norestock@example.com" });
    const lineId = await lineOf(order.id, w.shop.A.id);

    await w.ok("POST", `/orders/${order.number}/fulfillments`, {
      lines: [{ orderLineId: lineId, quantity: 1 }],
    }, 201);
    await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineId, quantity: 1, restockType: "NO_RESTOCK" }],
    }, 201);

    const detail = await w.ok("GET", `/orders/${order.number}`, undefined);
    assert.deepEqual(
      {
        refundableQuantity: detail.lines[0].refundableQuantity,
        cancellableQuantity: detail.lines[0].cancellableQuantity,
        returnableQuantity: detail.lines[0].returnableQuantity,
      },
      {
        refundableQuantity: 2,
        cancellableQuantity: 2,
        returnableQuantity: 1,
      },
    );

    await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineId, quantity: 2, restockType: "CANCEL" }],
    }, 201);

    const finalDetail = await w.ok("GET", `/orders/${order.number}`, undefined);
    assert.deepEqual(
      {
        refundableQuantity: finalDetail.lines[0].refundableQuantity,
        cancellableQuantity: finalDetail.lines[0].cancellableQuantity,
        returnableQuantity: finalDetail.lines[0].returnableQuantity,
      },
      {
        refundableQuantity: 0,
        cancellableQuantity: 0,
        returnableQuantity: 0,
      },
    );

    assert.deepEqual(await w.violations(), []);
  });

  test("cancelled unshipped order sets cancellableQuantity=0 while keeping NO_RESTOCK refundability", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }], { email: "p13-cancelled@example.com" });
    const lineId = await lineOf(order.id, w.shop.A.id);

    await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true });

    const detail = await w.ok("GET", `/orders/${order.number}`, undefined);
    assert.deepEqual(
      {
        refundableQuantity: detail.lines[0].refundableQuantity,
        cancellableQuantity: detail.lines[0].cancellableQuantity,
        returnableQuantity: detail.lines[0].returnableQuantity,
      },
      {
        refundableQuantity: 2,
        cancellableQuantity: 0,
        returnableQuantity: 0,
      },
    );

    const cancelQuote = await w.admin("POST", `/orders/${order.number}/refunds/suggest`, {
      refundLineItems: [{ lineItemId: lineId, quantity: 1, restockType: "CANCEL" }],
    });
    assert.equal(cancelQuote.status, 409);

    const noRestockItems = [{ lineItemId: lineId, quantity: 2, restockType: "NO_RESTOCK" }];
    const noRestockQuote = await w.ok("POST", `/orders/${order.number}/refunds/suggest`, {
      refundLineItems: noRestockItems,
    }, 200);
    assert.equal(Number(noRestockQuote.suggestedRefund.subtotalMinor) > 0, true);

    await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: noRestockItems,
    }, 201);

    assert.deepEqual(await w.violations(), []);
  });

  test("partially fulfilled order combines unshipped and shipped picks into one NO_RESTOCK refund without touching stock", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 3 }], { email: "p13-combined-norestock@example.com" });
    const lineId = await lineOf(order.id, w.shop.A.id);

    await w.ok("POST", `/orders/${order.number}/fulfillments`, {
      lines: [{ orderLineId: lineId, quantity: 1 }],
    }, 201);

    const beforeStock = await w.level(w.shop.A.id);
    const items = [{ lineItemId: lineId, quantity: 3, restockType: "NO_RESTOCK" }];
    const quote = await w.ok("POST", `/orders/${order.number}/refunds/suggest`, { refundLineItems: items }, 200);
    assert.equal(Number(quote.suggestedRefund.subtotalMinor) > 0, true);

    await w.ok("POST", `/orders/${order.number}/refunds`, { refundLineItems: items }, 201);
    assert.deepEqual(await w.level(w.shop.A.id), beforeStock);

    const after = await w.ok("GET", `/orders/${order.number}`, undefined);
    assert.deepEqual(
      {
        refundableQuantity: after.lines[0].refundableQuantity,
        cancellableQuantity: after.lines[0].cancellableQuantity,
        returnableQuantity: after.lines[0].returnableQuantity,
      },
      {
        refundableQuantity: 0,
        cancellableQuantity: 0,
        returnableQuantity: 0,
      },
    );

    assert.deepEqual(await w.violations(), []);
  });
});
