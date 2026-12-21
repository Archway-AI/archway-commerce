import assert from "node:assert/strict";
import { test } from "node:test";
import { ADMIN_TOKEN, mockShop, type MockShop } from "../content/test-support.ts";
import { appApi } from "./api.ts";
import { readBulkJsonl } from "./bulk.ts";
import { readInputs } from "./files.ts";
import { emptyDrafts, type Drafts } from "./model.ts";
import { runImport } from "./run.ts";
import { readProductsCsv } from "./shopify-csv.ts";

function products(...rows: string[]) {
  const drafts = emptyDrafts();
  readProductsCsv(["Handle,Title,Collection,Option1 Name,Option1 Value,Variant Inventory Tracker,Variant Inventory Qty,Variant Price", ...rows].join("\n"), "USD", drafts);
  return drafts;
}

async function apply(shop: MockShop, drafts: Drafts) {
  const report = await runImport(drafts, { api: appApi(shop.app, shop.orgId, ADMIN_TOKEN), dryRun: false, by: "test", record: false });
  assert.deepEqual(report.errors, []);
  return report.items;
}

test("a product CSV appends to a manual collection and a complete collection record replaces members", async () => {
  const shop = await mockShop("csv_members");
  try {
    await apply(shop, products("first,First,,Size,Small,shopify,3,2", "second,Second,,Size,Small,shopify,7,4"));
    const complete = { kind: "collection", sourceId: "1901", data: { handle: "capsule", title: "Capsule", descriptionHtml: "<p>Curated</p>",
      sortOrder: "MANUAL", productRefs: ["second", "first"] } };
    await shop.ok("POST", "/imports/records", complete);
    const more = products("third,Third,Capsule,Size,Small,shopify,4,3");
    const members = () => shop.t_pool_rows(`select p.handle, c.description_html from base.cm__collections c
      join base.cm__collection_products cp on (cp.org_id,cp.collection_id)=(c.org_id,c.id)
      join base.cm__products p on (p.org_id,p.id)=(cp.org_id,cp.product_id)
      where c.org_id=$1 and c.handle='capsule' order by cp.position`, [shop.orgId]);
    await apply(shop, more);
    assert.deepEqual(await members(), ["second", "first", "third"].map(handle => ({ handle, description_html: "<p>Curated</p>" })));
    const topics = await shop.topics();
    assert.equal((await apply(shop, more)).find(i => i.kind === "collection")?.action, "unchanged");
    assert.deepEqual(await shop.topics(), topics);
    await shop.ok("POST", "/imports/records", { ...complete, data: { ...complete.data, productRefs: ["second"] } });
    assert.deepEqual((await members()).map(r => r.handle), ["second"]);
    const ruleSet = { appliedDisjunctively: false, rules: [{ column: "TAG", relation: "EQUALS", condition: "blue" }] };
    await shop.ok("POST", "/imports/records", { ...complete, data: { ...complete.data, ruleSet } });
    assert.equal((await apply(shop, more)).find(i => i.kind === "collection")?.action, "skip");
    assert.deepEqual(await members(), []);
    assert.deepEqual((await shop.one("select rule_set from base.cm__collections where org_id=$1 and handle='capsule'", [shop.orgId])).rule_set, ruleSet);
  } finally {
    await shop.dropAll();
  }
});

for (const [label, variantRef] of [["an unknown variant ID", "gid://shopify/ProductVariant/999"], ["a product GID", "gid://shopify/Product/100"]]) {
  test(`a location row with ${label} preserves the exported product stock`, async () => {
    const shop = await mockShop("stock_source");
    try {
      const product = { id: "gid://shopify/Product/200", handle: "stock-source", title: "Stock source", variants: [{
        id: "gid://shopify/ProductVariant/100", sku: "X", selectedOptions: [{ name: "Size", value: "Small" }], price: "4.00", inventoryQuantity: 3,
      }] };
      const inventory = (id: string) => ({ id: "gid://shopify/InventoryItem/10", variant: {
        id, product: { handle: "stock-source" }, sku: "X", selectedOptions: [{ name: "Size", value: "Small" }],
      }, inventoryLevels: [{ id: "gid://shopify/InventoryLevel/11", location: { name: "Satellite" }, quantities: [{ name: "on_hand", quantity: 30 }] }] });
      const read = (id: string) => readInputs({ bulk: ["input"] }, "USD", () => JSON.stringify(product) + "\n" + JSON.stringify(inventory(id))).drafts;
      const bad = read(variantRef);
      const preview = await runImport(bad, { api: appApi(shop.app, shop.orgId, ADMIN_TOKEN), dryRun: true, by: "test" });
      assert.equal(preview.items.find(i => i.kind === "inventory")?.action, "skip");
      const rows = await apply(shop, bad);
      const stock = async () => (await shop.ok("GET", "/products?handle=stock-source")).product.variants[0].onHand;
      assert.equal(await stock(), 3);
      assert.equal(rows.find(i => i.kind === "inventory")?.action, "skip");
      for (const [ref, action] of [["100", "create"], ["gid://shopify/ProductVariant/100", "unchanged"]]) {
        const valid = read(ref);
        assert.equal((await apply(shop, valid)).find(i => i.kind === "inventory")?.action, action);
        assert.equal((await shop.one(`select l.on_hand from base.cm__inventory_levels l
          join base.cm__locations loc on (loc.org_id,loc.id)=(l.org_id,l.location_id)
          join base.cm__variants v on (v.org_id,v.id)=(l.org_id,l.variant_id)
          where l.org_id=$1 and loc.name='Satellite' and v.shopify_id='100'`, [shop.orgId])).on_hand, 30);
      }
    } finally {
      await shop.dropAll();
    }
  });
}

test("an unresolved bulk inventory variant cannot use options from an unrelated product", async () => {
  const shop = await mockShop("inventory_identity");
  try {
    await apply(shop, products("first,First,,Size,Small,shopify,3,2", "second,Second,,Size,Small,shopify,7,4"));
    const { name } = await shop.one(`select loc.name from base.cm__locations loc
      join base.cm__inventory_levels l on (l.org_id,l.location_id)=(loc.org_id,loc.id)
      join base.cm__variants v on (v.org_id,v.id)=(l.org_id,l.variant_id)
      join base.cm__products p on (p.org_id,p.id)=(v.org_id,v.product_id)
      where p.org_id=$1 and p.handle='first'`, [shop.orgId]);
    const stock = async () => (await shop.t_pool_rows(`select l.on_hand from base.cm__inventory_levels l
      join base.cm__variants v on (v.org_id,v.id)=(l.org_id,l.variant_id)
      join base.cm__products p on (p.org_id,p.id)=(v.org_id,v.product_id)
      where p.org_id=$1 and p.handle in ('first','second') order by p.handle`, [shop.orgId])).map(r => r.on_hand);
    const file = (handle?: string, size = "Small") => {
      const drafts = emptyDrafts();
      readBulkJsonl(JSON.stringify({ id: "gid://shopify/InventoryItem/999", variant: {
        id: "gid://shopify/ProductVariant/999", product: handle ? { handle } : undefined, selectedOptions: [{ name: "Size", value: size }],
      }, inventoryLevels: [{ id: "gid://shopify/InventoryLevel/999", location: { name }, quantities: [{ name: "on_hand", quantity: 30 }] }] }), "USD", drafts);
      return drafts;
    };
    assert.deepEqual(await stock(), [3, 7]);
    for (const row of [file(), file("first", "Large")]) {
      const [item] = await apply(shop, row);
      assert.equal(item.action, "skip");
      assert.match(item.detail ?? "", /variant/i);
      assert.deepEqual(await stock(), [3, 7]);
    }
    assert.equal((await apply(shop, file("second")))[0].action, "update");
    assert.deepEqual(await stock(), [3, 30]);
  } finally {
    await shop.dropAll();
  }
});
