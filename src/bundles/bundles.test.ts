// Bundles, end to end on a real Postgres: the admin routes (governed, Shopify-shaped), availability as the minimum over components, the cart as
// Shopify's Storefront schema shows a bundle (a parent line with component lines), and a bundle sale through checkout with a fake Stripe moving the
// components' stock exactly, never the bundle's own.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { orders } from "../db/schema.ts";
import { ACTIONS } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";
import { setLogSink } from "../ops/log.ts";
import { world } from "./test-support.ts";
import type { World } from "./test-support.ts";

describe("bundles", () => {
  let w: World;
  let restoreLog: () => void;
  let mug: Awaited<ReturnType<World["product"]>>;
  let tee: Awaited<ReturnType<World["product"]>>;
  let bundle: any;

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("bnd");
    mug = await w.product("Mug", "mug", { priceMinor: 1000, stock: 10 });
    tee = await w.product("Tee", "tee-sized", { priceMinor: 2000, sizes: { S: 5, M: 3 } });
  });
  after(async () => { await w.t.drop(); restoreLog(); });

  const create = (over: Record<string, unknown> = {}) => w.api("POST", "/bundles", {
    title: "Starter kit", priceMinor: 4500,
    components: [
      { productId: mug.productId, quantity: 1 },
      { productId: tee.productId, quantity: 2, optionSelections: [{ componentOptionId: tee.optionId, name: "Size", values: ["S", "M"] }] },
    ],
    ...over,
  });

  test("the bundle actions are registered, move no money and have executors", () => {
    const executors = buildExecutors({});
    for (const name of ["cm.bundle.create", "cm.bundle.update", "cm.bundle.delete"] as const) {
      assert.equal(ACTIONS[name].movesMoney, false);
      assert.equal(typeof executors[name], "function");
    }
    assert.equal(DEFAULT_RULES["cm.bundle.delete"].level, 1);
  });

  test("a bundle is created from components: one variant per bundle option value, each made of the matching component variants", async () => {
    const res = await create();
    assert.equal(res.status, 201, JSON.stringify(res.body));
    bundle = res.body;
    assert.deepEqual(res.body.userErrors, []);
    assert.equal(res.body.product.title, "Starter kit");
    const byTitle = Object.fromEntries(res.body.variants.map((v: any) => [v.title, v]));
    assert.deepEqual(Object.keys(byTitle).sort(), ["M", "S"]);
    assert.equal(byTitle.S.priceMinor, 4500);
    assert.equal(byTitle.S.requiresComponents, true);
    assert.deepEqual(byTitle.S.components.map((c: any) => [c.productVariantId, c.quantity]), [[mug.variants[0].id, 1], [tee.variants[0].id, 2]]);
    assert.deepEqual(byTitle.M.components.map((c: any) => [c.productVariantId, c.quantity]), [[mug.variants[0].id, 1], [tee.variants[1].id, 2]]);
    // availability is the minimum over components: S = min(10 mugs, 5 tees / 2) = 2, M = min(10, 3 / 2) = 1
    assert.deepEqual([byTitle.S.availableQuantity, byTitle.M.availableQuantity], [2, 1]);
    // the bundle itself has no stock level, and its create queued Shopify's product topic and ours
    assert.equal((await w.t.pool.query("select 1 from base.cm__inventory_levels where variant_id = any($1)", [res.body.variants.map((v: any) => v.id)])).rowCount, 0);
    assert.equal((await w.outbox("bundles/create")).length, 1);
    assert.ok((await w.outbox("products/create")).some((p) => p.title === "Starter kit"));
  });

  test("a price left out is the components' own prices added up", async () => {
    const res = await create({ title: "Sum kit", priceMinor: undefined, components: [{ productId: mug.productId, quantity: 3 }] });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.variants[0].priceMinor, 3000);
    assert.equal(res.body.variants[0].title, "Default Title");
  });

  test("a mistake comes back in Shopify's userErrors shape, and nothing is written", async () => {
    const before = (await w.t.pool.query("select count(*)::int as n from base.cm__products")).rows[0].n;
    const unmapped = await create({ title: "Bad", components: [{ productId: tee.productId, quantity: 1 }] });
    assert.equal(unmapped.status, 400);
    assert.match(unmapped.body.userErrors[0].message, /Map the option "Size"/);
    assert.deepEqual(Object.keys(unmapped.body.userErrors[0]).sort(), ["code", "field", "message"]);
    const missing = await create({ title: "Bad", components: [{ productId: "00000000-0000-4000-8000-000000000001", quantity: 1 }] });
    assert.deepEqual([missing.status, missing.body.userErrors[0].code, missing.body.userErrors[0].field], [404, "PRODUCT_NOT_FOUND", ["components", "0", "productId"]]);
    const nested = await create({ title: "Bad", components: [{ productId: bundle.product.id, quantity: 1 }] });
    assert.equal(nested.status, 409);
    const qty = await create({ title: "Bad", components: [{ productId: mug.productId, quantity: 1, quantityOption: { name: "Pack", values: ["1"] } }] });
    assert.equal(qty.status, 400);
    assert.equal((await w.t.pool.query("select count(*)::int as n from base.cm__products")).rows[0].n, before);
  });

  test("a bundle's own stock cannot be set: it comes from its components", async () => {
    const v = bundle.variants[0];
    const res = await w.api("PUT", `/variants/${v.id}/stock`, { onHand: 5, reason: "received", expectedVersion: 1 });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /holds no stock of its own/);
  });

  test("the Storefront API shows requiresComponents, components and groupedBy", async () => {
    const data = await w.gql(`query($id: ID!) { node(id: $id) { ... on ProductVariant { requiresComponents availableForSale components(first: 5) { nodes { quantity productVariant { id } } } } } }`, { id: bundle.variants[0].id && `gid://shopify/ProductVariant/${bundle.variants[0].legacyId}` });
    assert.equal(data.node.requiresComponents, true);
    assert.equal(data.node.availableForSale, true);
    assert.deepEqual(data.node.components.nodes.map((c: any) => [c.productVariant.id, c.quantity]), [[mug.variants[0].gid, 1], [tee.variants[0].gid, 2]]);
    const part = await w.gql(`query($id: ID!) { node(id: $id) { ... on ProductVariant { requiresComponents groupedBy(first: 5) { nodes { id } } } } }`, { id: mug.variants[0].gid });
    assert.equal(part.node.requiresComponents, false);
    assert.ok(part.node.groupedBy.nodes.length >= 2);
  });

  test("a cart shows the bundle as a parent line with component lines that point back at it; asking for more than the components make is cut down", async () => {
    const S = `gid://shopify/ProductVariant/${bundle.variants.find((v: any) => v.title === "S").legacyId}`;
    const data = await w.gql(`mutation($input: CartInput!) { cartCreate(input: $input) { cart { totalQuantity cost { subtotalAmount { amount } }
        lines(first: 5) { nodes { __typename id quantity cost { totalAmount { amount } }
          ... on ComponentizableCartLine { lineComponents { id quantity cost { totalAmount { amount } } merchandise { ... on ProductVariant { id title } } parentRelationship { parent { id } } } } } } }
      warnings { code } userErrors { message } } }`, { input: { lines: [{ merchandiseId: S, quantity: 3 }] } });
    const cart = data.cartCreate.cart;
    assert.equal(data.cartCreate.warnings[0].code, "MERCHANDISE_NOT_ENOUGH_STOCK");
    const [line] = cart.lines.nodes;
    assert.equal(line.__typename, "ComponentizableCartLine");
    assert.equal(line.quantity, 2); // min(10, 5 / 2) bundles
    assert.equal(line.cost.totalAmount.amount, "90.0");
    assert.deepEqual(line.lineComponents.map((c: any) => [c.merchandise.id, c.quantity]), [[mug.variants[0].gid, 2], [tee.variants[0].gid, 4]]);
    assert.ok(line.lineComponents.every((c: any) => c.parentRelationship.parent.id === line.id));
    // the parent's price is shared out among the components: 90.00 in all, by list price (2 x 10.00 and 4 x 20.00 = 100.00)
    assert.equal(line.lineComponents.reduce((sum: number, c: any) => sum + Number(c.cost.totalAmount.amount), 0), 90);
  });

  test("a bundle sale through cart and checkout reserves, commits and keeps component stock exact, and the bundle's own never moves", async () => {
    const S = bundle.variants.find((v: any) => v.title === "S");
    const gid = `gid://shopify/ProductVariant/${S.legacyId}`;
    const mugBefore = await w.level(mug.variants[0].id);
    const teeBefore = await w.level(tee.variants[0].id);
    const b = await w.buy([{ gid, quantity: 2 }]);
    // checkout holds: 2 mugs, 4 tees, nothing of the bundle
    assert.deepEqual([(await w.level(mug.variants[0].id)).reserved, (await w.level(tee.variants[0].id)).reserved], [2, 4]);
    assert.equal((await w.t.pool.query("select 1 from base.cm__inventory_reservations where variant_id = $1", [S.id])).rowCount, 0);
    await w.pay(b);
    const mugAfter = await w.level(mug.variants[0].id);
    const teeAfter = await w.level(tee.variants[0].id);
    assert.deepEqual([mugAfter.onHand, mugAfter.committed, mugAfter.reserved], [mugBefore.onHand, mugBefore.committed + 2, 0]);
    assert.deepEqual([teeAfter.onHand, teeAfter.committed, teeAfter.reserved], [teeBefore.onHand, teeBefore.committed + 4, 0]);
    // one order line: the bundle at its own price
    const lines = (await w.t.pool.query("select variant_id, quantity, unit_price_minor from base.cm__order_lines ol join base.cm__orders o on o.id = ol.order_id and o.org_id = ol.org_id where o.org_id = $1", [w.shop.orgId])).rows;
    assert.deepEqual(lines.map((l) => [l.variant_id, l.quantity, Number(l.unit_price_minor)]), [[S.id, 2, 4500]]);
    // the ledger has the components' order_placed rows and nothing for the bundle
    const placed = (await w.t.pool.query("select variant_id, committed_delta from base.cm__inventory_adjustments where org_id = $1 and reason = 'order_placed' order by committed_delta", [w.shop.orgId])).rows;
    assert.deepEqual(placed.map((r) => [r.variant_id, r.committed_delta]), [[mug.variants[0].id, 2], [tee.variants[0].id, 4]]);
    // what is left to sell: 8 mugs, 1 tee S (5 - 4): the bundle S is out of stock, M (3 tees / 2) is 1
    const read = await w.api("GET", `/bundles/${bundle.product.id}`);
    assert.deepEqual(Object.fromEntries(read.body.variants.map((v: any) => [v.title, v.availableQuantity])), { S: 0, M: 1 });
  });

  test("an abandoned checkout gives the components' stock back", async () => {
    const M = bundle.variants.find((v: any) => v.title === "M");
    const before = [(await w.level(mug.variants[0].id)).reserved, (await w.level(tee.variants[1].id)).reserved];
    const b = await w.buy([{ gid: `gid://shopify/ProductVariant/${M.legacyId}`, quantity: 1 }]);
    assert.deepEqual([(await w.level(mug.variants[0].id)).reserved, (await w.level(tee.variants[1].id)).reserved], [before[0] + 1, before[1] + 2]);
    const { releaseCheckout } = await import("../checkout/release.ts");
    const { withTx } = await import("../db/client.ts");
    await withTx(w.t.db, (tx) => releaseCheckout(tx, w.shop.orgId, b.checkoutId));
    assert.deepEqual([(await w.level(mug.variants[0].id)).reserved, (await w.level(tee.variants[1].id)).reserved], before);
  });

  test("cancelling the paid order returns the committed component stock (the ledger is replayed, so the bundle needs nothing of its own)", async () => {
    const [order] = await w.t.db.select().from(orders).where(eq(orders.orgId, w.shop.orgId)).orderBy(orders.number).limit(1);
    assert.ok(order);
    const mugBefore = await w.level(mug.variants[0].id);
    const { cancelOrder } = await import("../checkout/orders.ts");
    const { withTx } = await import("../db/client.ts");
    await withTx(w.t.db, (tx) => cancelOrder(tx, { orgId: w.shop.orgId, eventId: "evt_test_cancel", now: new Date() }, order));
    const mugAfter = await w.level(mug.variants[0].id);
    assert.equal(mugAfter.committed, mugBefore.committed - 2);
  });

  test("a bundle is updated (title, a new component) and deleted through governed actions; one that was ordered cannot be deleted", async () => {
    const created = await create({ title: "Temp kit", components: [{ productId: mug.productId, quantity: 1 }] });
    assert.equal(created.status, 201);
    const id = created.body.product.id;
    const renamed = await w.api("PATCH", `/bundles/${id}`, { title: "Temp kit 2", expectedVersion: created.body.product.version });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    assert.equal(renamed.body.product.title, "Temp kit 2");
    const stale = await w.api("PATCH", `/bundles/${id}`, { title: "x", expectedVersion: created.body.product.version });
    assert.equal(stale.status, 409);
    const more = await w.api("PATCH", `/bundles/${id}`, { expectedVersion: renamed.body.product.version, components: [{ productId: mug.productId, quantity: 2 }] });
    assert.equal(more.status, 200, JSON.stringify(more.body));
    assert.equal(more.body.variants[0].components[0].quantity, 2);
    assert.equal(more.body.variants[0].priceMinor, created.body.variants[0].priceMinor, "an update keeps a variant's price unless one is given");
    assert.equal((await w.outbox("bundles/update")).length >= 2, true);
    const gone = await w.api("DELETE", `/bundles/${id}`, { expectedVersion: more.body.product.version });
    assert.equal(gone.status, 200, JSON.stringify(gone.body));
    assert.equal((await w.api("GET", `/bundles/${id}`)).status, 404);
    assert.equal((await w.outbox("bundles/delete")).length, 1);
    const ordered = await w.api("DELETE", `/bundles/${bundle.product.id}`, { expectedVersion: (await w.api("GET", `/bundles/${bundle.product.id}`)).body.product.version });
    assert.equal(ordered.status, 409);
  });

  test("the money and stock invariants hold after all of it", async () => {
    const { checkInvariants, formatViolations } = await import("../checkout/invariants.ts");
    const violations = await checkInvariants(w.t.pool);
    assert.equal(violations.length, 0, formatViolations(violations));
  });
});
