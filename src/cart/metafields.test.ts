import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { deliver, seedShop, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { redactCustomer } from "../customer/privacy.ts";
import { ADMIN_TOKEN } from "../customer/test-support.ts";
import { withTx } from "../db/client.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { carts, orders, outbox } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { startCheckout, world, type Json, type World } from "../subscriptions/test-support.ts";
import { cartGid, parseCartId, writeCart } from "./cart.ts";
import type { CartMetafield } from "../db/schema.ts";
import type { CartMetafieldInput } from "./metafields.ts";
import { cartResolvers } from "./resolvers.ts";

describe("cart metafields and order copying", () => {
  let w: World;
  let restore: () => void;
  const logs: string[] = [];
  const canary = "Private gift message for the recipient";
  const type = "single_line_text_field";

  before(async () => {
    restore = setLogSink((line) => logs.push(line));
    w = await world("cartfields", { flatShippingMinor: 0n });
  });
  after(async () => { restore(); await w.t.drop(); });

  const create = async (fields: CartMetafieldInput[]) => {
    const result = await w.storefront(`mutation($input: CartInput!) {
      cartCreate(input: $input) { cart { id metafield(namespace: "gift", key: "message") { value } } userErrors { code field } }
    }`, { input: { lines: [{ merchandiseId: w.shop.A.gid, quantity: 1 }], buyerIdentity: { email: "buyer@example.com" }, metafields: fields } });
    assert.equal(result.json.errors, undefined);
    return result.json.data.cartCreate;
  };
  const define = (key: string, options: Json = {}) => w.admin("/metafield-definitions", {
    ownerType: "ORDER", namespace: "gift", key, type, ...options,
  });

  const field = (ownerId: string, key: string, value = "new") => ({ ownerId, key, value, type });
  const selection = `__typename id namespace key type value createdAt updatedAt parentResource { ... on Cart { id } }`;
  const set = async (metafields: ReturnType<typeof field>[]) => {
    const { json } = await w.storefront(`mutation($metafields: [CartMetafieldsSetInput!]!) {
      cartMetafieldsSet(metafields: $metafields) {
        metafields { ${selection} } userErrors { code message field elementIndex }
      }
    }`, { metafields });
    assert.equal(json.errors, undefined);
    return json.data.cartMetafieldsSet;
  };
  const remove = async (ownerId: string, key: string) => {
    const { json } = await w.storefront(`mutation($input: CartMetafieldDeleteInput!) {
      cartMetafieldDelete(input: $input) { deletedId userErrors { code message field } }
    }`, { input: { ownerId, key } });
    assert.equal(json.errors, undefined);
    return json.data.cartMetafieldDelete;
  };
  const pick = ({ code, elementIndex, field }: { code: string | null; elementIndex: number | null; field: string[] }) => ({ code, elementIndex, field });
  const state = async (id: string, orgId = w.shop.orgId) => {
    const [row] = await w.t.db.select({ fields: carts.cartMetafields, version: carts.version, updatedAt: carts.updatedAt })
      .from(carts).where(and(eq(carts.orgId, orgId), eq(carts.token, parseCartId(id)!.token)));
    return row;
  };

  test("merges in place, returns only changed fields in input order and deletes by composite or bare key", async () => {
    const { cart: { id } } = await create([{ key: "gift.message", type, value: "old" }, { key: "keep", type, value: "ok" }]);
    const before = await state(id);
    const result = await set([field(id, "message", "default"), field(id, "gift.message")]);
    assert.deepEqual(result.userErrors, []);
    const saved = await state(id);
    assert.equal(saved.version, before.version + 1);
    assert.ok(saved.updatedAt > before.updatedAt);
    assert.deepEqual(saved.fields, [
      { namespace: "gift", key: "message", type, value: "new" },
      { namespace: "custom", key: "keep", type, value: "ok" },
      { namespace: "custom", key: "message", type, value: "default" },
    ]);
    const read = async () => {
      const { json } = await w.storefront(`query($id: ID!) { cart(id: $id) {
        metafield(key: "message") { ${selection} }
        metafields(identifiers: [{namespace: "gift", key: "message"}, {key: "keep"}]) { ${selection} }
      } }`, { id });
      assert.equal(json.errors, undefined);
      return json.data.cart;
    };
    const cart = await read();
    assert.deepEqual(result.metafields, [cart.metafield, cart.metafields[0]]);
    assert.equal(cart.metafield.parentResource.id, id);
    assert.equal(cart.metafield.value, "default");
    assert.equal(cart.metafields[0].value, "new");
    assert.notEqual(cart.metafield.id, cart.metafields[0].id);
    assert.deepEqual(await remove(id, "gift.message"), { deletedId: cart.metafields[0].id, userErrors: [] });
    assert.deepEqual(await remove(id, "message"), { deletedId: cart.metafield.id, userErrors: [] });
    const after = await read();
    assert.equal(after.metafield, null);
    assert.equal(after.metafields[0], null);
    assert.equal(after.metafields[1].value, "ok");
    const deleted = await state(id);
    assert.equal(deleted.version, saved.version + 2);
    assert.ok(deleted.updatedAt > saved.updatedAt);
    for (const key of ["message", "", "bad.key!"]) {
      const missing = await remove(id, key);
      assert.equal(missing.deletedId, null);
      assert.equal(missing.userErrors[0].code, "METAFIELD_DOES_NOT_EXIST");
    }
    assert.deepEqual(await state(id), deleted);
  });

  test("concurrent writes preserve both fields and advance the version twice", async () => {
    const { cart: { id } } = await create([]);
    const before = await state(id);
    const results = await Promise.all(["first", "second"].map(key => set([field(id, key)])));
    for (const result of results) assert.deepEqual(result.userErrors, []);
    const saved = await state(id);
    assert.equal(saved.version, before.version + 2);
    assert.deepEqual(saved.fields.map(f => f.key).sort(), ["first", "second"]);
  });

  test("rejects invalid batches and merged limits without writing the valid prefix", async () => {
    const { cart: { id } } = await create([{ key: "keep", type, value: "x".repeat(4096) }]);
    const before = await state(id);
    const first = field(id, "first");
    const empty = await set([]);
    assert.equal(empty.metafields, null);
    assert.deepEqual(empty.userErrors.map(pick), [{ code: "BLANK", elementIndex: null, field: ["metafields"] }]);
    const merged = { code: "LESS_THAN_OR_EQUAL_TO", elementIndex: null, field: ["metafields"] };
    const at = (code: string, name: string) => ({ code, elementIndex: 1, field: ["metafields", "1", name] });
    const cases: [ReturnType<typeof field>[], ReturnType<typeof pick>][] = [
      // 1 existing + 25 new fields exceeds the 25-field cart limit only once merged.
      [Array.from({ length: 24 }, (_, i) => field(id, `key${i}`)), merged],
      // The batch alone fits in 16384 bytes; merged with the existing 4096-byte field it does not.
      [Array.from({ length: 3 }, (_, i) => field(id, `key${i}`, "x".repeat(4096))), merged],
      // The batch alone exceeds 16384 bytes at its fifth field.
      [Array.from({ length: 4 }, (_, i) => field(id, `key${i}`, "x".repeat(4096))), { code: "TOO_LONG", elementIndex: 4, field: ["metafields", "4", "value"] }],
      [[field(id, "large", "🛍".repeat(1025))], at("TOO_LONG", "value")],
      [[field(id, "custom.first")], at("INVALID_VALUE", "key")],
      [[field(id, "")], at("BLANK", "key")],
      [[field(id, "x.short")], at("INVALID_VALUE", "key")],
      [[field(id, "bad.key!")], at("INVALID_VALUE", "key")],
      [[{ ...field(id, "ref"), type: "product_reference" }], at("INVALID_TYPE", "type")],
      [[{ ...field(id, "refs", "[]"), type: "list.product_reference" }], at("INVALID_TYPE", "type")],
      [[{ ...field(id, "num"), type: "number_integer" }], at("INVALID_VALUE", "value")],
    ];
    for (const [rest, expected] of cases) {
      const result = await set([first, ...rest]);
      assert.equal(result.metafields, null);
      assert.deepEqual(result.userErrors.map(pick), [expected]);
      assert.deepEqual(await state(id), before);
    }
  });

  const rejectOwner = async (id: string) => {
    const result = await set([field(id, "keep")]);
    assert.equal(result.metafields, null);
    assert.equal(result.userErrors[0].code, "INVALID_OWNER");
    const deletion = await remove(id, "keep");
    assert.equal(deletion.deletedId, null);
    assert.equal(deletion.userErrors[0].code, "INVALID_OWNER");
  };

  test("rejects missing, wrong, unknown, foreign and mixed cart credentials atomically", async () => {
    const input = { metafields: [{ key: "keep", type, value: "original" }] };
    const { cart: { id } } = await create(input.metafields);
    const { cart: second } = await create(input.metafields);
    const other = await seedShop(w.t.db);
    const { cart } = await writeCart(other.ctx, { kind: "create", input });
    assert.ok(cart);
    const foreign = cartGid(cart.credentials);
    const states = () => Promise.all([state(id), state(second.id), state(foreign, other.orgId)]);
    const before = await states();
    for (const owner of [id.split("?")[0], id + "wrong", id.replace("/Cart/", "/Cart/unknown-"), foreign]) {
      await rejectOwner(owner);
    }
    const mixed = await set([field(id, "keep"), field(second.id, "another")]);
    assert.equal(mixed.metafields, null);
    assert.equal(mixed.userErrors[0].code, "INVALID_OWNER");
    assert.deepEqual(await states(), before);
  });

  test("refuses oversized, invalid and duplicate values without echoing the input", async () => {
    const field = { key: "gift.message", type, value: canary };
    for (const fields of [
      [{ ...field, value: "🛍".repeat(1025) }],
      Array.from({ length: 26 }, (_, n) => ({ ...field, key: `gift.value${n}` })),
      Array.from({ length: 5 }, (_, n) => ({ ...field, key: `gift.value${n}`, value: "x".repeat(4096) })),
      [field, field], [{ ...field, key: "bad.key!" }], [{ ...field, type: "number_integer" }], [{ ...field, type: "product_reference" }],
    ]) {
      const result = await create(fields);
      assert.equal(result.cart, null);
      assert.deepEqual(result.userErrors, [{ code: "INVALID_METAFIELDS", field: ["input", "metafields"] }]);
    }
  });

  test("requires a private order definition and validates the capability on updates", async () => {
    assert.equal((await define("catalog", { ownerType: "PRODUCT", cartToOrderCopyable: true })).status, 400);
    assert.equal((await define("public", { storefrontAccess: true, cartToOrderCopyable: true })).status, 400);
    assert.equal((await define("reference", { type: "product_reference", cartToOrderCopyable: true })).status, 400);
    const res = await define("optout");
    assert.equal(res.status, 201);
    const defs = await (await w.admin("/metafield-definitions?ownerType=ORDER", {}, "GET")).json() as Json;
    const field = defs.definitions.find((d: Json) => d.key === "optout");
    assert.equal(field.capabilities.cartToOrderCopyable.enabled, false);
    assert.equal(field.access.storefront, "NONE");
    const update = await w.admin(`/metafield-definitions/${field.id}`, { expectedVersion: field.version, capabilities: { cartToOrderCopyable: { enabled: true } } }, "PATCH");
    assert.equal(update.status, 200);
    const reread = await (await w.admin(`/metafield-definitions/${field.id}`, {}, "GET")).json() as Json;
    assert.equal(reread.cartToOrderCopyable, true);
    assert.equal((await w.admin(`/metafield-definitions/${field.id}`, { expectedVersion: reread.version, cartToOrderCopyable: false }, "PATCH")).status, 200);
  });

  test("copies only matching definitions once, keeps copied values private and erases both copies", async () => {
    const orgId = w.shop.orgId;
    const result = await create([
      { key: "gift.message", type, value: "original" },
      { key: "gift.optout", type, value: "disabled" },
      { key: "other.message", type, value: "wrong namespace" },
      { key: "gift.count", type: "number_integer", value: "2" },
      { key: "gift.restricted", type, value: "too long" },
    ]);
    assert.deepEqual(result.userErrors, []);
    assert.equal(result.cart.metafield.value, "original");
    const changed = await set([
      field(result.cart.id, "gift.message", canary),
      { ...field(result.cart.id, "gift.tags", '[ "birthday", "surprise" ]'), type: "list.single_line_text_field" },
    ]);
    assert.deepEqual(changed.userErrors, []);
    const { json } = await w.storefront(`query($id: ID!) { cart(id: $id) {
      metafields(identifiers: [
        {namespace: "gift", key: "message"}, {namespace: "gift", key: "tags"}, {namespace: "gift", key: "optout"}
      ]) { value }
    } }`, { id: result.cart.id });
    assert.equal(json.errors, undefined);
    assert.deepEqual(json.data.cart.metafields, [{ value: canary }, { value: '["birthday","surprise"]' }, { value: "disabled" }]);
    const id = new URL(result.cart.id);
    const token = id.pathname.split("/").at(-1)!;
    const [cart] = await w.t.db.select().from(carts).where(and(eq(carts.orgId, orgId), eq(carts.token, token)));
    const { checkout, sessionId } = await startCheckout(w, { token, key: id.searchParams.get("key")!, id: cart.id });
    // The opt-in is evaluated when the order is created, even for an existing cart.
    assert.equal((await define("message", { cartToOrderCopyable: true })).status, 201);
    assert.equal((await define("count", { cartToOrderCopyable: true })).status, 201);
    assert.equal((await define("restricted", { cartToOrderCopyable: true, validations: [{ name: "max", value: "3" }] })).status, 201);
    const session = sessionObject({ orgId, checkoutId: checkout.id, sessionId, email: "buyer@example.com", amountTotal: Number(checkout.totalMinor) });
    for (let i = 0; i < 2; i++) assert.equal((await deliver(w.app, orgId, stripeEvent("checkout.session.completed", session))).status, 200);
    const completed = await state(result.cart.id);
    await rejectOwner(result.cart.id);
    assert.deepEqual(await state(result.cart.id), completed);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, checkout.id)));
    const read = async (key: string) => {
      const res = await w.app.request("/admin/api/2026-10/graphql.json", {
        method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": key },
        body: JSON.stringify({ query: 'query($id: ID!) { order(id: $id) { metafield(namespace: "gift", key: "message") { ownerType value } } }', variables: { id: `gid://shopify/Order/${order.legacyId}` } }),
      });
      const json = await res.json() as Json;
      assert.equal(json.errors, undefined);
      return json.data.order.metafield;
    };
    assert.deepEqual(await read(ADMIN_TOKEN), { ownerType: "ORDER", value: canary });
    const appToken = (scopes: string[]) => withTx(w.t.db, async (tx) => {
      const app = await createApp(tx, orgId, { kind: "custom", title: "Orders app", scopes }, "Owner");
      const installed = await installApp(tx, orgId, app.id, scopes, { display: "Owner", keyId: null }, { merge: false });
      return installed.token!.token;
    }, { orgId });
    assert.equal(await read(await appToken(["read_orders"])), null);
    assert.deepEqual(await read(await appToken(["read_orders", "read_customers"])), { ownerType: "ORDER", value: canary });
    const list = async (key: string, query = "") => {
      const res = await w.admin("/metafields" + query, {}, "GET", key);
      assert.equal(res.status, 200);
      return (await res.json() as Json).metafields;
    };
    const fields = await list(ADMIN_TOKEN, `?ownerType=ORDER&ownerId=${order.id}`);
    assert.equal(fields.length, 1);
    assert.equal(fields[0].value, canary);
    const owner = await createKey(w.t.db, { orgId, display: "Test owner", kind: "person", role: "owner" });
    const agent = await createKey(w.t.db, { orgId, display: "No personal data", kind: "agent", onBehalfOf: owner.id });
    assert.equal(await read(agent.key), null);
    assert.deepEqual(await list(agent.key), []);
    assert.deepEqual(await list(agent.key, "?ownerType=ORDER"), []);
    const events = await w.t.db.select({ body: outbox.payload }).from(outbox).where(eq(outbox.orgId, orgId));
    assert.ok(!JSON.stringify(events).includes(canary));
    assert.ok(!logs.join("").includes(canary));
    await withTx(w.t.db, (tx) => redactCustomer(tx, orgId, order.customerId!, { by: "owner", reason: null }, true, new Date()), { orgId });
    const [after] = await w.t.db.select().from(carts).where(and(eq(carts.orgId, orgId), eq(carts.id, cart.id)));
    assert.deepEqual(after.cartMetafields, []);
    assert.equal((await read(ADMIN_TOKEN)).value, "[redacted]");
  });
});

test("cartMetafieldsSet and cartMetafieldDelete isolate tenants under restricted role", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "rls_cart_fields");
  const { rows } = await app.pool.query("select relrowsecurity, relforcerowsecurity from pg_class where oid = 'base.cm__carts'::regclass");
  assert.deepEqual(rows, [{ relrowsecurity: true, relforcerowsecurity: true }]);
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);
  const type = "single_line_text_field";
  const input = (gid: string) => ({ lines: [{ merchandiseId: gid, quantity: 1 }], metafields: [{ key: "gift.message", type, value: "original" }] });
  const ctxA = { ...a.ctx, db: app.db };
  const madeA = await writeCart(ctxA, { kind: "create", input: input(a.A.gid) });
  assert.ok(madeA.cart);
  const madeB = await writeCart(b.ctx, { kind: "create", input: input(b.B.gid) });
  assert.ok(madeB.cart);
  const gidA = cartGid(madeA.cart.credentials);
  const gidB = cartGid(madeB.cart.credentials);
  const { cartMetafieldsSet, cartMetafieldDelete } = cartResolvers.Mutation;
  const set = (ownerId: string, key: string) =>
    cartMetafieldsSet(null, { metafields: [{ ownerId, key, type, value: "new" }] }, ctxA);
  const remove = (ownerId: string, key: string) =>
    cartMetafieldDelete(null, { input: { ownerId, key } }, ctxA);
  const row = async (id: string) => (await admin.db.select().from(carts).where(eq(carts.id, id)))[0];

  // Org A writes and deletes on its own cart.
  const ownSet = await set(gidA, "gift.note");
  assert.deepEqual(ownSet.userErrors, []);
  assert.equal(ownSet.metafields?.[0]?.value, "new");
  const ownDelete = await remove(gidA, "gift.message");
  assert.deepEqual(ownDelete.userErrors, []);
  assert.ok(ownDelete.deletedId);
  assert.deepEqual((await row(madeA.cart.cart.id)).cartMetafields, [{ namespace: "gift", key: "note", type, value: "new" }]);

  // Org A cannot write or delete on org B's cart, even with B's valid credentials.
  const before = await row(madeB.cart.cart.id);
  const crossSet = await set(gidB, "gift.message");
  assert.equal(crossSet.metafields, null);
  assert.deepEqual(crossSet.userErrors.map(e => e.code), ["INVALID_OWNER"]);
  const crossDelete = await remove(gidB, "gift.message");
  assert.equal(crossDelete.deletedId, null);
  assert.deepEqual(crossDelete.userErrors.map(e => e.code), ["INVALID_OWNER"]);
  const after = await row(madeB.cart.cart.id);
  assert.deepEqual(after, before);
  assert.deepEqual(after.cartMetafields, [{ namespace: "gift", key: "message", type, value: "original" }] satisfies CartMetafield[]);
});
