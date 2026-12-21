import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { issueGiftCard } from "../giftcards/store.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { orderWorld } from "../orders/test-support.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { parseRefundBody as parseRef } from "../orders/refund-calc.ts";

test("the integration branch's amount and line refund body remains valid", () => {
  const body = {
    amountMinor: 1500, reason: "Returned item",
    refundLineItems: [{ lineItemId: "00000000-0000-4000-8000-000000000001", quantity: 1 }],
  };
  assert.doesNotThrow(() => parseRef(body));
});

test("product returns reconcile to the money refunded after a restocking fee", async () => {
  const w = await orderWorld("fee");
  try {
    const order = await w.place([{ variant: w.shop.A, quantity: 1 }]);
    const detail = await w.ok("GET", `/orders/${order.number}`, undefined);
    const receipt = await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: detail.lines[0].id, quantity: 1 }],
      transactions: [{ kind: "REFUND", amount: "15.00", gateway: "stripe" }],
    }, 201);
    assert.equal(receipt.refund.amountMinor, 1500);
    const sales = await w.ok("GET", "/reports/sales", undefined);
    const byProduct = await w.ok("GET", "/reports/sales-by-product", undefined);
    assert.equal(sales.totals.returns, 1500);
    assert.deepEqual(
      [byProduct.totals.returns, byProduct.reconciliation.unattributed_returns],
      [1500, 0],
    );
  } finally {
    await settleBackgroundEmails();
    await w.done();
  }
});

test("a line refund preview and submission agree after an earlier amount-only refund", async () => {
  const w = await orderWorld("quote");
  try {
    const order = await w.place([{ variant: w.shop.A, quantity: 1 }]);
    const path = `/orders/${order.number}`;
    const detail = await w.ok("GET", path, undefined);
    await w.ok("POST", `${path}/refunds`, { amountMinor: 1500, reason: "Price adjustment" }, 201);
    const input = { refundLineItems: [{ lineItemId: detail.lines[0].id, quantity: 1 }] };
    const preview = await w.ok("POST", `${path}/refunds/suggest`, input);
    assert.equal(preview.suggestedRefund.amountMinor, "1000");
    const submitted = await w.admin("POST", `${path}/refunds`, input);
    assert.equal(submitted.status, 201, submitted.json.error);
    assert.equal(String(submitted.json.refund.amountMinor), preview.suggestedRefund.amountMinor);
  } finally {
    await settleBackgroundEmails();
    await w.done();
  }
});

test("a fixed-amount refund accepts Shopify IDs and disables only the purchased unit", async () => {
  const w = await orderWorld("purchased");
  try {
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }]);
    const path = `/orders/${order.number}`;
    const detail = await w.ok("GET", path, undefined);
    const lineId = detail.lines[0].id;
    const cardIds = await w.t.db.transaction(async (tx) => {
      const ids: string[] = [];
      for (let i = 1; i <= 2; i++) {
        const { card } = await issueGiftCard(tx, w.shop.orgId, {
          initialMinor: 2000, currency: "CAD", codeSha256: null, lastCharacters: null, expiresAt: null, note: null,
        }, "fixture", randomUUID());
        await tx.execute(sql`insert into base.cm__order_gift_cards
          (org_id, id, order_id, order_line_id, unit_index, gift_card_id, code)
          values (${w.shop.orgId}, gen_random_uuid(), ${order.id}, ${lineId}, ${i}, ${card.id}, 'fixture')`);
        ids.push(card.id);
      }
      return ids;
    });
    const body = {
      orderId: `gid://shopify/Order/${order.legacyId}`,
      amountMinor: 1500, reason: "Returned item",
      refundLineItems: [{ lineItemId: `gid://shopify/LineItem/${lineId}`, quantity: 1 }],
    };
    const wrongOrder = await w.admin("POST", path + "/refunds", { ...body, orderId: `gid://shopify/Order/${randomUUID()}` });
    assert.deepEqual([wrongOrder.status, wrongOrder.json.userErrors[0].field], [400, ["orderId"]]);
    const result = await w.ok("POST", path + "/refunds", body, 201);
    assert.equal(result.refund.amountMinor, 1500);
    assert.equal(result.refundLineItems[0].lineItemId, lineId);
    const statuses = await w.t.pool.query("select id, status from base.cm__gift_cards where org_id = $1 and id = any($2)", [w.shop.orgId, cardIds]);
    const cards = new Map(statuses.rows.map(row => [row.id, row.status]));
    assert.deepEqual(cardIds.map(id => cards.get(id)), ["disabled", "active"]);
  } finally {
    await settleBackgroundEmails();
    await w.done();
  }
});
