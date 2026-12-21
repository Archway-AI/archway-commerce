// Tests for POST /collections/preview-rules with two-rule price fixture including exact boundary prices.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { MAX_ADMIN_BODY_BYTES } from "../http/query-budget.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

describe("admin REST POST /collections/preview-rules (Item 08)", () => {
  let w: OrderWorld;
  const ids: Record<string, string> = {};

  before(async () => {
    w = await orderWorld("adminparity2_colprev");
    const fixtures = [
      { key: "p2499", title: "Boundary Below 24.99", handle: "b-2499", priceMinor: 2499, status: "active" },
      { key: "p2500", title: "Boundary Exact 25.00", handle: "b-2500", priceMinor: 2500, status: "active" },
      { key: "p3500", title: "Inside Range 35.00", handle: "b-3500", priceMinor: 3500, status: "active" },
      { key: "p4999", title: "Inside Draft 49.99", handle: "b-4999", priceMinor: 4999, status: "draft" },
      { key: "p5000", title: "Boundary Exact 50.00", handle: "b-5000", priceMinor: 5000, status: "active" },
      { key: "p5001", title: "Boundary Above 50.01", handle: "b-5001", priceMinor: 5001, status: "active" },
    ] as const;

    for (const f of fixtures) {
      const created = await w.ok("POST", "/products", {
        title: f.title,
        handle: f.handle,
        status: f.status,
        tags: ["price-fixture"],
        variants: [{ priceMinor: f.priceMinor, sku: `SKU-${f.key}` }],
      }, 201);
      ids[f.key] = created.id as string;
    }
  });

  after(async () => {
    await w.done();
  });

  test("evaluates two-rule price range with strict exact boundaries and matches saved smart collection membership", async () => {
    const ruleSet = {
      appliedDisjunctively: false,
      rules: [
        { column: "TAG", relation: "EQUALS", condition: "price-fixture" },
        { column: "VARIANT_PRICE", relation: "GREATER_THAN", condition: "25" },
        { column: "VARIANT_PRICE", relation: "LESS_THAN", condition: "50" },
      ],
    };

    const preview = await w.ok("POST", "/collections/preview-rules", { ruleSet });
    assert.equal(preview.totalCount, 2);
    const previewIds = (preview.products as { id: string; minPriceMinor: string }[]).map((p) => p.id).sort();
    assert.deepEqual(previewIds, [ids.p3500, ids.p4999].sort(), "exact $25.00 and $50.00 must be excluded from >25 AND <50");

    // Status filter narrows preview to active products only
    const activeOnly = await w.ok("POST", "/collections/preview-rules", { ruleSet, status: "active" });
    assert.equal(activeOnly.totalCount, 1);
    assert.deepEqual((activeOnly.products as { id: string }[]).map((p) => p.id), [ids.p3500]);

    // Compare preview against actual persisted PUT /collections/:id/rules membership
    const col = await w.ok("POST", "/collections", { title: "Mid Price", handle: "mid-price" }, 201);
    await w.ok("PUT", `/collections/${col.id}/rules`, { expectedVersion: col.version, ruleSet });
    const saved = await w.ok("GET", `/collections/${col.id}`, undefined);
    const savedIds = (saved.products as { id: string }[]).map((p) => p.id).sort();
    assert.deepEqual(savedIds, previewIds, "preview must match actual persisted smart-collection membership");
  });

  test("matches exact boundary prices with EQUALS and OR (appliedDisjunctively: true)", async () => {
    const ruleSet = {
      appliedDisjunctively: true,
      rules: [
        { column: "VARIANT_PRICE", relation: "EQUALS", condition: "25" },
        { column: "VARIANT_PRICE", relation: "EQUALS", condition: "50" },
      ],
    };
    const preview = await w.ok("POST", "/collections/preview-rules", { ruleSet });
    const previewIds = (preview.products as { id: string }[]).map((p) => p.id).sort();
    assert.deepEqual(previewIds, [ids.p2500, ids.p5000].sort());
  });

  test("rejects invalid ruleSet or status with 400", async () => {
    const badRule = await w.admin("POST", "/collections/preview-rules", { ruleSet: { appliedDisjunctively: false, rules: [] } });
    assert.equal(badRule.status, 400);
    const badStatus = await w.admin("POST", "/collections/preview-rules", {
      ruleSet: { appliedDisjunctively: false, rules: [{ column: "TAG", relation: "EQUALS", condition: "x" }] },
      status: "bogus",
    });
    assert.equal(badStatus.status, 400);
  });

  test("refuses a body over the admin body limit with 413, like the other admin routes", async () => {
    const oversize = await w.admin("POST", "/collections/preview-rules", {
      ruleSet: { appliedDisjunctively: false, rules: [{ column: "TAG", relation: "EQUALS", condition: "x" }] },
      padding: "x".repeat(MAX_ADMIN_BODY_BYTES),
    });
    assert.equal(oversize.status, 413);
  });
});
