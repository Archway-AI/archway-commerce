import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { getDiscount } from "../admin/pricing.ts";
import { createApp, installApp } from "../apps/store.ts";
import { writeCart } from "../cart/cart.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { govRequests, products } from "../db/schema.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, world, type World, type Json } from "../subscriptions/test-support.ts";
import { adminGid } from "./gids.ts";

const errors = "userErrors { code field message }";
const node = `codeDiscountNode { id codeDiscount { ... on DiscountCodeBasic {
  title status usageLimit appliesOncePerCustomer endsAt
  customerGets { value { ... on DiscountPercentage { percentage } ... on DiscountAmount { amount { amount currencyCode } } } }
} } }`;
const create = `mutation($input: DiscountCodeBasicInput!) { result: discountCodeBasicCreate(basicCodeDiscount:$input) { ${node} ${errors} } }`;
const update = `mutation($id: ID!, $input: DiscountCodeBasicInput!) { result: discountCodeBasicUpdate(id:$id, basicCodeDiscount:$input) { ${node} ${errors} } }`;
const activate = `mutation($id: ID!) { result: discountCodeActivate(id:$id) { ${node} ${errors} } }`;
const deactivate = `mutation($id: ID!) { result: discountCodeDeactivate(id:$id) { ${node} ${errors} } }`;
const remove = `mutation($id: ID!) { result: discountCodeDelete(id:$id) { deletedCodeDiscountId ${errors} } }`;

describe("Admin code discount lifecycle", () => {
  let w: World;
  let restore: () => void;
  before(async () => {
    restore = setLogSink(() => {});
    w = await world("discount_lifecycle", { adminBucketSize: 10_000 });
  });
  after(async () => { restore(); await w.t.drop(); });

  const call = async (query: string, variables: Json, token = ADMIN_TOKEN, key: string = crypto.randomUUID()) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, "idempotency-key": key },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as Json;
    return { result: body.data?.result, errors: body.errors, request: res.headers.get("x-governance-request") };
  };
  const ok = async (query: string, variables: Json, key?: string) => {
    const answer = await call(query, variables, ADMIN_TOKEN, key);
    assert.equal(answer.errors, undefined, JSON.stringify(answer.errors));
    assert.deepEqual(answer.result.userErrors, []);
    return answer;
  };
  const make = async (code: string, extra: Json = {}) => (await ok(create, {
    input: { title: "Spring", code, startsAt: "2026-01-01T00:00:00Z", customerGets: { value: { percentage: 0.25 } }, ...extra },
  })).result.codeDiscountNode.id as string;
  const read = (gid: string) => getDiscount(w.t.db, w.shop.orgId, gid.split("/").at(-1)!);
  // Two Large Tees at 10 CAD each, evaluated by the storefront pricing engine.
  const savings = async (code: string) => {
    const { cart, userErrors } = await writeCart(w.shop.ctx, {
      kind: "create", input: { lines: [{ merchandiseId: w.shop.B.gid, quantity: 2 }], discountCodes: [code] },
    });
    assert.ok(cart, JSON.stringify(userErrors));
    return cart.pricing.discountMinor;
  };

  test("partial edits, pausing, resuming and deletion change actual cart prices and replay their original receipts", async () => {
    const id = await make("MAY", { usageLimit: 8 });
    assert.equal(await savings("MAY"), 500n);
    const key = crypto.randomUUID();
    const change = { id, input: { title: "Summer", customerGets: { value: { percentage: 0.125 } } } };
    const first = await ok(update, change, key);
    assert.ok(first.request);
    const saved = first.result.codeDiscountNode.codeDiscount;
    assert.equal(saved.title, "Summer");
    assert.equal(saved.usageLimit, 8);
    assert.equal(saved.customerGets.value.percentage, 0.125);
    assert.equal(await savings("MAY"), 250n);
    const pauseKey = crypto.randomUUID();
    const paused = await ok(deactivate, { id }, pauseKey);
    assert.equal(paused.result.codeDiscountNode.codeDiscount.status, "EXPIRED");
    assert.equal(await savings("MAY"), 0n);
    assert.ok((await call(activate, { id }, ADMIN_TOKEN, pauseKey)).result.userErrors.length);
    assert.ok((await call(update, { id, input: { title: "Changed" } }, ADMIN_TOKEN, key)).result.userErrors.length);
    assert.deepEqual(await ok(update, change, key), first);
    assert.equal((await read(id)).active, false);
    const resumed = await ok(activate, { id });
    assert.equal(resumed.result.codeDiscountNode.codeDiscount.status, "ACTIVE");
    assert.deepEqual(await ok(deactivate, { id }, pauseKey), paused);
    assert.equal(await savings("MAY"), 250n);
    const deleteKey = crypto.randomUUID();
    const deleted = await ok(remove, { id }, deleteKey);
    assert.equal(deleted.result.deletedCodeDiscountId, id);
    assert.deepEqual(await ok(remove, { id }, deleteKey), deleted);
    assert.deepEqual(await ok(update, change, key), first);
    assert.ok((await call(activate, { id })).result.userErrors.length);
    assert.equal(await savings("MAY"), 0n);
    assert.equal((await call("query($id: ID!) { result: codeDiscountNode(id:$id) { id } }", { id })).result, null);
  });

  test("fixed amounts, minimums and target additions and removals preserve unrelated restrictions", async () => {
    const other = crypto.randomUUID();
    await w.t.db.insert(products).values({ orgId: w.shop.orgId, id: other, legacyId: 456n, handle: "hat", title: "Hat" });
    const id = await make("TARGET", {
      customerGets: { value: { discountAmount: { amount: "2.00" } }, items: { products: { productsToAdd: [adminGid("Product", other)] } } },
    });
    assert.equal(await savings("TARGET"), 0n);
    const product = adminGid("Product", w.product.id);
    const add = { customerGets: { value: { discountAmount: { amount: "3.75" } }, items: { products: { productsToAdd: [product] } } } };
    const result = await ok(update, { id, input: add });
    assert.equal(result.result.codeDiscountNode.codeDiscount.customerGets.value.amount.amount, "3.75");
    assert.deepEqual((await read(id)).productIds, [other, w.product.id]);
    assert.equal(await savings("TARGET"), 375n);
    await ok(update, { id, input: { minimumRequirement: { quantity: { greaterThanOrEqualToQuantity: "3" } } } });
    assert.equal(await savings("TARGET"), 0n);
    await ok(update, { id, input: { minimumRequirement: { subtotal: { greaterThanOrEqualToSubtotal: "10.00" } } } });
    assert.equal(await savings("TARGET"), 375n);
    await ok(update, { id, input: { customerGets: { items: { products: { productsToRemove: [product] } } } } });
    assert.deepEqual((await read(id)).productIds, [other]);
    assert.equal(await savings("TARGET"), 0n);
    await ok(update, { id, input: { minimumRequirement: null, customerGets: { items: { all: true } } } });
    assert.equal((await read(id)).minSubtotalMinor, "0");
    assert.equal(await savings("TARGET"), 375n);
  });

  test("unsupported input, another shop's ID, an automatic discount and the wrong node type cannot mutate a basic discount", async () => {
    const id = await make("NOOP");
    const before = await read(id);
    for (const input of [
      {}, { code: "RENAMED" }, { tags: ["summer"] }, { usageLimit: 0 }, { startsAt: null }, { context: {} },
      { customerGets: { value: { discountAmount: { amount: "2" } } } },
      { customerGets: { items: { products: { productVariantsToAdd: [w.shop.B.gid] } } } },
      { customerGets: { appliesOnOneTimePurchase: false } }, { minimumRequirement: {} }, { combinesWith: { productDiscounts: null } },
    ]) {
      const changed = await call(update, { id, input });
      assert.equal(changed.result.codeDiscountNode, null);
      assert.equal(changed.result.userErrors[0].field[0], "basicCodeDiscount");
      assert.equal(changed.request, null);
    }
    const other = await seedShop(w.t.db);
    const token = testKey("discount-lifecycle-other");
    await seedKey(w.t.db, other.orgId, token);
    const made = await w.admin("/discounts", { method: "automatic", kind: "percentage", title: "Automatic", percentOff: "7.50", active: false });
    assert.equal(made.status, 201);
    const automatic = adminGid("DiscountCodeNode", (await made.json() as Json).id);
    for (const operation of [activate, deactivate, update, remove]) {
      for (const [target, credential] of [[id, token], [automatic, ADMIN_TOKEN], [adminGid("Product", before.id), ADMIN_TOKEN]]) {
        const denied = await call(operation, { id: target, input: { title: "Rejected" } }, credential);
        assert.deepEqual(denied.result.userErrors[0].field, ["id"]);
        assert.equal(denied.request, null);
      }
    }
    assert.equal((await read(automatic)).title, "Automatic");
    assert.equal((await read(automatic)).active, false);
    assert.deepEqual(await read(id), before);
  });

  test("activation respects a scheduled or expired window until the merchant edits the dates", async () => {
    const id = await make("SCHEDULE", { startsAt: "2099-01-01T00:00:00Z" });
    const refused = await call(activate, { id });
    assert.deepEqual(refused.result.userErrors[0].field, ["id"]);
    assert.equal(refused.request, null);
    await ok(update, { id, input: { startsAt: "2020-01-01T00:00:00Z", endsAt: "2021-01-01T00:00:00Z" } });
    await ok(deactivate, { id });
    assert.deepEqual((await call(activate, { id })).result.userErrors[0].field, ["id"]);
    await ok(update, { id, input: { endsAt: null } });
    assert.equal(await savings("SCHEDULE"), 0n);
    await ok(activate, { id });
    assert.equal(await savings("SCHEDULE"), 500n);
  });

  test("app scopes and approval keep an old proposal from overwriting a newer merchant decision", async () => {
    const id = await make("VERSION");
    const tokenWith = (scopes: string[]) => withTx(w.t.db, async (tx) => {
      const app = await createApp(tx, w.shop.orgId, { title: `Lifecycle ${scopes.join(" ")}`, kind: "custom", scopes }, "test");
      return (await installApp(tx, w.shop.orgId, app.id, scopes, { display: "test", keyId: null }, { merge: false })).token!.token;
    });
    const reader = await tokenWith(["read_discounts"]);
    for (const op of [activate, deactivate, update, remove]) {
      const denied = await call(op, { id, input: { title: "Rejected" } }, reader);
      assert.equal(denied.errors?.[0].extensions.code, "ACCESS_DENIED");
    }
    const writer = await tokenWith(["write_discounts"]);
    const pending = await call(remove, { id }, writer);
    assert.equal(pending.result.userErrors[0].code, "PENDING_APPROVAL");
    assert.ok(pending.request);
    await ok(update, { id, input: { title: "Keep this" } });
    const approve = await w.admin(`/approvals/${pending.request}/approve`);
    assert.equal(approve.status, 200);
    const [ledger] = await w.t.db.select().from(govRequests).where(eq(govRequests.id, pending.request));
    assert.equal(ledger.status, "failed");
    assert.equal((await read(id)).title, "Keep this");
  });
});
