import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { govPolicy } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { bulkEditInput } from "./bulk-edit.ts";

test("bulk edit rejects duplicate IDs, unknown fields, empty edits and invalid units", () => {
  const productId = randomUUID(), variantId = randomUUID();
  const row = { productId, title: "A" };
  const variant = { variantId, priceMinor: 50 };
  for (const rows of [
    [], Array(101).fill(row), [row, { ...row, productId: productId.toUpperCase() }],
    [{ productId }], [{ ...row, handle: "new" }], [{ ...row, expectedProductVersion: -1 }],
    [{ productId, variants: [variant] }, { productId: randomUUID(), variants: [variant] }],
    ...[{ priceMinor: -1 }, { priceMinor: "100" }, { compareAtPriceMinor: 0.5 }, { priceMinor: Number.MAX_SAFE_INTEGER + 1 },
      { weight: -1 }, { weight: 1, weightUnit: "tons" }, { weightUnit: "oz" }, { sku: "x".repeat(256) },
      { inventoryPolicy: "allow" }, { taxable: "true" }, { unknownField: 1 }, { expectedVersion: null },
    ].map((edit) => [{ productId, variants: [{ ...variant, ...edit }] }]),
  ]) assert.throws(() => bulkEditInput({ rows }), { status: 400 });
  assert.throws(() => bulkEditInput({ rows: [row], maxPriceChangePercent: 0 }), { status: 400 });
});

describe("governed bulk product edits", () => {
  let w: OrderWorld;
  let agent: string;
  const path = "/products/bulk-edit";
  before(async () => {
    w = await orderWorld("bulk_edit");
    const staff = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Staff" });
    agent = (await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: staff.id })).key;
    await w.db.insert(govPolicy).values({ orgId: w.shop.orgId, rules: { "cm.price.set": { level: 2, over: { above: 5, level: 1 } } } });
  });
  after(async () => { await w.done(); });

  const read = (id: string) => w.ok("GET", `/products/${id}`, undefined);
  async function product(handle: string, priceMinor = 1000) {
    const made = await w.ok("POST", "/products", { title: "Original", handle, variants: [{ priceMinor }] }, 201);
    const p = await read(made.id);
    return { productId: p.id, variantId: p.variants[0].id };
  }

  test("one save returns versions, refreshes selected products and emits one update per product", async () => {
    const { productId, variantId } = await product("bulk-success");
    const result = await w.admin("POST", path, { rows: [{
      productId, title: "Edited", vendor: "Acme", productType: "Shirts", tags: ["Sale"],
      seoTitle: "Edited SEO", seoDescription: "Edited description", expectedProductVersion: 1,
      variants: [{ variantId, expectedVersion: 1, sku: "S", barcode: "012345678905", priceMinor: 950, compareAtPriceMinor: 1100, costMinor: 420,
        weight: 0.5, weightUnit: "kg", taxable: false, inventoryTracked: false, requiresShipping: false, hsCode: "6109.10", inventoryPolicy: "continue" }],
    }] }, agent);
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.deepEqual(result.json.rows, [{ productId, version: 2, variants: [{ variantId, version: 2 }] }]);
    const { products } = await w.ok("GET", `/products?ids=${productId}`, undefined);
    assert.equal(products.length, 1);
    const [p] = products, [v] = p.variants;
    assert.deepEqual([p.id, p.title, p.vendor, p.productType, p.tags, p.seoTitle, p.seoDescription],
      [productId, "Edited", "Acme", "Shirts", ["Sale"], "Edited SEO", "Edited description"]);
    assert.deepEqual([v.id, v.sku, v.barcode, v.priceMinor, v.compareAtMinor, v.costMinor, v.weightGrams, v.taxable, v.inventoryTracked, v.requiresShipping, v.hsCode, v.inventoryPolicy],
      [variantId, "S", "012345678905", "950", "1100", "420", 500, false, false, false, "6109.10", "continue"]);
    const events = await w.t.pool.query("select topic from base.cm__outbox where topic = 'products/update' and payload->>'handle' = $1", ["bulk-success"]);
    assert.equal(events.rowCount, 1);
  });

  test("bulk status and bulk edit support unlisted status and draft order bulk tags", async () => {
    const { productId } = await product("bulk-unlisted");
    const statusRes = await w.ok("POST", "/products/bulk-status", { ids: [productId], status: "unlisted" });
    assert.equal(statusRes.status, "unlisted");
    assert.equal((await read(productId)).status, "unlisted");
    const editRes = await w.ok("POST", path, { rows: [{ productId, status: "draft", expectedProductVersion: 2 }] });
    assert.equal(editRes.updated, 1);
    assert.equal((await read(productId)).status, "draft");
    const draft = await w.ok("POST", "/draft-orders", { email: "buyer@example.com", lines: [{ title: "Custom", quantity: 1, priceMinor: 500 }] }, 201);
    const draftId = draft.draftOrder.id;
    const tagAdded = await w.ok("POST", "/tags/bulk", { resource: "draft_order", ids: [draftId], addTags: ["rush", "wholesale"] });
    assert.equal(tagAdded.updated, 1);
    const afterAdd = await w.ok("GET", `/draft-orders/${draftId}`, undefined);
    assert.deepEqual(afterAdd.draftOrder.tags, ["rush", "wholesale"]);
    const tagRemoved = await w.ok("POST", "/tags/bulk", { resource: "draft_order", ids: [draftId], removeTags: ["rush"] });
    assert.equal(tagRemoved.updated, 1);
    const afterRemove = await w.ok("GET", `/draft-orders/${draftId}`, undefined);
    assert.deepEqual(afterRemove.draftOrder.tags, ["wholesale"]);
  });

  test("the largest change uses the merchant's stricter price rule and waits without modifying any row", async () => {
    const a = await product("bulk-small"), b = await product("bulk-large");
    const rows = [
      { productId: a.productId, title: "Pending", variants: [{ variantId: a.variantId, priceMinor: 990 }] },
      { productId: b.productId, variants: [{ variantId: b.variantId, priceMinor: 1060 }] },
    ];
    const request = await w.admin("POST", path, { rows }, agent);
    assert.equal(request.status, 202, JSON.stringify(request.json));
    assert.equal((await read(a.productId)).title, "Original");
    assert.equal((await read(b.productId)).variants[0].priceMinor, "1000");
    // The proposal supplied no versions. A later price edit must still invalidate it.
    await w.ok("PATCH", `/variants/${b.variantId}`, { expectedVersion: 1, priceMinor: 1050 });
    const { approval } = await w.ok("POST", `/approvals/${request.json.requestId}/approve`, {});
    assert.equal(approval.outcome.code, "refused_409");
    assert.equal((await read(a.productId)).title, "Original");
    assert.equal((await read(b.productId)).variants[0].priceMinor, "1050");
  });

  test("an increase from zero survives approval serialization", async () => {
    const { productId, variantId } = await product("bulk-free", 0);
    const request = await w.admin("POST", path, { rows: [{ productId, variants: [{ variantId, priceMinor: 1 }] }] }, agent);
    assert.equal(request.status, 202, JSON.stringify(request.json));
    await w.ok("POST", `/approvals/${request.json.requestId}/approve`, {});
    assert.equal((await read(productId)).variants[0].priceMinor, "1");
  });

  test("stale versions and mismatched product/variant pairs fail the entire request", async () => {
    const a = await product("bulk-first"), b = await product("bulk-second");
    const first = { productId: a.productId, title: "Should not save" };
    await w.ok("POST", path, { rows: [first, first] }, 400);
    await w.ok("POST", path, { rows: [first, { productId: b.productId, variants: [{ variantId: a.variantId, sku: "Wrong" }] }] }, 404);
    await w.ok("POST", path, { rows: [first, { productId: b.productId, variants: [{ variantId: b.variantId, expectedVersion: 3, sku: "Stale" }] }] }, 409);
    assert.equal((await read(a.productId)).title, "Original");
  });
});
