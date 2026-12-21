import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { shops } from "../db/schema.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { checkInvariants } from "./invariants.ts";

describe("inclusive order invariants", () => {
  let w: OrderWorld;
  let order: Awaited<ReturnType<OrderWorld["place"]>>;
  before(async () => {
    w = await orderWorld("invtax");
    await w.db.update(shops).set({ pricesIncludeTax: true, taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    order = await w.place([{ variant: w.shop.B, quantity: 1 }], { tax: 145, shippingTax: 45 });
    assert.equal(order.taxesIncluded, true);
    assert.ok(order.checkoutId);
  });
  after(() => w.done());

  test("matching snapshots and nonnegative net prices pass", async () => {
    assert.deepEqual(await checkInvariants(w.t.pool), []);
  });

  async function corrupt(setup: string, update: string, invariant: string) {
    const client = await w.t.pool.connect();
    try {
      await client.query("begin");
      await client.query(setup);
      await client.query(update, [w.shop.orgId, order.id]);
      const violations = await checkInvariants(client);
      assert.ok(violations.some(v => v.invariant === invariant && v.ref === `#${order.number}`), JSON.stringify(violations));
    } finally {
      await client.query("rollback");
      client.release();
    }
  }

  test("an order cannot disagree with its checkout", () => corrupt(
    "alter table base.cm__orders disable trigger cm__orders_taxes_included_immutable",
    "update base.cm__orders set taxes_included = false where org_id = $1 and id = $2",
    "order_taxes_included_from_checkout"));

  test("a discount cannot leave less gross than the line tax", () => corrupt(
    "alter table base.cm__order_lines drop constraint cm__order_lines_check, disable trigger cm__order_lines_immutable",
    "update base.cm__order_lines set discount_minor = 901 where org_id = $1 and order_id = $2",
    "order_included_tax_within_gross"));

  test("shipping tax cannot exceed gross shipping", () => corrupt(
    "alter table base.cm__orders drop constraint cm__orders_shipping_minor_check",
    "update base.cm__orders set shipping_minor = -1, total_minor = subtotal_minor + tax_minor - 1 where org_id = $1 and id = $2",
    "order_included_tax_within_gross"));
});
