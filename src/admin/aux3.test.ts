// Engine tests for HTML sanitization on descriptionHtml, media upload & files list,
// governed bulk tags/status, product option-and-variant grid sync, customer notes/tags, and shop timezone.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { inventoryLevels, outbox } from "../db/schema.ts";
import { ACTIONS } from "../governance/actions.ts";
import type { ActionName } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { createKey } from "../governance/keys.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { sanitizeHtml } from "./sanitize.ts";

const AUX3_ACTIONS = [
  "cm.tags.bulk_update",
  "cm.product.bulk_status",
  "cm.order.bulk_status",
  "cm.product_options.set",
] as const;

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("AUX3 engine endpoints", () => {
  test("every new action is registered, moves no money, is level 2, and has an executor", () => {
    const executors = buildExecutors({});
    for (const name of AUX3_ACTIONS as readonly ActionName[]) {
      assert.equal(ACTIONS[name].movesMoney, false, name);
      assert.equal(DEFAULT_RULES[name].level, 2, name);
      assert.equal(typeof executors[name], "function", name);
    }
  });

  test("sanitizeHtml keeps safe formatting and strips scripts, event handlers, and javascript URLs", () => {
    const dirty = `<p onclick="alert(1)">Hello <strong>world</strong>!</p><script>alert(2)</script><a href="javascript:evil()">bad</a><a href="https://example.com" target="_blank">good</a><iframe src="https://evil.test"></iframe>`;
    const clean = sanitizeHtml(dirty);
    assert.ok(clean.includes("<p>Hello <strong>world</strong>!</p>"));
    assert.ok(!clean.includes("script"));
    assert.ok(!clean.includes("onclick"));
    assert.ok(!clean.includes("javascript:"));
    assert.ok(!clean.includes("iframe"));
    assert.ok(clean.includes('<a href="https://example.com/" target="_blank" rel="noopener noreferrer">good</a>'));
  });

  describe("through the real app", () => {
    let w: OrderWorld;
    let ownerKey: string;
    const get = (path: string) => w.ok("GET", path, undefined);
    const topics = async (topic: string) =>
      (await w.t.db.select().from(outbox).where(and(eq(outbox.orgId, w.shop.orgId), eq(outbox.topic, topic)))).map(
        (r) => r.payload as Record<string, unknown>,
      );

    before(async () => {
      w = await orderWorld("aux3");
      ownerKey = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "AUX3 Owner" })).key;
    });
    after(async () => {
      await w.done();
    });

    test("product descriptionHtml is sanitized on save and plain description is derived", async () => {
      const created = await w.ok("POST", "/products", {
        title: "Rich Text Tee",
        handle: "rich-text-tee",
        descriptionHtml: '<p>Soft <em>cotton</em></p><script>steal()</script><a href="https://archway.example/care">Care</a>',
      }, 201);
      const got = await get(`/products/${created.id}`);
      assert.ok((got.descriptionHtml as string).includes("<p>Soft <em>cotton</em></p>"));
      assert.ok(!(got.descriptionHtml as string).includes("script"));
      assert.equal(got.description, "Soft cotton Care");
    });

    test("media upload stores image through port, lists files, attaches to product with replace, and serves bytes", async () => {
      const uploaded = await w.ok("POST", "/media/upload", {
        filename: "studio-tee.png",
        contentType: "image/png",
        dataBase64: TINY_PNG_B64,
        alt: "Front view",
      }, 201);
      assert.ok(typeof uploaded.url === "string" && (uploaded.url as string).includes("/media/"));

      const fileList = await get("/files");
      assert.ok((fileList.files as { id: string; url: string }[]).some((f) => f.id === uploaded.id && f.url === uploaded.url));

      // Serve the uploaded image back through GET /media/:orgId/:filename
      const pathname = new URL(uploaded.url as string).pathname;
      const served = await w.app.request(`http://localhost${pathname}`);
      assert.equal(served.status, 200);
      assert.equal(served.headers.get("content-type"), "image/png");
      assert.equal(served.headers.get("x-content-type-options"), "nosniff");

      // Attach to product and read back on both product detail and product list
      const product = await w.ok("POST", "/products", { title: "Photo Mug", handle: "photo-mug" }, 201);
      await w.ok("PUT", `/products/${product.id}/media`, {
        media: [{ originalSource: uploaded.url, alt: "Studio mug" }],
        replace: true,
      });
      const detail = await get(`/products/${product.id}`);
      assert.equal(detail.imageUrl, uploaded.url);
      assert.equal((detail.media as { url: string }[]).length, 1);

      const listed = await get("/products");
      const found = (listed.products as { id: string; imageUrl: string | null }[]).find((p) => p.id === product.id);
      assert.equal(found?.imageUrl, uploaded.url);

      // Remove via replace: true with empty list
      await w.ok("PUT", `/products/${product.id}/media`, { media: [], replace: true });
      const afterRemove = await get(`/products/${product.id}`);
      assert.equal(afterRemove.imageUrl, null);
      assert.equal((afterRemove.media as unknown[]).length, 0);
    });

    test("product options and variants sync generates Cartesian grid, updates stock/prices/SKUs, and exposes options on GET", async () => {
      const product = await w.ok("POST", "/products", { title: "Grid Hoodie", handle: "grid-hoodie" }, 201);
      const sync1 = await w.ok("PUT", `/products/${product.id}/options`, {
        expectedVersion: product.version,
        options: [
          { name: "Size", values: ["S", "M"] },
          { name: "Color", values: ["Black", "Cream"] },
        ],
        variants: [
          { options: [{ name: "Size", value: "S" }, { name: "Color", value: "Black" }], priceMinor: 4500, sku: "HD-S-BLK", onHand: 10 },
          { options: [{ name: "Size", value: "S" }, { name: "Color", value: "Cream" }], priceMinor: 4500, sku: "HD-S-CRM", onHand: 8 },
          { options: [{ name: "Size", value: "M" }, { name: "Color", value: "Black" }], priceMinor: 4800, sku: "HD-M-BLK", onHand: 0 },
          { options: [{ name: "Size", value: "M" }, { name: "Color", value: "Cream" }], priceMinor: 4800, sku: "HD-M-CRM", onHand: 0 },
        ],
      });
      assert.equal((sync1.variants as unknown[]).length, 4);

      const detail = await get(`/products/${product.id}`);
      assert.deepEqual(
        (detail.options as { name: string; values: { name: string }[] }[]).map((o) => [o.name, o.values.map((v) => v.name)]),
        [["Size", ["S", "M"]], ["Color", ["Black", "Cream"]]],
      );
      const v0 = (detail.variants as { id: string; title: string; sku: string; priceMinor: string; onHand: number; selectedOptions: { name: string; value: string }[] }[])[0];
      assert.equal(v0.title, "S / Black");
      assert.equal(v0.sku, "HD-S-BLK");
      assert.equal(v0.priceMinor, "4500");
      assert.equal(v0.onHand, 10);
      assert.deepEqual(v0.selectedOptions, [{ name: "Size", value: "S" }, { name: "Color", value: "Black" }]);

      // Update existing variant price/stock and drop unstocked M variants
      const sync2 = await w.ok("PUT", `/products/${product.id}/options`, {
        expectedVersion: detail.version,
        options: [
          { name: "Size", values: ["S"] },
          { name: "Color", values: ["Black", "Cream"] },
        ],
        variants: [
          { id: v0.id, options: [{ name: "Size", value: "S" }, { name: "Color", value: "Black" }], priceMinor: 4900, sku: "HD-S-BLK-2", onHand: 20 },
          { options: [{ name: "Size", value: "S" }, { name: "Color", value: "Cream" }], priceMinor: 4500, sku: "HD-S-CRM", onHand: 8 },
        ],
      });
      assert.equal((sync2.variants as unknown[]).length, 2);
      const after2 = await get(`/products/${product.id}`);
      const kept = (after2.variants as { id: string; priceMinor: string; sku: string; onHand: number }[]).find((v) => v.id === v0.id);
      assert.deepEqual([kept?.priceMinor, kept?.sku, kept?.onHand], ["4900", "HD-S-BLK-2", 20]);

      // Refuses removing a variant that already has stock ledger history with 409 userErrors
      const blocked = await w.admin("PUT", `/products/${product.id}/options`, {
        expectedVersion: after2.version,
        options: [{ name: "Size", values: ["S"] }, { name: "Color", values: ["Black"] }],
        variants: [
          { id: v0.id, options: [{ name: "Size", value: "S" }, { name: "Color", value: "Black" }], priceMinor: 4900, sku: "HD-S-BLK-2", onHand: 20 },
        ],
      });
      assert.equal(blocked.status, 409);
      assert.ok(Array.isArray(blocked.json.userErrors));
      assert.deepEqual(await w.violations(), [], "stock invariants hold after option sync");
    });

    test("option sync stores the barcode and tracked flag the variant grid sends, and still refuses an unknown field", async () => {
      const product = await w.ok("POST", "/products", { title: "Barcode Tee", handle: "barcode-tee" }, 201);
      const one = { options: [{ name: "Title", value: "Default Title" }], priceMinor: 2500, sku: "BC-TEE", onHand: 4 };
      await w.ok("PUT", `/products/${product.id}/options`, {
        expectedVersion: product.version,
        options: [{ name: "Title", values: ["Default Title"] }],
        variants: [{ ...one, barcode: " 0123456789012 ", inventoryTracked: false }],
      });
      const detail = await get(`/products/${product.id}`);
      const v = (detail.variants as { id: string; barcode: string | null; inventoryTracked: boolean }[])[0];
      assert.deepEqual([v.barcode, v.inventoryTracked], ["0123456789012", false]);
      const levels = await w.t.db.select().from(inventoryLevels).where(eq(inventoryLevels.variantId, v.id));
      assert.equal(levels.length, 0, "an untracked variant keeps no stock level");
      assert.deepEqual(await w.violations(), []);
      const refused = await w.admin("PUT", `/products/${product.id}/options`, {
        expectedVersion: detail.version,
        options: [{ name: "Title", values: ["Default Title"] }],
        variants: [{ ...one, id: v.id, colour: "red" }],
      });
      assert.equal(refused.status, 400);
      assert.equal(refused.json.userErrors[0].code, "UNKNOWN_FIELD");
    });

    test("bulk tags and bulk status work across orders, products, and customers", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      const p1 = await w.ok("POST", "/products", { title: "Bulk One", handle: "bulk-one", status: "draft" }, 201);
      const p2 = await w.ok("POST", "/products", { title: "Bulk Two", handle: "bulk-two", status: "draft" }, 201);
      const cust = await w.ok("POST", "/customers", { email: "bulk.vip@example.com", firstName: "Maya", note: "Initial", tags: ["early"] }, 201);

      // Customer note & tags editable via cm.customer.update
      const custDetail1 = await get(`/customers/${cust.id}`);
      assert.equal(custDetail1.note, "Initial");
      assert.deepEqual(custDetail1.tags, ["early"]);
      await w.ok("PATCH", `/customers/${cust.id}`, { expectedVersion: custDetail1.version, note: "VIP buyer", tags: ["early", "vip"] });
      const custDetail2 = await get(`/customers/${cust.id}`);
      assert.equal(custDetail2.note, "VIP buyer");
      assert.deepEqual(custDetail2.tags, ["early", "vip"]);

      // Bulk tags on orders, products, customers
      const ordTagAdd = await w.ok("POST", "/tags/bulk", { resource: "order", ids: [order.id], addTags: ["priority", "gift"] });
      assert.equal(ordTagAdd.updated, 1);
      const ordAfterAdd = await get(`/orders/${order.number}`);
      assert.deepEqual(ordAfterAdd.order.tags, ["priority", "gift"]);

      await w.ok("POST", "/tags/bulk", { resource: "order", ids: [order.id], removeTags: ["gift"] });
      const ordAfterRemove = await get(`/orders/${order.number}`);
      assert.deepEqual(ordAfterRemove.order.tags, ["priority"]);

      await w.ok("POST", "/tags/bulk", { resource: "product", ids: [p1.id, p2.id], addTags: ["summer"] });
      assert.deepEqual((await get(`/products/${p1.id}`)).tags, ["summer"]);

      await w.ok("POST", "/tags/bulk", { resource: "customer", ids: [cust.id], addTags: ["wholesale"], removeTags: ["early"] });
      assert.deepEqual((await get(`/customers/${cust.id}`)).tags, ["vip", "wholesale"]);

      // Bulk product status
      const bulkProd = await w.ok("POST", "/products/bulk-status", { ids: [p1.id, p2.id], status: "active" });
      assert.equal(bulkProd.updated, 2);
      assert.equal((await get(`/products/${p1.id}`)).status, "active");

      // Bulk order archive / unarchive
      const bulkClose = await w.ok("POST", "/orders/bulk-status", { ids: [order.id], action: "close" });
      assert.equal(bulkClose.updated, 1);
      assert.equal((await get(`/orders/${order.number}`)).order.status, "closed");
      const bulkOpen = await w.ok("POST", "/orders/bulk-status", { ids: [order.id], action: "open" });
      assert.equal(bulkOpen.updated, 1);
      assert.equal((await get(`/orders/${order.number}`)).order.status, "open");
    });

    test("shop timezone can be read, updated, exposed on /me, and rejects invalid timezones", async () => {
      // One store-details API (src/shop/details.ts): Shopify's Shop.ianaTimezone, null until set; /me falls back to UTC.
      const initial = await get("/shop");
      assert.equal(initial.ianaTimezone, null);

      const updated = await w.ok("PATCH", "/shop", { ianaTimezone: "America/New_York" });
      assert.equal(updated.ianaTimezone, "America/New_York");

      const meRes = await w.app.request("http://localhost/admin/v1/me", { headers: { authorization: `Bearer ${ownerKey}` } });
      assert.equal(meRes.status, 200);
      const me = (await meRes.json()) as { org: { timezone: string } };
      assert.equal(me.org.timezone, "America/New_York");

      const bad = await w.admin("PATCH", "/shop", { ianaTimezone: "Mars/Olympus" });
      assert.equal(bad.status, 400);
      assert.ok((await topics("shop/update")).some((p) => p.ianaTimezone === "America/New_York"));
    });
  });
});
