// Tests for location-scoped inventory reads (GET /products/:id) and writes (PUT /products/:id/options locationStocks).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { inventoryLevels } from "../db/schema.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

describe("admin REST location-scoped inventory in product editor", () => {
  let w: OrderWorld;

  before(async () => {
    w = await orderWorld("adminparity1_locstock");
  });

  after(async () => {
    await w.done();
  });

  test("GET /products/:id exposes per-location levels and PUT /options locationStocks edits one location without clobbering the other", async () => {
    const locsRes = await w.ok("GET", "/locations", undefined);
    const defaultLoc = (locsRes.locations as { id: string; name: string; isDefault: boolean }[]).find((l) => l.isDefault)!;
    const secondLoc = await w.ok("POST", "/locations", { name: "West Warehouse", fulfillsOnlineOrders: true, address: { countryCode: "US" } }, 201);
    const loc1Id = defaultLoc.id;
    const loc2Id = ((secondLoc.location as { id?: string } | undefined)?.id ?? secondLoc.id) as string;

    const prod = await w.ok("POST", "/products", {
      title: "Multi-managed Snowboard",
      handle: "multi-managed-snowboard",
      variants: [
        {
          priceMinor: 12000,
          sku: "SB-MULTI",
          inventoryTracked: true,
          inventoryQuantities: [
            { locationId: loc1Id, availableQuantity: 10 },
            { locationId: loc2Id, availableQuantity: 15 },
          ],
        },
      ],
    }, 201);

    type LevelView = {
      locationId: string;
      locationName: string;
      onHand: number;
      available: number;
      committed: number;
      reserved: number;
      unavailable: number;
    };
    type VariantView = {
      id: string;
      version: number;
      inventoryLevels: LevelView[];
    };

    const initialDetail = await w.ok("GET", `/products/${prod.id}`, undefined);
    const v0 = (initialDetail.variants as VariantView[])[0]!;

    // Seed nonzero committed stock at loc1 and unavailable (damaged) stock at loc2 to mirror real merchant state.
    await w.t.db
      .update(inventoryLevels)
      .set({ committed: 2, damaged: 1 })
      .where(and(eq(inventoryLevels.orgId, w.shop.orgId), eq(inventoryLevels.variantId, v0.id), eq(inventoryLevels.locationId, loc1Id)));
    await w.t.db
      .update(inventoryLevels)
      .set({ safetyStock: 3 })
      .where(and(eq(inventoryLevels.orgId, w.shop.orgId), eq(inventoryLevels.variantId, v0.id), eq(inventoryLevels.locationId, loc2Id)));

    // Read product detail: loc1 has pool=10, committed=2, damaged=1 => onHand=11, available=8, unavailable=1
    // loc2 has pool=15, committed=0, safetyStock=3 => onHand=18, available=15, unavailable=3
    const detail = await w.ok("GET", `/products/${prod.id}`, undefined);
    const dv = (detail.variants as VariantView[])[0]!;
    assert.ok(Array.isArray(dv.inventoryLevels), "GET /products/:id must include per-location inventoryLevels");
    const lv1 = dv.inventoryLevels.find((l) => l.locationId === loc1Id);
    const lv2 = dv.inventoryLevels.find((l) => l.locationId === loc2Id);
    assert.deepEqual(
      { onHand: lv1?.onHand, available: lv1?.available, committed: lv1?.committed, unavailable: lv1?.unavailable },
      { onHand: 11, available: 8, committed: 2, unavailable: 1 },
    );
    assert.deepEqual(
      { onHand: lv2?.onHand, available: lv2?.available, committed: lv2?.committed, unavailable: lv2?.unavailable },
      { onHand: 18, available: 15, committed: 0, unavailable: 3 },
    );

    // Edit ONLY loc1 onHand from 11 -> 17 via locationStocks; loc2 must remain completely untouched (18 onHand, 15 available, 3 unavailable).
    await w.ok("PUT", `/products/${prod.id}/options`, {
      expectedVersion: detail.version,
      options: [{ name: "Title", values: ["Default Title"] }],
      variants: [
        {
          id: dv.id,
          options: [{ name: "Title", value: "Default Title" }],
          priceMinor: 12000,
          sku: "SB-MULTI",
          inventoryTracked: true,
          locationStocks: [{ locationId: loc1Id, onHand: 17 }],
        },
      ],
    });

    const afterEdit = await w.ok("GET", `/products/${prod.id}`, undefined);
    const av = (afterEdit.variants as typeof dv[])[0]!;
    const afterLv1 = av.inventoryLevels.find((l) => l.locationId === loc1Id)!;
    const afterLv2 = av.inventoryLevels.find((l) => l.locationId === loc2Id)!;
    assert.deepEqual(
      { onHand: afterLv1.onHand, available: afterLv1.available, committed: afterLv1.committed, unavailable: afterLv1.unavailable },
      { onHand: 17, available: 14, committed: 2, unavailable: 1 },
    );
    assert.deepEqual(
      { onHand: afterLv2.onHand, available: afterLv2.available, committed: afterLv2.committed, unavailable: afterLv2.unavailable },
      { onHand: 18, available: 15, committed: 0, unavailable: 3 },
    );

    // Price-only edit with empty locationStocks and no aggregate onHand must NOT touch either location.
    await w.ok("PUT", `/products/${prod.id}/options`, {
      expectedVersion: afterEdit.version,
      options: [{ name: "Title", values: ["Default Title"] }],
      variants: [
        {
          id: dv.id,
          options: [{ name: "Title", value: "Default Title" }],
          priceMinor: 13500,
          sku: "SB-MULTI",
          inventoryTracked: true,
          locationStocks: [],
        },
      ],
    });
    const afterPrice = await w.ok("GET", `/products/${prod.id}`, undefined);
    const pv = (afterPrice.variants as typeof dv[])[0]!;
    assert.equal(pv.inventoryLevels.find((l) => l.locationId === loc1Id)!.onHand, 17);
    assert.equal(pv.inventoryLevels.find((l) => l.locationId === loc2Id)!.onHand, 18);

    // Refuses setting loc1 onHand below committed + unavailable (2 + 1 = 3) with 409 and leaves loc2 untouched.
    const refused = await w.admin("PUT", `/products/${prod.id}/options`, {
      expectedVersion: afterPrice.version,
      options: [{ name: "Title", values: ["Default Title"] }],
      variants: [
        {
          id: dv.id,
          options: [{ name: "Title", value: "Default Title" }],
          priceMinor: 13500,
          inventoryTracked: true,
          locationStocks: [{ locationId: loc1Id, onHand: 2 }],
        },
      ],
    });
    assert.equal(refused.status, 409);
  });
});
