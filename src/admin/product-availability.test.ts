// The product page reads each variant's stock from GET /products/:id. "Available" is what is left to sell, not what is on the shelf: an order that
// is paid and not yet shipped has its stock committed, and the Inventory page already says so. Real routes, real Postgres.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

describe("a product's variants report what is available, not only what is on hand", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("prodavail"); });
  after(async () => { await w.done(); });

  const variantOf = async (variantId: string) => {
    const products = (await w.ok("GET", "/products", undefined)).products as { id: string; variants: { id: string }[] }[];
    const product = products.find((p) => p.variants.some((v) => v.id === variantId))!;
    const detail = await w.ok("GET", `/products/${product.id}`, undefined);
    return (detail.variants as Record<string, unknown>[]).find((v) => v.id === variantId)!;
  };

  test("an unshipped paid order is committed stock: on hand stays, available drops, and the Inventory page agrees", async () => {
    const before = await variantOf(w.shop.B.id);
    assert.equal(before.onHand, 1000);
    assert.equal(before.available, 1000);
    await w.place([{ variant: w.shop.B, quantity: 3 }]);
    const level = await w.level(w.shop.B.id);
    assert.equal(level.committed, 3, "the order committed three");
    const after = await variantOf(w.shop.B.id);
    assert.deepEqual([after.onHand, after.committed, after.reserved, after.available], [1000, 3, level.reserved, 1000 - 3 - level.reserved]);
    const inventory = (await w.ok("GET", "/inventory", undefined)).inventory as { variantId: string; available: number }[];
    assert.equal(inventory.find((i) => i.variantId === w.shop.B.id)!.available, after.available, "the product page and the Inventory page say the same number");
  });

  test("saving the product page without touching stock leaves on hand where it was: the editor sends on hand, not available", async () => {
    const products = (await w.ok("GET", "/products", undefined)).products as { id: string; variants: { id: string }[] }[];
    const product = products.find((p) => p.variants.some((v) => v.id === w.shop.B.id))!;
    const detail = await w.ok("GET", `/products/${product.id}`, undefined);
    const rows = detail.variants as { id: string; title: string; priceMinor: string; onHand: number; committed: number; reserved: number; available: number; selectedOptions: { name: string; value: string }[] }[];
    const target = rows.find((v) => v.id === w.shop.B.id)!;
    assert.ok(target.committed > 0 && target.available === target.onHand - target.committed - target.reserved, "this variant has stock committed to an order");
    // What the editor sends: the product's options (a variant title acts as the one option when it has none), and each variant's on hand, as read.
    const options = (detail.options as { name: string; values: { name: string }[] }[]).map((o) => ({ name: o.name, values: o.values.map((v) => v.name) }));
    const custom = options.length > 0;
    await w.ok("PUT", `/products/${product.id}/options`, {
      expectedVersion: detail.version,
      options: custom ? options : [{ name: "Title", values: rows.map((v) => v.title) }],
      variants: rows.map((v) => ({ id: v.id, options: custom ? v.selectedOptions : [{ name: "Title", value: v.title }], priceMinor: Number(v.priceMinor), onHand: v.onHand })),
    });
    const after = (await w.ok("GET", `/products/${product.id}`, undefined)).variants as typeof rows;
    const kept = after.find((v) => v.id === w.shop.B.id)!;
    assert.deepEqual([kept.onHand, kept.committed, kept.available], [target.onHand, target.committed, target.available]);
  });
});
