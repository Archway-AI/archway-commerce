// Admin REST server-to-server checkout sessions: POST /admin/v1/orgs/:orgId/checkout-sessions.
// Covers SKU/variantId resolution, active-only SKU matching, expectedUnitPriceMinor (int & string) 409 PRICE_MISMATCH,
// stock pre-checks (duplicates & bundles -> 409 OUT_OF_STOCK), redirect URL origin/IP safety + Elements/$0 honoring,
// persisted cart expiresAt enforcement, line & cart attribute hygiene, strictly monotonic discountable overrides,
// Idempotency-Key replay, bearer checkoutUrl redaction, non-plaintext audit receipts, and guest session GDPR erasure.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { readCart, writeCart } from "../cart/cart.ts";
import { CheckoutRefused, startCheckout, type SnapshotLine } from "../checkout/start.ts";
import { deliver as deliverStripe, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { bundleComponents, cartLines, carts, checkouts, govKeys, govReceipts, govRequests, orders, shopDomains, variants } from "../db/schema.ts";
import { gid } from "../format.ts";
import { createKey } from "../governance/keys.ts";
import { redactPersonal } from "../governance/pii.ts";
import { ADMIN_TOKEN, orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

describe("Admin REST checkout sessions (POST /admin/v1/orgs/:orgId/checkout-sessions)", () => {
  let w: OrderWorld;
  before(async () => {
    w = await orderWorld("chksess", { stockA: 20 });
    await w.t.db.insert(shopDomains).values([
      { orgId: w.shop.orgId, host: "merchant.example", verified: true },
      { orgId: w.shop.orgId, host: "unverified.example", verified: false },
    ]);
  });
  after(async () => { await w.done(); });

  async function postSession(body: unknown, idempotencyKey?: string, token: string = ADMIN_TOKEN) {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/checkout-sessions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as Record<string, any> };
  }

  test("creates a checkout session by sku and variantId (UUID and GID), accepts int & string expectedUnitPriceMinor, persists attributes/redirects/expiry, and renders Elements data-success-url", async () => {
    const main = await w.ok("POST", "/products", {
      title: "Custom Edition",
      handle: "custom-edition",
      status: "active",
      variants: [{ priceMinor: 3499, sku: "SKU-CUSTOM-1", inventoryTracked: false }],
    }, 201);
    const giftWrap = await w.ok("POST", "/products", {
      title: "Presentation Box",
      handle: "presentation-box",
      status: "active",
      variants: [{ priceMinor: 1500, sku: "SKU-BOX-1", inventoryTracked: false }],
    }, 201);

    const [vMain] = await w.t.db.select().from(variants).where(and(eq(variants.orgId, w.shop.orgId), eq(variants.id, main.variants[0])));
    const [vBox] = await w.t.db.select().from(variants).where(and(eq(variants.orgId, w.shop.orgId), eq(variants.id, giftWrap.variants[0])));

    const res = await postSession({
      currency: "CAD",
      lines: [
        {
          sku: "SKU-CUSTOM-1",
          quantity: 1,
          expectedUnitPriceMinor: "3499",
          attributes: [{ key: "engraving", value: "Happy Birthday" }, { key: "edition", value: "hardcover" }],
        },
        {
          variantId: gid("ProductVariant", vBox.legacyId),
          quantity: 2,
          expectedUnitPriceMinor: 1500,
          attributes: [{ key: "ribbon", value: "gold" }],
        },
      ],
      attributes: [{ key: "source_flow", value: "server_checkout" }],
      customerEmail: "Shopper@Example.com",
      successUrl: "https://merchant.example/thanks?ref=abc",
      cancelUrl: "http://store.test/cart",
    }, "sess-create-1");

    assert.equal(res.status, 201, JSON.stringify(res.json));
    const session = res.json.checkoutSession;
    assert.ok(session.id);
    assert.equal(session.currency, "CAD");
    assert.equal(session.subtotalMinor, "6499", "subtotalMinor must be returned as a string");
    assert.ok(typeof session.expiresAt === "string" && !Number.isNaN(Date.parse(session.expiresAt)));
    assert.match(session.checkoutUrl, /\/checkouts\/cn\/[^?]+\?key=[a-f0-9]+$/);

    // Persisted expires_at matches returned expiresAt.
    const [cartRow] = await w.t.db.select().from(carts).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.id, session.id)));
    assert.ok(cartRow?.expiresAt);
    assert.equal(cartRow.expiresAt.toISOString(), session.expiresAt);

    // Audit receipts must never store the live `?key=` bearer secret in plaintext.
    const receipts = await w.t.db.select().from(govReceipts)
      .where(and(eq(govReceipts.orgId, w.shop.orgId), eq(govReceipts.action, "cm.checkout.create_session")));
    assert.ok(receipts.length > 0);
    assert.equal(JSON.stringify(receipts).includes("?key="), false, "cm__gov_receipts must not store plaintext ?key= secrets");

    // Parse token and key from checkoutUrl and open real checkout.
    const url = new URL(session.checkoutUrl);
    const token = url.pathname.split("/").pop()!;
    const key = url.searchParams.get("key")!;
    const pageRes = await w.app.request(`/checkouts/cn/${token}?key=${key}`);
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    assert.ok(html.includes('data-success-url="https://merchant.example/thanks?ref=abc"'), "Elements page must include data-success-url");

    const started = await startCheckout(w.t.db, { ...w.checkout, stripe: w.stripe }, token, key);
    assert.equal(started.kind, "page");
    assert.equal(started.checkout.buyerEmail, "shopper@example.com");
    assert.equal(started.checkout.subtotalMinor, 6499n);
    assert.equal(started.checkout.successUrl, "https://merchant.example/thanks?ref=abc");
    assert.equal(started.checkout.cancelUrl, "http://store.test/cart");
    assert.deepEqual(started.checkout.attributes, [{ key: "source_flow", value: "server_checkout" }]);

    const [ck] = await w.t.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.id, started.checkout.checkoutId)));
    const lines = ck.lines as SnapshotLine[];
    const mainSnap = lines.find((l) => l.variantId === vMain.id)!;
    const boxSnap = lines.find((l) => l.variantId === vBox.id)!;
    assert.deepEqual(mainSnap.attributes, [{ key: "engraving", value: "Happy Birthday" }, { key: "edition", value: "hardcover" }]);
    assert.deepEqual(boxSnap.attributes, [{ key: "ribbon", value: "gold" }]);

    // Verify Stripe session parameters honor custom successUrl.
    const createdStripe = w.stripe.sessions.get(started.sessionId)!;
    assert.equal(createdStripe.params.return_url, "https://merchant.example/thanks?ref=abc");
  });

  test("free $0 checkout session honors custom successUrl on redirect", async () => {
    const freeProd = await w.ok("POST", "/products", {
      title: "Free Digital Download",
      handle: "free-digital-download",
      status: "active",
      variants: [{ priceMinor: 0, sku: "SKU-FREE-0", inventoryTracked: false, requiresShipping: false }],
    }, 201);
    const sess = await postSession({
      lines: [{ variantId: freeProd.variants[0], quantity: 1, expectedUnitPriceMinor: "0" }],
      customerEmail: "free-buyer@example.com",
      successUrl: "https://merchant.example/free-complete",
    }, "sess-free-success");
    assert.equal(sess.status, 201, JSON.stringify(sess.json));
    assert.equal(sess.json.checkoutSession.subtotalMinor, "0");

    const url = new URL(sess.json.checkoutSession.checkoutUrl);
    const review = await w.app.request(`${url.pathname}${url.search}`, { redirect: "manual" });
    assert.equal(review.status, 200);
    const html = await review.text();
    const action = /<form[^>]*method="post"[^>]*action="([^"]+)"/.exec(html)?.[1] ?? "";
    const confirmToken = /name="confirm_token" value="([^"]+)"/.exec(html)?.[1] ?? "";
    assert.ok(action && confirmToken, "expected review confirmation form");
    const res = await w.app.request(action, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: url.origin },
      body: new URLSearchParams({ confirm_token: confirmToken }).toString(),
      redirect: "manual",
    });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), "https://merchant.example/free-complete");
  });

  test("enforces persisted expiresAt in startCheckout, writeCart, and readCart", async () => {
    const prod = await w.ok("POST", "/products", {
      title: "Expiring Item",
      handle: "expiring-item",
      status: "active",
      variants: [{ priceMinor: 1200, sku: "SKU-EXP-1", inventoryTracked: false }],
    }, 201);
    const sess = await postSession({
      lines: [{ variantId: prod.variants[0], quantity: 1 }],
    }, "sess-exp-1");
    assert.equal(sess.status, 201);

    const url = new URL(sess.json.checkoutSession.checkoutUrl);
    const token = url.pathname.split("/").pop()!;
    const key = url.searchParams.get("key")!;
    const cartGid = `gid://shopify/Cart/${token}?key=${key}`;

    // Backdate cart expires_at into the past.
    await w.t.db.update(carts).set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(and(eq(carts.orgId, w.shop.orgId), eq(carts.id, sess.json.checkoutSession.id)));

    await assert.rejects(
      startCheckout(w.t.db, { ...w.checkout, stripe: w.stripe }, token, key),
      (err: unknown) => err instanceof CheckoutRefused && err.reason === "unavailable" && /expired/i.test(err.message),
    );
    const written = await writeCart(
      { db: w.t.db, orgId: w.shop.orgId, country: "US", language: "EN" },
      { kind: "note", note: "too late" },
      cartGid,
    );
    assert.equal(written.cart, null);
    assert.equal(written.userErrors[0]?.code, "EXPIRED");

    const read = await readCart({ db: w.t.db, orgId: w.shop.orgId, country: "US", language: "EN" }, cartGid);
    assert.equal(read, null);
  });

  test("refuses open-redirect, private/metadata IP, unverified domain, and non-https external redirect URLs with 400", async () => {
    const baseLine = [{ variantId: w.shop.B.id, quantity: 1 }];
    for (const badUrl of [
      "https://evil.example/steal",
      "http://169.254.169.254/latest/meta-data",
      "https://169.254.169.254/meta",
      "https://10.0.0.1/internal",
      "https://unverified.example/thanks",
      "http://merchant.example/thanks",
      "https://user:pass@merchant.example/thanks",
      "javascript:alert(1)",
    ]) {
      const r1 = await postSession({ lines: baseLine, successUrl: badUrl });
      assert.equal(r1.status, 400, `expected 400 for successUrl=${badUrl}, got ${r1.status}`);
      const r2 = await postSession({ lines: baseLine, cancelUrl: badUrl });
      assert.equal(r2.status, 400, `expected 400 for cancelUrl=${badUrl}, got ${r2.status}`);
    }
  });

  test("pre-checks available stock (including aggregated duplicate lines and bundles) with 409 OUT_OF_STOCK", async () => {
    const tracked = await w.ok("POST", "/products", {
      title: "Limited Stock",
      handle: "limited-stock",
      status: "active",
      variants: [{ priceMinor: 1500, sku: "SKU-LTD-3", inventoryTracked: true, inventoryPolicy: "deny" }],
    }, 201);
    const trackedVarId = tracked.variants[0];
    await w.ok("PUT", `/variants/${trackedVarId}/stock`, { expectedVersion: 1, onHand: 3, reason: "received" });

    // Exceeds stock on a single line.
    const singleOver = await postSession({ lines: [{ variantId: trackedVarId, quantity: 4 }] });
    assert.equal(singleOver.status, 409);
    assert.equal(singleOver.json.userErrors?.[0]?.code, "OUT_OF_STOCK");

    // Exceeds stock across split duplicate variant lines (2 + 2 = 4 > 3).
    const splitOver = await postSession({
      lines: [
        { variantId: trackedVarId, quantity: 2, attributes: [{ key: "slot", value: "a" }] },
        { variantId: trackedVarId, quantity: 2, attributes: [{ key: "slot", value: "b" }] },
      ],
    });
    assert.equal(splitOver.status, 409);
    assert.equal(splitOver.json.userErrors?.[0]?.code, "OUT_OF_STOCK");

    // Fits within stock (2 + 1 = 3 <= 3).
    const fits = await postSession({
      lines: [
        { variantId: trackedVarId, quantity: 2, attributes: [{ key: "slot", value: "a" }] },
        { variantId: trackedVarId, quantity: 1, attributes: [{ key: "slot", value: "b" }] },
      ],
    }, "sess-stock-fits");
    assert.equal(fits.status, 201, JSON.stringify(fits.json));

    // Bundle whose component needs 2 units per bundle: ordering 2 bundles requires 4 > 3 -> 409 OUT_OF_STOCK.
    const bundleProd = await w.ok("POST", "/products", {
      title: "Two-Pack Bundle",
      handle: "two-pack-bundle",
      status: "active",
      variants: [{ priceMinor: 2800, sku: "SKU-BUNDLE-2", inventoryTracked: false }],
    }, 201);
    await w.t.db.insert(bundleComponents).values({
      orgId: w.shop.orgId,
      bundleVariantId: bundleProd.variants[0],
      componentVariantId: trackedVarId,
      quantity: 2,
      position: 0,
    });
    const bundleOver = await postSession({ lines: [{ sku: "SKU-BUNDLE-2", quantity: 2 }] });
    assert.equal(bundleOver.status, 409);
    assert.equal(bundleOver.json.userErrors?.[0]?.code, "OUT_OF_STOCK");
  });

  test("scopes SKU lookup to active/unlisted sellable products so archived SKU reuse does not cause AMBIGUOUS_SKU", async () => {
    await w.ok("POST", "/products", {
      title: "Retired Widget",
      handle: "retired-widget",
      status: "archived",
      variants: [{ priceMinor: 900, sku: "REUSED-SKU-1", inventoryTracked: false }],
    }, 201);
    // Archived-only SKU -> 409 UNAVAILABLE (not 404).
    const archivedOnly = await postSession({ lines: [{ sku: "REUSED-SKU-1", quantity: 1 }] });
    assert.equal(archivedOnly.status, 409);
    assert.equal(archivedOnly.json.userErrors?.[0]?.code, "UNAVAILABLE");

    // Adding an active product with the same SKU resolves cleanly to the active product!
    const active = await w.ok("POST", "/products", {
      title: "Current Widget",
      handle: "current-widget",
      status: "active",
      variants: [{ priceMinor: 1900, sku: "REUSED-SKU-1", inventoryTracked: false }],
    }, 201);
    const resolved = await postSession({ lines: [{ sku: "REUSED-SKU-1", quantity: 1, expectedUnitPriceMinor: 1900 }] }, "sess-reused-sku");
    assert.equal(resolved.status, 201, JSON.stringify(resolved.json));
    assert.equal(resolved.json.checkoutSession.subtotalMinor, "1900");
    const [line] = await w.t.db.select().from(cartLines).where(and(eq(cartLines.orgId, w.shop.orgId), eq(cartLines.cartId, resolved.json.checkoutSession.id)));
    assert.equal(line.variantId, active.variants[0]);
  });

  test("refuses expectedUnitPriceMinor mismatch with 409 PRICE_MISMATCH without creating a cart", async () => {
    const prod = await w.ok("POST", "/products", {
      title: "Priced Item",
      handle: "priced-item",
      status: "active",
      variants: [{ priceMinor: 2999, sku: "SKU-PRICE-CHECK", inventoryTracked: false }],
    }, 201);
    const beforeCarts = await w.t.db.select({ id: carts.id }).from(carts).where(eq(carts.orgId, w.shop.orgId));

    const mismatch = await postSession({
      lines: [{ variantId: prod.variants[0], quantity: 1, expectedUnitPriceMinor: "2500" }],
    }, "sess-price-mismatch");

    assert.equal(mismatch.status, 409, JSON.stringify(mismatch.json));
    assert.equal(mismatch.json.userErrors?.[0]?.code, "PRICE_MISMATCH");

    const afterCarts = await w.t.db.select({ id: carts.id }).from(carts).where(eq(carts.orgId, w.shop.orgId));
    assert.equal(afterCarts.length, beforeCarts.length, "no cart may be created on PRICE_MISMATCH");
  });

  test("enforces strictly monotonic discountable overrides in cart and checkout pricing", async () => {
    const discProd = await w.ok("POST", "/products", {
      title: "Discountable Base",
      handle: "discountable-base",
      status: "active",
      discountable: true,
      variants: [{ priceMinor: 2000, sku: "SKU-DISC-OK", inventoryTracked: false }],
    }, 201);
    const lockedProd = await w.ok("POST", "/products", {
      title: "Non-Discountable Product",
      handle: "non-discountable-prod",
      status: "active",
      discountable: false,
      variants: [{ priceMinor: 3000, sku: "SKU-DISC-NO", inventoryTracked: false }],
    }, 201);

    await w.ok("POST", "/discounts", {
      method: "code",
      code: "SESS20",
      title: "20% Off",
      kind: "percentage",
      class: "order",
      percentOff: "20.00",
    }, 201);

    const res = await postSession({
      lines: [
        { sku: "SKU-DISC-OK", quantity: 1, discountable: false, attributes: [{ key: "tier", value: "restricted" }] },
        { sku: "SKU-DISC-NO", quantity: 1, discountable: true },
        { sku: "SKU-DISC-OK", quantity: 1, discountable: true, attributes: [{ key: "tier", value: "regular" }] },
      ],
    }, "sess-monotonic-disc");

    assert.equal(res.status, 201, JSON.stringify(res.json));
    const url = new URL(res.json.checkoutSession.checkoutUrl);
    const token = url.pathname.split("/").pop()!;
    const key = url.searchParams.get("key")!;
    const cartGid = `gid://shopify/Cart/${token}?key=${key}`;

    const storedLines = await w.t.db.select().from(cartLines).where(and(eq(cartLines.orgId, w.shop.orgId), eq(cartLines.cartId, res.json.checkoutSession.id)));
    assert.equal(storedLines.length, 3);
    const lockedLine = storedLines.find((l) => l.variantId === lockedProd.variants[0])!;
    assert.equal(lockedLine.discountable, false, "discountable: true in request must never override product.discountable=false");

    const applied = await writeCart(
      { db: w.t.db, orgId: w.shop.orgId, country: "US", language: "EN" },
      { kind: "discount", discountCodes: ["SESS20"] },
      cartGid,
    );
    assert.ok(applied.cart);
    assert.equal(applied.cart.pricing.subtotalMinor, 7000n);
    assert.equal(applied.cart.pricing.discountMinor, 400n);
    assert.equal(applied.cart.pricing.totalMinor, 6600n);

    const started = await startCheckout(w.t.db, { ...w.checkout, stripe: w.stripe }, token, key);
    assert.equal(started.kind, "page");
    assert.equal(started.checkout.discountMinor, 400n);
    assert.equal(started.checkout.subtotalMinor - started.checkout.discountMinor, 6600n);
    assert.equal(started.checkout.totalMinor, 6600n + started.checkout.shippingMinor);
    void discProd;
  });

  test("Idempotency-Key replays the existing session without duplicating carts and rejects mismatched bodies", async () => {
    const prod = await w.ok("POST", "/products", {
      title: "Idempotent Item",
      handle: "idempotent-item",
      status: "active",
      variants: [{ priceMinor: 1800, sku: "SKU-IDEMP-1", inventoryTracked: false }],
    }, 201);
    const body = {
      lines: [{ sku: "SKU-IDEMP-1", quantity: 2, expectedUnitPriceMinor: 1800 }],
      customerEmail: "repeat@example.com",
    };

    const first = await postSession(body, "idem-key-sess-1");
    assert.equal(first.status, 201, JSON.stringify(first.json));
    const cartsAfterFirst = (await w.t.db.select({ id: carts.id }).from(carts).where(eq(carts.orgId, w.shop.orgId))).length;

    await w.t.db.update(variants).set({ priceMinor: 2500n }).where(and(eq(variants.orgId, w.shop.orgId), eq(variants.id, prod.variants[0])));

    const replay = await postSession(body, "idem-key-sess-1");
    assert.equal(replay.status, 201, JSON.stringify(replay.json));
    assert.deepEqual(replay.json.checkoutSession, first.json.checkoutSession);
    const cartsAfterReplay = (await w.t.db.select({ id: carts.id }).from(carts).where(eq(carts.orgId, w.shop.orgId))).length;
    assert.equal(cartsAfterReplay, cartsAfterFirst, "replay must not create a second cart");

    const conflict = await postSession({ lines: [{ sku: "SKU-IDEMP-1", quantity: 3 }] }, "idem-key-sess-1");
    assert.equal(conflict.status, 409);
  });

  test("redacts bearer checkoutUrl for non-PII readers and erases guest session governance rows on customer redaction", async () => {
    // BEARER redaction check.
    const redacted = redactPersonal({
      checkoutSession: { id: "s1", checkoutUrl: "https://merchant.example/checkouts/cn/c1-x?key=secret123", checkout_url: "https://merchant.example/checkouts/cn/c1-x?key=secret123" },
    }) as { checkoutSession: { checkoutUrl: unknown; checkout_url: unknown } };
    assert.equal(redacted.checkoutSession.checkoutUrl, null);
    assert.equal(redacted.checkoutSession.checkout_url, null);

    // Agent without customer_pii receives redacted checkoutUrl on HTTP response.
    const [ownerKey] = await w.t.db.select({ id: govKeys.id }).from(govKeys).where(and(eq(govKeys.orgId, w.shop.orgId), eq(govKeys.role, "owner"))).limit(1);
    const agent = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "No PII Session Agent", onBehalfOf: ownerKey.id });
    const agentRes = await postSession({ lines: [{ variantId: w.shop.B.id, quantity: 1 }] }, "sess-agent-nopii", agent.key);
    assert.equal(agentRes.status, 201);
    assert.equal(agentRes.json.checkoutSession.checkoutUrl, null);

    // Guest session (no customerEmail!) completed by a customer -> cm.customers.redact must erase gov_requests + gov_receipts!
    const guestSess = await postSession({
      lines: [{ variantId: w.shop.B.id, quantity: 1, attributes: [{ key: "engraving", value: "Guest Secret Dedication" }] }],
      attributes: [{ key: "guest_tag", value: "Private Guest Ref" }],
    }, "sess-guest-erasure");
    assert.equal(guestSess.status, 201);
    const url = new URL(guestSess.json.checkoutSession.checkoutUrl);
    const token = url.pathname.split("/").pop()!;
    const key = url.searchParams.get("key")!;
    const page = await w.app.request(`/checkouts/cn/${token}?key=${key}`);
    assert.equal(page.status, 200);
    const stripeSession = w.stripe.last();
    const checkoutId = String(stripeSession.params.metadata!.checkout_id!);
    const paidEvent = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId,
      orgId: w.shop.orgId,
      sessionId: stripeSession.id,
      amountTotal: 1500, // 1000 item + 500 shipping
      paymentStatus: "paid",
      email: "guest-converted@example.com",
      paymentIntent: "pi_guest_session_erasure",
    }));
    assert.equal((await deliverStripe(w.app, w.shop.orgId, paidEvent)).status, 200);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, stripeSession.id)));
    assert.ok(order);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    await w.ok("POST", `/customers/${order.customerId}/privacy/redact`, { by: "privacy-officer", reason: "erasure request" });

    const [reqRow] = await w.t.db.select().from(govRequests)
      .where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.idempotencyKey, "sess-guest-erasure")));
    assert.ok(reqRow);
    assert.equal(JSON.stringify(reqRow.params).includes("Guest Secret Dedication"), false);
    assert.equal(JSON.stringify(reqRow.params).includes("Private Guest Ref"), false);
    assert.equal(JSON.stringify(reqRow.outcome).includes(key), false);
    const reqReceipts = await w.t.db.select().from(govReceipts)
      .where(and(eq(govReceipts.orgId, w.shop.orgId), eq(govReceipts.requestId, reqRow.id)));
    assert.equal(JSON.stringify(reqReceipts).includes(guestSess.json.checkoutSession.id), false);
  });

  test("validates bad inputs, duplicate/reserved attribute keys, unknown/ambiguous active SKUs, and currency mismatch", async () => {
    await w.ok("POST", "/products", {
      title: "Dup SKU A",
      handle: "dup-sku-a",
      status: "active",
      variants: [{ priceMinor: 1000, sku: "DUP-SKU-1", inventoryTracked: false }],
    }, 201);
    await w.ok("POST", "/products", {
      title: "Dup SKU B",
      handle: "dup-sku-b",
      status: "active",
      variants: [{ priceMinor: 1000, sku: "DUP-SKU-1", inventoryTracked: false }],
    }, 201);

    assert.equal((await postSession({ lines: [] })).status, 400);
    assert.equal((await postSession({ lines: [{ quantity: 1 }] })).status, 400);
    assert.equal((await postSession({ lines: [{ sku: "A", variantId: w.shop.B.id, quantity: 1 }] })).status, 400);
    assert.equal((await postSession({ lines: [{ sku: "NO-SUCH-SKU", quantity: 1 }] })).status, 404);
    assert.equal((await postSession({ lines: [{ sku: "DUP-SKU-1", quantity: 1 }] })).status, 409);
    assert.equal((await postSession({ currency: "EUR", lines: [{ variantId: w.shop.B.id, quantity: 1 }] })).status, 409);
    assert.equal((await postSession({ lines: [{ variantId: w.shop.B.id, quantity: 1 }], customerEmail: "not-an-email" })).status, 400);
    assert.equal((await postSession({ lines: [{ variantId: w.shop.B.id, quantity: 1, expectedUnitPriceMinor: "-5" }] })).status, 400);
    assert.equal((await postSession({ lines: [{ variantId: w.shop.B.id, quantity: 1, expectedUnitPriceMinor: "12.50" }] })).status, 400);

    // Duplicate keys in line & cart attributes refused with 400.
    assert.equal((await postSession({
      lines: [{ variantId: w.shop.B.id, quantity: 1, attributes: [{ key: "dup", value: "1" }, { key: "dup", value: "2" }] }],
    })).status, 400);
    assert.equal((await postSession({
      lines: [{ variantId: w.shop.B.id, quantity: 1 }],
      attributes: [{ key: "k", value: "1" }, { key: "k", value: "2" }],
    })).status, 400);

    // Reserved internal cart attribute keys refused with 400.
    for (const reserved of ["_accepts_marketing", "_shipping_phone", "_checkout_link", "_checkout_link_tags"]) {
      const r = await postSession({
        lines: [{ variantId: w.shop.B.id, quantity: 1 }],
        attributes: [{ key: reserved, value: "spoof" }],
      });
      assert.equal(r.status, 400, `expected 400 for reserved cart attribute ${reserved}`);
    }
  });
});
