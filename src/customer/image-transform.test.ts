// The Customer Account API's Image.url(transform:) and transformedSrc(...) on an order's line image, through the shop's own image
// transform: none, imgproxy (extensionless unless a type is asked, so it negotiates AVIF/WebP) and cloudflare. Same resolvers as the
// Storefront and Admin GraphQL APIs (src/storage/image-resolvers.ts).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { FakeStripe, beginCheckout, deliver, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { inventoryLevels, media, orders, shopSettingsRows, variants } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { invalidateShopSettings } from "../shop/settings.ts";
import { customerApp, newClient, query, signIn } from "./test-support.ts";
import type { Client, CustomerTestApp } from "./test-support.ts";

const STORED = "https://media.shop.test/line.jpg";
const STORED_B64 = Buffer.from(STORED).toString("base64url");
const ORDER = `query($id: ID!) { order(id: $id) { lineItems(first: 5) { nodes { image {
  url plain: url(transform: {}) small: url(transform: { maxWidth: 100, maxHeight: 50, crop: TOP, scale: 2, preferredContentType: WEBP })
  wide: url(transform: { maxWidth: 300 }) old: transformedSrc(maxWidth: 120) src originalSrc
} } } } }`;

describe("customer account: Image.url(transform:)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let c: CustomerTestApp;
  let client: Client;
  let restoreLog: () => void;
  let token: string;
  let orderId: string;

  const useTransform = async (settings: Record<string, string>) => {
    await t.db.insert(shopSettingsRows).values({ orgId: shop.orgId, settings })
      .onConflictDoUpdate({ target: shopSettingsRows.orgId, set: { settings } });
    invalidateShopSettings(t.db, shop.orgId);
  };
  const lineImage = async () => {
    const res = await query(c, token, ORDER, { id: orderId });
    assert.equal(res.json.errors, undefined, JSON.stringify(res.json.errors));
    return res.json.data.order.lineItems.nodes[0].image;
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("acct_img");
    shop = await seedShop(t.db);
    await t.db.update(inventoryLevels).set({ onHand: 1000 }).where(eq(inventoryLevels.orgId, shop.orgId));
    const [variant] = await t.db.select({ productId: variants.productId }).from(variants).where(and(eq(variants.orgId, shop.orgId), eq(variants.id, shop.B.id)));
    await t.db.insert(media).values({
      orgId: shop.orgId, id: randomUUID(), legacyId: 7001n, imageLegacyId: 7101n, productId: variant.productId,
      position: 0, kind: "image", url: STORED, alt: "Line", width: 800, height: 1000, mimeType: "image/jpeg",
    });
    stripe = new FakeStripe();
    c = customerApp(t.db, stripe);
    client = await newClient(t.db, shop.orgId);

    const email = "images@example.com";
    const started = await beginCheckout(c.app, shop, stripe, [{ variant: shop.B, quantity: 1 }], [], email);
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor),
      paymentStatus: "paid", email, paymentIntent: "pi_test_acct_img",
    }));
    assert.equal((await deliver(c.app, shop.orgId, event)).status, 200);
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));
    assert.ok(order);
    token = (await signIn(c, client, email)).tokens.access_token;
    const listed = await query(c, token, "{ customer { orders(first: 1) { nodes { id } } } }");
    orderId = listed.json.data.customer.orders.nodes[0].id;
  });
  after(async () => {
    restoreLog();
    await t?.drop();
  });

  test("no transform chosen: every field answers the stored URL, as Shopify's best effort", async () => {
    const image = await lineImage();
    assert.deepEqual(image, { url: STORED, plain: STORED, small: STORED, wide: STORED, old: STORED, src: STORED, originalSrc: STORED });
  });

  test("imgproxy: url(transform:) and transformedSrc(...) resize; extensionless unless a type is asked", async () => {
    await useTransform({ "media.transform": "imgproxy", "media.imgproxyUrl": "https://img.shop.test" });
    const image = await lineImage();
    assert.equal(image.small, `https://img.shop.test/insecure/rs:fill:200:100:0/g:no/${STORED_B64}.webp`);
    assert.equal(image.wide, `https://img.shop.test/insecure/rs:fit:300:0:0/${STORED_B64}`);
    assert.equal(image.old, `https://img.shop.test/insecure/rs:fit:120:0:0/${STORED_B64}`);
    assert.deepEqual([image.url, image.plain, image.src, image.originalSrc], [STORED, STORED, STORED, STORED]);
  });

  test("cloudflare, with and without the deployment's auto-format", async () => {
    await useTransform({ "media.transform": "cloudflare", "media.cloudflareZoneUrl": "https://shop.test" });
    assert.equal((await lineImage()).wide, `https://shop.test/cdn-cgi/image/width=300,fit=scale-down/${STORED}`);
    const saved = process.env.ARCHWAY_IMAGE_AUTO_FORMAT;
    process.env.ARCHWAY_IMAGE_AUTO_FORMAT = "1";
    try {
      const image = await lineImage();
      assert.equal(image.wide, `https://shop.test/cdn-cgi/image/width=300,fit=scale-down,format=auto/${STORED}`);
      assert.equal(image.small, `https://shop.test/cdn-cgi/image/width=200,height=100,fit=cover,gravity=top,format=webp/${STORED}`);
    } finally {
      if (saved === undefined) delete process.env.ARCHWAY_IMAGE_AUTO_FORMAT; else process.env.ARCHWAY_IMAGE_AUTO_FORMAT = saved;
    }
  });

  test("an out-of-range maxWidth or scale is BAD_USER_INPUT", async () => {
    for (const [field, message] of [
      ["url(transform: { maxWidth: 6000 })", /maxWidth must be an integer between 1 and 5760/],
      ["url(transform: { maxWidth: 100, scale: 4 })", /scale must be an integer between 1 and 3/],
      ["transformedSrc(maxWidth: 0)", /maxWidth must be an integer between 1 and 5760/],
    ] as const) {
      const res = await query(c, token, `query($id: ID!) { order(id: $id) { lineItems(first: 5) { nodes { image { ${field} } } } } }`, { id: orderId });
      assert.equal(res.json.errors?.[0]?.extensions?.code, "BAD_USER_INPUT", JSON.stringify(res.json));
      assert.match(res.json.errors[0].message, message);
    }
  });
});
