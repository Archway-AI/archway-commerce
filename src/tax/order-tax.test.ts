import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { withOrg } from "../db/org-scope.ts";
import { checkouts, orders, shops } from "../db/schema.ts";
import type { StripePort } from "../checkout/stripe.ts";
import { registerTaxAccount } from "../payments/accounts.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { TaxError } from "./quote.ts";
import { currentOrderTax, orderTaxTransaction, quoteOrderTax } from "./order-tax.ts";

import type { MailingAddress } from "../orders/address.ts";

const ADDRESS: MailingAddress = { name: "A B", firstName: "A", lastName: "B", company: null, address1: "1 King St", address2: null, city: "Toronto", province: "Ontario", provinceCode: "ON", zip: "M5V 2T6", country: "Canada", countryCode: "CA", phone: null };

describe("an order's tax after it was placed", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("taxord", { stockA: 20 }); });
  after(async () => { await w.done(); });
  const shopTest = (name: string, run: () => Promise<void>) => test(name, () => withOrg(w.shop.orgId, run));
  const port = () => w.stripe as unknown as StripePort;
  const reload = async (id: string) => (await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, id))))[0];
  const taxOn = () => w.t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
  /** An order that was charged 13% of its lines and shipping, with an address, as a Stripe Tax checkout leaves it. */
  async function taxedOrder(quantityB = 2) {
    const placed = await w.place([{ variant: w.shop.B, quantity: quantityB }]);
    const tax = (placed.subtotalMinor + placed.shippingMinor) * 13n / 100n;
    await w.t.db.update(orders).set({ shippingAddress: ADDRESS, taxMinor: tax, totalMinor: placed.totalMinor + tax }).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, placed.id)));
    return reload(placed.id);
  }

  shopTest("the order's tax is what it was charged plus what each edit did to it", async () => {
    const order = await taxedOrder();
    assert.equal(await currentOrderTax(w.t.db, order), order.taxMinor);
    await w.t.pool.query(
      `insert into base.cm__order_edits (org_id, id, order_id, actor, changes, price_difference_minor, tax_difference_minor) values ($1, gen_random_uuid(), $2, 'x', '[]', 340, 40), ($1, gen_random_uuid(), $2, 'x', '[]', -100, -13)`, [w.shop.orgId, order.id]);
    assert.equal(await currentOrderTax(w.t.db, order), order.taxMinor + 27n);
  });

  shopTest("the sale's tax transaction is the checkout's, or the order's own when it did not come from a checkout", async () => {
    const order = await taxedOrder();
    assert.equal(await orderTaxTransaction(w.t.db, w.shop.orgId, order.id), null);
    await w.t.db.update(checkouts).set({ taxTransactionId: "tax_sale_checkout" }).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.id, order.checkoutId!)));
    assert.equal(await orderTaxTransaction(w.t.db, w.shop.orgId, order.id), "tax_sale_checkout");
    await w.t.db.update(orders).set({ checkoutId: null, taxTransactionId: "tax_sale_draft" }).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
    assert.equal(await orderTaxTransaction(w.t.db, w.shop.orgId, order.id), "tax_sale_draft");
  });

  shopTest("quoting the lines an order would have: none mode owes nothing, Stripe Tax quotes the order's address, shipping and lines", async () => {
    const order = await taxedOrder();
    const lines = [{ reference: "l1", quantity: 3, amountMinor: 3000n }];
    w.stripe.taxRateBps = 1300;
    const untaxed = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    assert.deepEqual(await quoteOrderTax(w.t.db, port(), untaxed, lines, "e1"), { taxMinor: 0n, calculationId: null });
    // An order that was charged tax cannot be recalculated by a shop that no longer calculates it: refused, never priced at zero.
    await assert.rejects(quoteOrderTax(w.t.db, port(), order, lines, "e1"), (e: unknown) => e instanceof TaxError && e.code === "NOT_RECALCULABLE" && /no longer calculates tax/.test(e.message));
    assert.equal(w.stripe.taxCalls.length, 0);
    await taxOn();
    const quote = await quoteOrderTax(w.t.db, port(), order, lines, "e1");
    assert.equal(quote.taxMinor, 455n); // 13% of (3000 + 500)
    const call = w.stripe.taxCalls.at(-1)!;
    assert.equal(call.customer_details!.address!.postal_code, "M5V 2T6");
    assert.equal(call.shipping_cost!.amount, Number(order.shippingMinor));
  });

  shopTest("a customer marked tax exempt owes no tax on the new lines", async () => {
    const order = await taxedOrder();
    await taxOn();
    await w.t.pool.query("update base.cm__customers set tax_exempt = true where org_id = $1 and id = $2", [w.shop.orgId, order.customerId]);
    const before = w.stripe.taxCalls.length;
    assert.equal((await quoteOrderTax(w.t.db, port(), order, [{ reference: "l1", quantity: 1, amountMinor: 1000n }], "e2")).taxMinor, 0n);
    assert.equal(w.stripe.taxCalls.length, before);
    await w.t.pool.query("update base.cm__customers set tax_exempt = false where org_id = $1 and id = $2", [w.shop.orgId, order.customerId]);
  });

  shopTest("tax mode none ignores both a saved Stripe account and an inactive non-Stripe account", async () => {
    const { db } = w.t;
    const { orgId } = w.shop;
    await db.update(shops).set({ taxMode: "none" }).where(eq(shops.orgId, orgId));
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const lines = [{ reference: "new", quantity: 1, amountMinor: 1000n }];
    const before = w.stripe.taxCalls.length;
    for (const taxProvider of ["stripe_tax", "avalara"] as const) {
      const { id } = await registerTaxAccount(db, orgId, { taxProvider, accountRef: "historical", active: taxProvider === "stripe_tax" });
      const route = { taxProvider, taxAccountId: id };
      await db.update(shops).set(route).where(eq(shops.orgId, orgId));
      for (const sale of [order, { ...order, ...route }]) {
        const result = await quoteOrderTax(db, port(), { ...sale, shippingAddress: ADDRESS }, lines, "off");
        assert.deepEqual(result, { taxMinor: 0n, calculationId: null });
      }
    }
    assert.equal(w.stripe.taxCalls.length, before);
  });
});
