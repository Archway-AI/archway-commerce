// Tests for variant mediaId assignment through admin REST (PATCH /variants/:id, POST /products/:id/variants, PUT /products/:id/options).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { variants } from "../db/schema.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

describe("admin REST variant mediaId assignment", () => {
  let w: OrderWorld;

  before(async () => {
    w = await orderWorld("adminparity1_vmedia");
  });

  after(async () => {
    await w.done();
  });

  test("PATCH /variants/:id sets and clears mediaId, and rejects media from another product", async () => {
    const p1 = await w.ok("POST", "/products", { title: "Snowboard", handle: "snowboard-media", variants: [{ priceMinor: 2500 }] }, 201);
    const p2 = await w.ok("POST", "/products", { title: "Other Board", handle: "other-board-media" }, 201);

    await w.ok("PUT", `/products/${p1.id}/media`, {
      media: [
        { originalSource: "https://cdn.example.com/red.png", alt: "Red" },
        { originalSource: "https://cdn.example.com/blue.png", alt: "Blue" },
      ],
      replace: true,
    });
    await w.ok("PUT", `/products/${p2.id}/media`, {
      media: [{ originalSource: "https://cdn.example.com/other.png", alt: "Other" }],
      replace: true,
    });

    const d1 = await w.ok("GET", `/products/${p1.id}`, undefined);
    const d2 = await w.ok("GET", `/products/${p2.id}`, undefined);
    const m1 = (d1.media as { id: string; url: string }[])[0]!;
    const m2 = (d1.media as { id: string; url: string }[])[1]!;
    const otherMedia = (d2.media as { id: string; url: string }[])[0]!;
    const v1 = (d1.variants as { id: string; version: number; mediaId: string | null }[])[0]!;
    assert.equal(v1.mediaId, null);

    // Assign media m1 via PATCH /variants/:id
    const patched = await w.ok("PATCH", `/variants/${v1.id}`, { expectedVersion: v1.version, mediaId: m1.id });
    const afterPatch = await w.ok("GET", `/products/${p1.id}`, undefined);
    assert.equal((afterPatch.variants as { mediaId: string | null }[])[0]!.mediaId, m1.id);

    // Reject media from another product
    const bad = await w.admin("PATCH", `/variants/${v1.id}`, { expectedVersion: patched.version, mediaId: otherMedia.id });
    assert.equal(bad.status, 400);

    // Clear mediaId with null
    await w.ok("PATCH", `/variants/${v1.id}`, { expectedVersion: patched.version, mediaId: null });
    const afterClear = await w.ok("GET", `/products/${p1.id}`, undefined);
    assert.equal((afterClear.variants as { mediaId: string | null }[])[0]!.mediaId, null);

    // Create a new variant with mediaId directly
    const vNew = await w.ok("POST", `/products/${p1.id}/variants`, {
      priceMinor: 9900,
      options: [{ name: "Title", value: "Limited" }],
      mediaId: m2.id,
    }, 201);
    const afterCreate = await w.ok("GET", `/products/${p1.id}`, undefined);
    const foundNew = (afterCreate.variants as { id: string; mediaId: string | null }[]).find((v) => v.id === vNew.id);
    assert.equal(foundNew?.mediaId, m2.id);
  });

  test("PUT /products/:id/options persists 2D Color x Size variants with mediaId and rejects foreign mediaId", async () => {
    const p1 = await w.ok("POST", "/products", { title: "2D Jacket", handle: "2d-jacket" }, 201);
    const p2 = await w.ok("POST", "/products", { title: "Foreign Jacket", handle: "foreign-jacket" }, 201);

    await w.ok("PUT", `/products/${p1.id}/media`, {
      media: [
        { originalSource: "https://cdn.example.com/blk.png", alt: "Black" },
        { originalSource: "https://cdn.example.com/crm.png", alt: "Cream" },
      ],
      replace: true,
    });
    await w.ok("PUT", `/products/${p2.id}/media`, {
      media: [{ originalSource: "https://cdn.example.com/foreign.png", alt: "Foreign" }],
      replace: true,
    });

    const d1 = await w.ok("GET", `/products/${p1.id}`, undefined);
    const d2 = await w.ok("GET", `/products/${p2.id}`, undefined);
    const [mBlack, mCream] = d1.media as { id: string }[];
    const foreignMedia = (d2.media as { id: string }[])[0]!;

    const synced = await w.ok("PUT", `/products/${p1.id}/options`, {
      expectedVersion: d1.version,
      options: [
        { name: "Color", values: ["Black", "Cream"] },
        { name: "Size", values: ["S", "M"] },
      ],
      variants: [
        { options: [{ name: "Color", value: "Black" }, { name: "Size", value: "S" }], priceMinor: 5000, sku: "JK-BLK-S", mediaId: mBlack!.id },
        { options: [{ name: "Color", value: "Black" }, { name: "Size", value: "M" }], priceMinor: 5000, sku: "JK-BLK-M", mediaId: mBlack!.id },
        { options: [{ name: "Color", value: "Cream" }, { name: "Size", value: "S" }], priceMinor: 5200, sku: "JK-CRM-S", mediaId: mCream!.id },
        { options: [{ name: "Color", value: "Cream" }, { name: "Size", value: "M" }], priceMinor: 5200, sku: "JK-CRM-M", mediaId: null },
      ],
    });
    assert.equal((synced.variants as unknown[]).length, 4);

    const readBack = await w.ok("GET", `/products/${p1.id}`, undefined);
    const vars = readBack.variants as { title: string; mediaId: string | null; priceMinor: string; sku: string | null }[];
    assert.deepEqual(
      vars.map((v) => [v.title, v.mediaId, v.priceMinor, v.sku]),
      [
        ["Black / S", mBlack!.id, "5000", "JK-BLK-S"],
        ["Black / M", mBlack!.id, "5000", "JK-BLK-M"],
        ["Cream / S", mCream!.id, "5200", "JK-CRM-S"],
        ["Cream / M", null, "5200", "JK-CRM-M"],
      ],
    );

    // Reject foreign mediaId
    const bad = await w.admin("PUT", `/products/${p1.id}/options`, {
      expectedVersion: readBack.version,
      options: [
        { name: "Color", values: ["Black"] },
        { name: "Size", values: ["S"] },
      ],
      variants: [
        { options: [{ name: "Color", value: "Black" }, { name: "Size", value: "S" }], priceMinor: 5000, mediaId: foreignMedia.id },
      ],
    });
    assert.equal(bad.status, 400);
  });

  test("order detail uses the linked variant image, then the featured product image", async () => {
    const { A, B, orgId } = w.shop;
    const order = await w.place([{ variant: A, quantity: 1 }, { variant: B, quantity: 1 }]);
    const readImages = async (id: string) => {
      const detail = await w.ok("GET", `/orders/${id}`, undefined);
      return Object.fromEntries((detail.lines as { productTitle: string; variantTitle: string; imageUrl: string | null }[])
        .map((line) => [line.variantTitle || line.productTitle, line.imageUrl]));
    };
    assert.deepEqual(await readImages(order.id), { Small: null, Large: null });

    const [{ productId }] = await w.t.db.select({ productId: variants.productId }).from(variants)
      .where(and(eq(variants.orgId, orgId), eq(variants.id, A.id)));
    const featured = "https://catalog.test/featured.png";
    const assigned = "https://catalog.test/variant.png";
    await w.ok("PUT", `/products/${productId}/media`, {
      media: [{ originalSource: featured }, { originalSource: assigned }], replace: true,
    });
    const product = await w.ok("GET", `/products/${productId}`, undefined);
    const catalogVariants = product.variants as { id: string; version: number }[];
    const assignedMedia = (product.media as { id: string; url: string }[]).find((item) => item.url === assigned);
    assert.ok(assignedMedia);
    for (const variant of catalogVariants) {
      await w.ok("PATCH", `/variants/${variant.id}`, {
        expectedVersion: variant.version, sku: variant.id === A.id ? "SMALL" : "LARGE",
        ...(variant.id === A.id ? { mediaId: assignedMedia.id } : {}),
      });
    }
    assert.deepEqual(await readImages(order.id), { Small: assigned, Large: featured });

    const imported = await w.ok("POST", "/orders/import", {
      sourceIdentifier: "line-images", currency: "CAD", processedAt: "2026-01-01T00:00:00Z", financialStatus: "PAID", totalMinor: 3200,
      lineItems: [
        { title: "Imported tee", variantTitle: "Small", sku: "SMALL", quantity: 1, priceMinor: 2000 },
        { title: "Imported tee", variantTitle: "Large", sku: "LARGE", quantity: 1, priceMinor: 1000 },
        { title: "Unlinked item", sku: "MISSING", quantity: 1, priceMinor: 200 },
      ],
    }, 201);
    assert.deepEqual(await readImages(imported.id), { Small: assigned, Large: featured, "Unlinked item": null });
  });
});
