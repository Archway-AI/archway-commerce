// The generated catalogue is a valid Shopify product CSV: the importer reads it with no errors, handles and SKUs are unique, and it is the same every time.
import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyDrafts } from "../../src/importer/model.ts";
import { readProductsCsv } from "../../src/importer/shopify-csv.ts";
import { CATEGORY, productsCsv, products } from "./catalogue.ts";

test("the catalogue has about 60 products and the importer reads every row", () => {
  const drafts = emptyDrafts();
  readProductsCsv(productsCsv(), "USD", drafts);
  assert.deepEqual(drafts.errors, []);
  assert.ok(drafts.products.length >= 58 && drafts.products.length <= 64, `${drafts.products.length} products`);
  const skus = drafts.products.flatMap((p) => p.variants.map((v) => v.sku));
  assert.equal(new Set(skus).size, skus.length, "SKUs are unique");
  assert.equal(new Set(drafts.products.map((p) => p.handle)).size, drafts.products.length);
  for (const p of drafts.products) {
    assert.ok(p.variants.length >= 1 && p.variants.length <= 15, `${p.handle} has ${p.variants.length} variants`);
    assert.ok(p.metafields.length === 3, `${p.handle} has its three custom fields`);
  }
});

test("it has sales, two stock policies, a draft, a sold-out product, images and categories", () => {
  const drafts = emptyDrafts();
  readProductsCsv(productsCsv(), "USD", drafts);
  const variants = drafts.products.flatMap((p) => p.variants);
  assert.ok(variants.some((v) => v.compareAtMinor !== null && v.compareAtMinor > v.priceMinor), "a variant is on sale");
  assert.ok(variants.some((v) => v.inventoryPolicy === "continue"));
  assert.ok(drafts.products.some((p) => p.status === "draft"));
  assert.ok(drafts.products.some((p) => p.variants.every((v) => v.onHand === 0)));
  assert.ok(drafts.products.filter((p) => p.media.length >= 2).length >= 20, "most products have two or more pictures");
  assert.ok(drafts.products.every((p) => p.media.length >= 1), "every product has a picture");
  assert.ok(new Set(products().map((p) => p.category)).size >= 12);
  for (const id of Object.values(CATEGORY)) assert.match(id, /^[a-z]{2}(-\d+)*$/);
});

test("the same input gives the same bytes", () => {
  assert.equal(productsCsv(), productsCsv());
});
