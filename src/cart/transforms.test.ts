import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { prepareCheckout } from "../checkout/start.ts";
import { deliver, fakeDeps, FakeStripe, levelOf, newCart, seedShop, sessionObject, setTestOnHand, type Shop, stripeEvent, testApp, testDatabase } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { cartLines, checkouts, functionRuns, orderLines, products, shippingProfileProducts, shippingProfiles, shippingRates, shippingZones, shops, variants } from "../db/schema.ts";
import { installFunctionInput } from "../functions/admin-input.ts";
import { createCartTransform, deleteCartTransform } from "../functions/cart-transforms.ts";
import { shutdownFunctionHost } from "../functions/host.ts";
import { installFunction, setFunctionEnabled } from "../functions/store.ts";
import { staticOutputWasm } from "../functions/test-support.ts";
import { createApp as storefront } from "../server.ts";
import { cartGid, lineGid, readCart, writeCart } from "./cart.ts";

const price = (amount: string) => ({ adjustment: { fixedPricePerUnit: { amount } } });

describe("cart transform from app deployment to checkout", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  before(async () => { t = await testDatabase("transformcart"); });
  after(async () => {
    await shutdownFunctionHost();
    await t.drop();
  });
  beforeEach(async () => {
    shop = await seedShop(t.db, { stockA: 10 });
    stripe = new FakeStripe();
  });

  async function activate(operations: unknown[], blockOnFailure = true) {
    const { orgId } = shop;
    return withTx(t.db, async tx => {
      const scopes = ["write_cart_transforms"];
      const app = await createApp(tx, orgId, { title: "Bundle " + randomUUID(), kind: "custom", scopes }, "test");
      const { installation } = await installApp(tx, orgId, app.id, scopes, { display: "test", keyId: null }, { merge: false });
      const owner = { appId: app.id, installationId: installation.id };
      const fn = await installFunction(tx, orgId, installFunctionInput({
        appId: app.id, target: "cart.transform.run", handle: "bundle", title: "Bundle",
        inputQuery: "query { cart { lines { id quantity cost { amountPerQuantity { amount } } } } }",
        wasmBase64: Buffer.from(staticOutputWasm(JSON.stringify({ operations }))).toString("base64"),
      }));
      const transform = await createCartTransform(tx, orgId, owner, { functionId: fn.id, functionHandle: "bundle", blockOnFailure, metafields: [] });
      return { fn, disable: () => withTx(t.db, tx => deleteCartTransform(tx, orgId, owner, transform.id), { orgId }) };
    }, { orgId });
  }

  async function source(quantity = 2, codes: string[] = []) {
    const cart = await newCart(shop, [{ variant: shop.A, quantity }], codes);
    const id = cartGid(cart);
    const [line] = await t.db.select().from(cartLines).where(eq(cartLines.cartId, cart.id));
    return { cart, id, cartLineId: lineGid(cart.token, line.id) };
  }

  async function graph(id: string) {
    const token = randomUUID();
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(token).digest("hex") }).where(eq(shops.orgId, shop.orgId));
    const api = await storefront(t.db, fakeDeps(stripe));
    const query = `query($id:ID!) { cart(id:$id) { lines(first:10) { nodes {
      id quantity cost { subtotalAmount { amount } totalAmount { amount } }
      merchandise { ... on ProductVariant { id title availableForSale image { url } } }
      ... on ComponentizableCartLine { lineComponents { quantity merchandise { ... on ProductVariant { requiresShipping } } attributes { key value } cost { subtotalAmount { amount } } } }
    } } } }`;
    const res = await api.request("/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": token },
      body: JSON.stringify({ query, variables: { id } }),
    });
    const result = await res.json() as { errors?: unknown; data: { cart: { lines: { nodes: {
      id: string; quantity: number; cost: { subtotalAmount: { amount: string } };
      merchandise: { id: string; title: string; availableForSale: boolean; image: { url: string } | null };
      lineComponents?: { quantity: number; merchandise: { requiresShipping: boolean }; attributes: { key: string; value: string }[]; cost: { subtotalAmount: { amount: string } } }[];
    }[] } } } };
    assert.equal(result.errors, undefined, JSON.stringify(result.errors));
    return result.data.cart.lines.nodes;
  }

  test("first activation wins, fixed prices precede discounts and disabling restores the original catalog", async () => {
    const { id, cart, cartLineId } = await source(2, ["SAVE10"]);
    const url = "https://cdn.shopifycdn.net/s/files/1/0001/custom.png";
    const first = await activate([{ lineUpdate: { cartLineId, title: "Embroidered", image: { url }, price: price("12.50") } }]);
    const second = await activate([{ lineUpdate: { cartLineId, price: price("19") } }]);
    const [shown] = await graph(id);
    assert.equal(shown.id, cartLineId);
    assert.equal(shown.merchandise.title, "Embroidered");
    assert.equal(shown.merchandise.image?.url, url);
    assert.equal(shown.cost.subtotalAmount.amount, "25.0");
    const changed = await writeCart(shop.ctx, { kind: "update", lines: [{ id: cartLineId, quantity: 3 }] }, id);
    assert.deepEqual(changed.userErrors, []);
    assert.equal(changed.cart!.pricing.discountMinor, 375n);
    const prepared = await prepareCheckout(t.db, fakeDeps(stripe), cart.token, cart.key);
    assert.equal(prepared.kind, "created");
    assert.equal(prepared.checkout.lines[0].unitMinor, "1250");
    assert.equal(prepared.checkout.lines[0].productTitle, "Embroidered");
    assert.equal(prepared.checkout.totalMinor, 3875n);
    await first.disable();
    assert.equal((await readCart(shop.ctx, id))?.pricing.subtotalMinor, 5700n);
    await second.disable();
    assert.equal((await readCart(shop.ctx, id))?.pricing.subtotalMinor, 6000n);
  });

  test("expanded units hold and commit component stock with frozen prices on the paid order", async () => {
    const { id, cart, cartLineId } = await source();
    await activate([{ lineExpand: { cartLineId, title: "Gift set", expandedCartItems: [
      { merchandiseId: shop.A.gid, quantity: 1, price: price("8.25") },
      { merchandiseId: shop.B.gid, quantity: 2, price: price("4.00"), attributes: [{ key: "wrap", value: "yes" }] },
    ] } }]);
    const [line] = await graph(id);
    assert.equal(line.cost.subtotalAmount.amount, "32.5");
    assert.deepEqual(line.lineComponents?.map(c => [c.quantity, c.cost.subtotalAmount.amount]), [[2, "16.5"], [4, "16.0"]]);
    assert.deepEqual(line.lineComponents?.[1].attributes, [{ key: "wrap", value: "yes" }]);
    const app = testApp(t.db, fakeDeps(stripe));
    const { orgId } = shop;
    const response = await withOrg(orgId, () => app.request(`/checkout/${cart.token}?key=${cart.key}`));
    assert.ok([200, 303].includes(response.status), await response.text());
    const [checkout] = await t.db.select().from(checkouts).where(eq(checkouts.cartId, cart.id));
    assert.equal(checkout.totalMinor, 3750n);
    assert.equal((await levelOf(t.db, orgId, shop.A.id)).reserved, 2);
    assert.equal((await levelOf(t.db, orgId, shop.B.id)).reserved, 4);
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: checkout.id, orgId,
      sessionId: checkout.stripeSessionId!, amountTotal: 3750 }));
    assert.equal((await deliver(app, orgId, event)).status, 200);
    assert.equal((await deliver(app, orgId, event)).status, 200);
    const saved = await t.db.select().from(orderLines).where(eq(orderLines.orgId, orgId));
    assert.equal(saved.length, 1);
    assert.equal(saved[0].productTitle, "Gift set");
    assert.equal(saved[0].unitPriceMinor, 1625n);
    assert.deepEqual(saved[0].components?.[1].attributes, [{ key: "wrap", value: "yes" }]);
    assert.deepEqual(saved[0].components?.map(c => [c.variantId, c.quantity]), [[shop.A.id, 1], [shop.B.id, 2]]);
    assert.equal((await levelOf(t.db, orgId, shop.A.id)).committed, 2);
    assert.equal((await levelOf(t.db, orgId, shop.B.id)).committed, 4);
    const issues = await checkInvariants(t.pool);
    assert.deepEqual(issues, [], formatViolations(issues));
  });

  test("partial merge uses component prices and removing the parent retains leftover source units", async () => {
    const { cartLineId, id, cart } = await source(3);
    await activate([{ linesMerge: { parentVariantId: shop.B.gid, cartLines: [{ cartLineId, quantity: 2 }],
      price: { percentageDecrease: { value: "25" } } } }]);
    const [parent, leftover] = await graph(id);
    assert.equal(parent.merchandise.id, shop.B.gid);
    assert.equal(parent.cost.subtotalAmount.amount, "30.0");
    assert.equal(leftover.quantity, 1);
    assert.equal(leftover.id, cartLineId);
    const edited = await writeCart(shop.ctx, { kind: "remove", lineIds: [parent.id] }, id);
    assert.deepEqual(edited.userErrors, []);
    assert.equal(edited.cart?.pricing.subtotalMinor, 2000n);
    const saved = await t.db.select().from(cartLines).where(eq(cartLines.cartId, cart.id));
    assert.deepEqual(saved.map(row => [row.variantId, row.quantity]), [[shop.A.id, 1]]);
  });

  test("an expansion charges each component shipping profile and refuses a destination one profile excludes", async () => {
    const { orgId } = shop;
    const productId = randomUUID();
    const profileId = randomUUID();
    await t.db.insert(products).values({ orgId, id: productId, legacyId: 200n, handle: "vase", title: "Vase" });
    await t.db.insert(variants).values({ orgId, id: randomUUID(), legacyId: 31n, productId, title: "Ceramic", position: 1,
      priceMinor: 1000n, currency: "CAD", inventoryTracked: false });
    await t.db.insert(shippingProfiles).values({ orgId, id: profileId, name: "Fragile" });
    await t.db.insert(shippingProfileProducts).values({ orgId, profileId, productId });
    for (const [profile, rate] of [[null, 600n], [profileId, 900n]] as const) {
      const zoneId = randomUUID();
      await t.db.insert(shippingZones).values({ orgId, id: zoneId, name: "Canada", countries: ["CA"], profileId: profile });
      await t.db.insert(shippingRates).values({ orgId, id: randomUUID(), zoneId, kind: "flat", name: "Standard", amountMinor: rate });
    }
    const discount = await withTx(t.db, tx => installFunction(tx, orgId, installFunctionInput({
      handle: "discount", title: "Line discount", inputQuery: "query { cart { lines { id } } }",
      wasmBase64: Buffer.from(staticOutputWasm(JSON.stringify({ operations: [] }))).toString("base64"),
    })), { orgId });
    await withTx(t.db, tx => setFunctionEnabled(tx, orgId, discount.id, discount.version, true), { orgId });
    const { cartLineId, cart, id } = await source(1);
    await activate([{ lineExpand: { cartLineId, expandedCartItems: [
      { merchandiseId: shop.B.gid, quantity: 1 }, { merchandiseId: "gid://shopify/ProductVariant/31", quantity: 1 },
    ] } }]);
    const addressed = await writeCart(shop.ctx, { kind: "buyer", buyerIdentity: {
      countryCode: "CA", deliveryAddressPreferences: [{ deliveryAddress: { country: "CA" } }],
    } }, id);
    assert.deepEqual(addressed.userErrors, []);
    assert.equal(addressed.cart?.pricing.engine.shipping.options[0].amountMinor, 1500n);
    await t.db.update(shippingZones).set({ countries: ["US"] }).where(eq(shippingZones.profileId, profileId));
    assert.equal((await readCart(shop.ctx, id))?.pricing.engine.shipping.covered, false);
    await assert.rejects(prepareCheckout(t.db, fakeDeps(stripe), cart.token, cart.key), { reason: "unavailable" });
    await t.db.update(shippingZones).set({ countries: ["CA"] }).where(eq(shippingZones.profileId, profileId));
    const created = await prepareCheckout(t.db, fakeDeps(stripe), cart.token, cart.key);
    assert.equal(created.kind, "created");
    assert.equal(created.checkout.totalMinor, 3500n);
  });

  test("an expansion can sell an out-of-stock parent when only the replacement parts are required", async () => {
    const { cartLineId, id, cart } = await source(1);
    await activate([{ lineExpand: { cartLineId, expandedCartItems: [{ merchandiseId: shop.B.gid, quantity: 2 }] } }]);
    await setTestOnHand(t.db, shop.orgId, shop.A.id, shop.locationId, 0);
    const edited = await writeCart(shop.ctx, { kind: "update", lines: [{ id: cartLineId, quantity: 2 }] }, id);
    assert.deepEqual(edited.userErrors, []);
    assert.deepEqual(edited.warnings, []);
    assert.equal(edited.cart?.pricing.subtotalMinor, 4000n);
    const result = await prepareCheckout(t.db, fakeDeps(stripe), cart.token, cart.key);
    assert.equal(result.kind, "created");
    assert.equal((await levelOf(t.db, shop.orgId, shop.B.id)).reserved, 4);
    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 0);
  });

  test("repeated components share available units and digital parts keep their own shipping flag", async () => {
    const { cartLineId, cart, id } = await source(1);
    await t.db.update(variants).set({ requiresShipping: false }).where(eq(variants.id, shop.B.id));
    await activate([{ lineExpand: { cartLineId, expandedCartItems: [
      { merchandiseId: shop.A.gid, quantity: 1 },
      { merchandiseId: shop.B.gid, quantity: 6 }, { merchandiseId: shop.B.gid, quantity: 5 },
    ] } }]);
    const [shown] = await graph(id);
    assert.equal(shown.merchandise.availableForSale, false);
    assert.deepEqual(shown.lineComponents?.map(c => c.merchandise.requiresShipping), [true, false, false]);
    await assert.rejects(prepareCheckout(t.db, fakeDeps(stripe), cart.token, cart.key), { reason: "out_of_stock" });
    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 0);
  });

  test("a missing component invalidates the guest, blocks checkout before stock, and records the failure", async () => {
    const { cartLineId, cart, id } = await source();
    const operations = [{ lineExpand: { cartLineId, expandedCartItems: [{ merchandiseId: shop.B.gid, quantity: 1 }] } }];
    const { fn, disable } = await activate(operations);
    await t.db.update(variants).set({ currency: "USD" }).where(eq(variants.id, shop.B.id));
    assert.equal((await readCart(shop.ctx, id))?.pricing.subtotalMinor, 4000n);
    await assert.rejects(prepareCheckout(t.db, fakeDeps(stripe), cart.token, cart.key), /cart transformation failed/);
    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 0);
    const failures = await t.db.select().from(functionRuns).where(and(eq(functionRuns.functionId, fn.id), eq(functionRuns.status, "failure")));
    assert.equal(failures.length, 2);
    assert.ok(failures.every(run => run.errorCode === "INVALID_OUTPUT"));
    await disable();
    await activate(operations, false);
    const checkout = await prepareCheckout(t.db, fakeDeps(stripe), cart.token, cart.key);
    assert.equal(checkout.kind, "created");
    assert.equal(checkout.checkout.totalMinor, 4500n);
  });
});
