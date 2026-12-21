import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Ctx } from "../context.ts";
import { withOrg } from "../db/org-scope.ts";
import { products, variants } from "../db/schema.ts";
import { createCatalogPort } from "./port.ts";
import { catalogResolvers } from "./resolvers.ts";

test("SKU ordering applies before slicing variants and breaks ties by ID", () => {
  const product = { variants: [
    { sku: "Z", legacyId: "1" },
    { sku: "A", legacyId: "3" },
    { sku: "A", legacyId: "2" },
  ] };
  type Page = { nodes: { legacyId: string }[]; pageInfo: { endCursor: string } };
  const variants = (args: { sortKey: string; first: number; after?: string }) =>
    catalogResolvers.Product.variants(product, args, {} as Ctx, null) as Page;
  const first = variants({ sortKey: "SKU", first: 1 });
  assert.deepEqual(first.nodes.map((v: { legacyId: string }) => v.legacyId), ["2"]);
  const rest = variants({ sortKey: "SKU", first: 2, after: first.pageInfo.endCursor });
  assert.deepEqual(rest.nodes.map((v: { legacyId: string }) => v.legacyId), ["3", "1"]);
});

test("a combined listing orders variants by position, then numeric owner and variant IDs", async t => {
  const fixture = await testDatabase("variantorder");
  t.after(() => fixture.drop());
  const { db } = fixture;
  const { orgId } = await seedShop(db);
  const parent = randomUUID();
  const child = randomUUID();
  await db.insert(products).values([
    { orgId, id: parent, legacyId: 9n, handle: "parent", title: "Parent" },
    { orgId, id: child, legacyId: 20n, handle: "child", title: "Child", combinedListingParentId: parent },
  ]);
  const variant = (productId: string, legacyId: bigint, position: number) => ({
    orgId, id: randomUUID(), productId, legacyId, position, title: String(legacyId), priceMinor: 100n, currency: "CAD",
  });
  await db.insert(variants).values([variant(child, 1n, 2), variant(parent, 30n, 2), variant(parent, 8n, 2), variant(child, 40n, 1)]);
  const [listing, own] = await withOrg(orgId, () => createCatalogPort(db, orgId).products({ ids: [parent, child] }));
  assert.deepEqual(listing?.variants.map(v => v.legacyId), ["40", "8", "30", "1"]);
  assert.deepEqual(own?.variants.map(v => v.legacyId), ["40", "1"]);
});
