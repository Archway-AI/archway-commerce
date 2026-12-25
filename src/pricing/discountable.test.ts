// Generic non-discountable products and lines: Wasm pricing engine, Admin product CRUD,
// cart pricing (code + automatic discounts), and checkout snapshot enforcement.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart, readCart } from "../cart/cart.ts";
import { startCheckout, type SnapshotLine } from "../checkout/start.ts";
import { checkouts, products, variants } from "../db/schema.ts";
import { gid } from "../format.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { priceRequest } from "./engine.ts";

describe("generic non-discountable products and lines", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("disc", { stockA: 20 }); });
  after(async () => { await w.done(); });

  test("pricing engine Wasm excludes discountable: false lines from built-in discounts while defaulting omitted lines to true", () => {
    const out = priceRequest({
      currency: "USD",
      now: 1_700_000_000,
      lines: [
        { id: "l-nondisc", quantity: 1, unitMinor: 5000n, productId: "p-addon", discountable: false },
        { id: "l-disc", quantity: 1, unitMinor: 2000n, productId: "p-main" },
      ],
      codes: ["SAVE25"],
      discounts: [
        { id: "d-code", method: "code", code: "SAVE25", kind: "percentage", class: "order", basisPoints: 2500 },
        { id: "d-auto", method: "automatic", kind: "percentage", class: "product", appliesTo: "products", productIds: ["p-addon"], basisPoints: 5000 },
      ],
    });
    assert.equal(out.discountMinor, 500n);
    assert.equal(out.lines[0].totalMinor, 5000n);
    assert.deepEqual(out.lines[0].allocations, []);
    assert.equal(out.lines[1].totalMinor, 1500n);
  });

  test("Admin product CRUD defaults discountable=true, supports discountable=false, and persists through list/detail/patch", async () => {
    const createdDefault = await w.ok("POST", "/products", {
      title: "Standard Item",
      handle: "standard-item",
      variants: [{ priceMinor: 2500, sku: "STD-1" }],
    }, 201);
    const defaultDetail = await w.ok("GET", `/products/${createdDefault.id}`, undefined);
    assert.equal(defaultDetail.discountable, true);

    const createdNonDisc = await w.ok("POST", "/products", {
      title: "Service Add-On",
      handle: "service-add-on",
      discountable: false,
      variants: [{ priceMinor: 1500, sku: "ADDON-1", inventoryTracked: false }],
    }, 201);
    const nonDiscDetail = await w.ok("GET", `/products/${createdNonDisc.id}`, undefined);
    assert.equal(nonDiscDetail.discountable, false);

    const listed = await w.ok("GET", "/products", undefined);
    const found = listed.products.find((p: any) => p.id === createdNonDisc.id);
    assert.equal(found?.discountable, false);

    // Handle lookup (readProductView in importer/read.ts) also exposes discountable.
    const byHandle = await w.ok("GET", "/products?handle=service-add-on", undefined);
    assert.equal(byHandle.product.discountable, false);
    const defaultByHandle = await w.ok("GET", "/products?handle=standard-item", undefined);
    assert.equal(defaultByHandle.product.discountable, true);

    // Toggle back to true, then back to false.
    const patched = await w.ok("PATCH", `/products/${createdNonDisc.id}`, {
      expectedVersion: nonDiscDetail.version,
      discountable: true,
    });
    assert.equal((await w.ok("GET", `/products/${createdNonDisc.id}`, undefined)).discountable, true);

    await w.ok("PATCH", `/products/${createdNonDisc.id}`, {
      expectedVersion: patched.version,
      discountable: false,
    });
    assert.equal((await w.ok("GET", `/products/${createdNonDisc.id}`, undefined)).discountable, false);
  });

  test("cart pricing and checkout start exclude non-discountable products from both code and automatic discounts", async () => {
    // Create one non-discountable product ($40.00) and one discountable product ($20.00).
    const addon = await w.ok("POST", "/products", {
      title: "Non-Discountable Add-On",
      handle: "non-discountable-addon",
      status: "active",
      discountable: false,
      variants: [{ priceMinor: 4000, sku: "ND-40", inventoryTracked: false }],
    }, 201);
    const main = await w.ok("POST", "/products", {
      title: "Discountable Item",
      handle: "discountable-item",
      status: "active",
      discountable: true,
      variants: [{ priceMinor: 2000, sku: "OK-20", inventoryTracked: false }],
    }, 201);

    // Create a 20% order code discount and a 10% automatic product discount targeting the non-discountable product.
    await w.ok("POST", "/discounts", {
      method: "code",
      code: "P1SAVE20",
      title: "20% Off Order",
      kind: "percentage",
      class: "order",
      percentOff: "20.00",
    }, 201);
    await w.ok("POST", "/discounts", {
      method: "automatic",
      title: "Auto Add-On 10%",
      kind: "percentage",
      class: "product",
      appliesTo: "products",
      productIds: [addon.id],
      percentOff: "10.00",
    }, 201);

    const [addonVar] = await w.t.db.select().from(variants).where(and(eq(variants.orgId, w.shop.orgId), eq(variants.id, addon.variants[0])));
    const [mainVar] = await w.t.db.select().from(variants).where(and(eq(variants.orgId, w.shop.orgId), eq(variants.id, main.variants[0])));
    const addonGid = gid("ProductVariant", addonVar.legacyId);
    const mainGid = gid("ProductVariant", mainVar.legacyId);

    const ctx = { db: w.t.db, orgId: w.shop.orgId, country: "US", language: "EN" };

    // 1) Cart with ONLY the non-discountable product: code is not applicable and automatic discount does not apply.
    const onlyAddon = await writeCart(ctx, {
      kind: "create",
      input: { lines: [{ merchandiseId: addonGid, quantity: 1 }], discountCodes: ["P1SAVE20"] },
    });
    assert.ok(onlyAddon.cart);
    assert.equal(onlyAddon.cart.pricing.discountMinor, 0n);
    assert.equal(onlyAddon.cart.pricing.totalMinor, 4000n);
    assert.equal(onlyAddon.cart.pricing.discountCodes[0].applicable, false);

    // 2) Mixed cart: 20% applies ONLY to the $20.00 main item ($4.00 off), NOT to the $40.00 add-on.
    const mixed = await writeCart(ctx, {
      kind: "create",
      input: {
        lines: [
          { merchandiseId: addonGid, quantity: 1 },
          { merchandiseId: mainGid, quantity: 1 },
        ],
        discountCodes: ["P1SAVE20"],
      },
    });
    assert.ok(mixed.cart);
    assert.equal(mixed.cart.pricing.subtotalMinor, 6000n);
    assert.equal(mixed.cart.pricing.discountMinor, 400n);
    assert.equal(mixed.cart.pricing.totalMinor, 5600n);
    const addonLine = mixed.cart.entries.find((e) => e.variant.id === addonVar.id)!;
    const mainLine = mixed.cart.entries.find((e) => e.variant.id === mainVar.id)!;
    const addonCost = mixed.cart.pricing.lines.find((l) => l.id === addonLine.line.id)!;
    const mainCost = mixed.cart.pricing.lines.find((l) => l.id === mainLine.line.id)!;
    assert.equal(addonCost.totalMinor, 4000n);
    assert.equal(mainCost.totalMinor, 1600n);

    // Verify readCart produces identical pricing.
    const cartId = `gid://shopify/Cart/${mixed.cart.credentials.token}?key=${mixed.cart.credentials.key}`;
    const reread = await readCart(ctx, cartId);
    assert.ok(reread);
    assert.equal(reread.pricing.discountMinor, 400n);

    // 3) Start checkout and verify snapshot preserves non-discountable exclusion.
    const started = await startCheckout(w.t.db, { ...w.checkout, stripe: w.stripe }, mixed.cart.credentials.token, mixed.cart.credentials.key);
    assert.equal(started.kind, "page");
    const [ck] = await w.t.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.id, started.checkout.checkoutId)));
    assert.equal(ck.discountMinor, 400n);
    const snapLines = ck.lines as SnapshotLine[];
    const snapAddon = snapLines.find((l) => l.variantId === addonVar.id)!;
    const snapMain = snapLines.find((l) => l.variantId === mainVar.id)!;
    assert.equal(snapAddon.discountMinor, "0");
    assert.deepEqual(snapAddon.discountsApplying, []);
    assert.equal(snapMain.discountMinor, "400");
    assert.ok((snapMain.discountsApplying?.length ?? 0) > 0);
    assert.equal(snapAddon.discountable, false);

    // P2-2: Stripe payment session uses net line pricing (no session-level merchandise coupon) so Stripe Tax
    // never spreads the merchandise discount onto non-discountable items.
    const stripeSession = w.stripe.sessions.get(started.sessionId)!;
    assert.equal(stripeSession.params.discounts, undefined, "no session-level merchandise coupon when non-discountable lines are present");
    const stripeAddon = stripeSession.params.line_items!.find((li) => li.price_data?.product_data?.metadata?.variant_id === addonVar.id)!;
    const stripeMain = stripeSession.params.line_items!.find((li) => li.price_data?.product_data?.metadata?.variant_id === mainVar.id)!;
    assert.equal(stripeAddon.quantity, 1);
    assert.equal(stripeAddon.price_data?.unit_amount, 4000);
    assert.equal(stripeMain.quantity, 1);
    assert.equal(stripeMain.price_data?.unit_amount, 1600);
  });
});
