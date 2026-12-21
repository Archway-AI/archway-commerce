// Scoped staff keys (db/0868): a staff person's key in `scoped` mode reaches only its resource scopes, on governed writes and admin reads; a
// `legacy_all` staff key (every key before 0868) reaches what it always did; only an owner sets a staff key's access. Real app, real Postgres.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { govKeys, products } from "../db/schema.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { createApp, opsDepsFromEnv } from "../server.ts";
import { ACTIONS } from "./actions.ts";
import type { ActionName } from "./actions.ts";
import { createKey, KeyError, ROLE_PRESETS } from "./keys.ts";
import type { Scope } from "./keys.ts";
import type { Actor } from "./port.ts";
import { holdsScope, READ_SCOPES, readScopeFor, requireStaffScopes, staffNeeds } from "./staff-scopes.ts";

const staff = (staffScopes?: readonly Scope[]): Actor => ({ kind: "person", id: "k-staff", display: "Sam", role: "staff", orgId: "org", ...(staffScopes ? { staffScopes } : {}) });
const refused = (actor: Actor, action: ActionName, params = {}) => {
  try { requireStaffScopes(actor, action, params); return null; } catch (error) { return (error as { code?: string }).code ?? "thrown"; }
};

describe("the scope table", () => {
  test("every governed action has a scoped staff answer", () => {
    const open = Object.keys(ACTIONS).filter((action) => staffNeeds(action) === null);
    assert.deepEqual(open, [], "add each to FROM_APP_SCOPE or PERSON_AREAS in staff-scopes.ts");
  });

  test("a write scope implies its read scope, and nothing else", () => {
    assert.ok(holdsScope(["write_orders"], "read_orders"));
    assert.ok(!holdsScope(["read_orders"], "write_orders"));
    assert.ok(!holdsScope(["write_orders"], "read_customers"));
    assert.ok(holdsScope(["finance"], "finance"));
  });

  test("an orders & fulfillment packer fulfils orders and touches nothing else", () => {
    const packer = staff(ROLE_PRESETS.orders_fulfillment.scopes);
    assert.equal(refused(packer, "cm.fulfillment.create"), null);
    assert.equal(refused(packer, "cm.order.cancel"), null);
    for (const action of ["cm.product.update", "cm.discount.create", "cm.shop.update", "cm.checkout.settings_update", "cm.inventory.set", "cm.customer.update", "cm.finance.dispute_evidence.submit"] as ActionName[]) {
      assert.equal(refused(packer, action), "missing_scope", action);
    }
  });

  test("a read-only support key runs no write at all", () => {
    const support = staff(ROLE_PRESETS.support_readonly.scopes);
    for (const action of ["cm.payment.refund", "cm.order.cancel", "cm.product.update", "cm.fulfillment.create", "cm.customer.update"] as ActionName[]) {
      assert.equal(refused(support, action), "missing_scope", action);
    }
  });

  test("a metafield batch needs the scope of every kind of owner it writes; a person's own preferences need none", () => {
    const catalog = staff(ROLE_PRESETS.catalog_manager.scopes);
    const set = (...ownerTypes: string[]) => ({ body: { metafields: ownerTypes.map((ownerType) => ({ ownerType })) } });
    assert.deepEqual(staffNeeds("cm.metafield.set", set("PRODUCT", "ORDER")), [["write_products"], ["write_orders"]]);
    assert.equal(refused(catalog, "cm.metafield.set", set("PRODUCT")), null);
    assert.equal(refused(catalog, "cm.metafield.set", set("PRODUCT", "ORDER")), "missing_scope");
    assert.equal(refused(staff(["read_orders"]), "cm.staff_preference.set"), null);
  });

  test("a legacy staff key and an owner are not checked here", () => {
    assert.equal(refused(staff(), "cm.shop.update"), null);
    assert.equal(refused({ ...staff(), role: "owner" }, "cm.shop.update"), null);
  });

  test("the read gate names a scope for each admin path, keeps who-am-I, the shop and preferences open, and refuses a path it does not know", () => {
    assert.equal(readScopeFor("/admin/v1/orgs/o/orders/1"), "read_orders");
    for (const report of ["customer-cohorts", "tax-liability"]) {
      assert.equal(readScopeFor(`/admin/v1/orgs/o/reports/${report}`), "read_reports");
    }
    assert.equal(readScopeFor("/admin/v1/orgs/o/products/bulk-edit"), "read_products");
    assert.deepEqual(staffNeeds("cm.product.bulk_edit"), [["write_products"]]);
    assert.equal(readScopeFor("/admin/v1/orgs/o/customer-segments/1/members"), "read_customers");
    assert.equal(readScopeFor("/admin/v1/orgs/o/segments"), "read_customers");
    assert.deepEqual(staffNeeds("cm.customer_segment.create"), [["write_customers"]]);
    for (const operation of ["enable", "disable"]) {
      assert.equal(readScopeFor(`/admin/v1/orgs/o/shipping/managed/${operation}`), "read_settings");
      assert.deepEqual(staffNeeds(`cm.shipping.managed_${operation}`), [["write_settings"]]);
    }
    assert.equal(readScopeFor("/admin/v1/orgs/o/finance/balance"), "finance");
    assert.equal(readScopeFor("/admin/v1/orgs/o/shop"), null);
    assert.equal(readScopeFor("/admin/v1/orgs/o/preferences/views"), null);
    assert.equal(readScopeFor("/admin/v1/me"), null);
    assert.equal(readScopeFor("/admin/v1/orgs/o/not-a-route"), undefined);
  });

  test("only a staff person's key is scoped, a scoped key needs a resource scope, and a legacy key takes none", async () => {
    const db = {} as never;
    const make = (n: Omit<Parameters<typeof createKey>[1], "orgId">) => createKey(db, { ...n, orgId: "00000000-0000-4000-8000-000000000000" }).then(() => null, (e) => (e instanceof KeyError ? e.message : String(e)));
    assert.match(await make({ kind: "person", role: "owner", display: "O", access: { permissionMode: "scoped", scopes: ["read_orders"] } }) ?? "", /only a staff person's key is scoped/);
    assert.match(await make({ kind: "person", role: "staff", display: "S", access: { permissionMode: "scoped", scopes: ["finance"] } }) ?? "", /at least one resource scope/);
    assert.match(await make({ kind: "person", role: "staff", display: "S", access: { permissionMode: "legacy_all", scopes: ["read_orders"] } }) ?? "", /choose permissionMode scoped/);
  });
});

describe("scoped staff keys through the real app", () => {
  let w: OrderWorld;
  let owner: string;
  let legacy: string;
  let legacyId: string;
  let packer: string;
  let support: string;
  let productId: string;

  before(async () => {
    w = await orderWorld("staffscope");
    const orgId = w.shop.orgId;
    owner = (await createKey(w.db, { orgId, kind: "person", role: "owner", display: "Olive Owner" })).key;
    ({ key: legacy, id: legacyId } = await createKey(w.db, { orgId, kind: "person", role: "staff", display: "Lee Legacy" }));
    packer = (await createKey(w.db, { orgId, kind: "person", role: "staff", display: "Pat Packer", access: ROLE_PRESETS.orders_fulfillment })).key;
    support = (await createKey(w.db, { orgId, kind: "person", role: "staff", display: "Sue Support", access: ROLE_PRESETS.support_readonly })).key;
    [{ id: productId }] = await w.db.select({ id: products.id }).from(products).where(eq(products.orgId, orgId));
  });
  after(async () => { await w.done(); });

  const as = (key: string) => (method: string, path: string, body?: unknown) => w.admin(method, path, body, key);
  const productVersion = async () => (await w.admin("GET", `/products/${productId}`, undefined, owner)).json.version as number;

  test("every admin route's first segment is in the read gate", async () => {
    const app = await createApp(w.db, undefined, opsDepsFromEnv({}, w.db));
    const segments = new Set(app.routes.map((r) => /^\/admin\/v1\/orgs\/:orgId\/([^/]+)/.exec(r.path)?.[1]).filter((s): s is string => !!s && !s.startsWith(":") && s !== "*"));
    const missing = [...segments].filter((s) => !Object.hasOwn(READ_SCOPES, s));
    assert.deepEqual(missing, [], "give each a scope (or null) in staff-scopes.ts READ_SCOPES");
  });

  test("a legacy staff key (legacy_all, no scopes) still reads and writes every non-owner area", async () => {
    const [row] = await w.db.select().from(govKeys).where(and(eq(govKeys.orgId, w.shop.orgId), eq(govKeys.id, legacyId)));
    assert.equal(row.permissionMode, "legacy_all");
    assert.deepEqual(row.scopes, []);
    for (const path of ["/orders", "/products", "/customers", "/discounts", "/checkout-settings", "/inventory/levels"]) {
      assert.notEqual((await as(legacy)("GET", path)).status, 403, path);
    }
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    assert.equal((await as(legacy)("POST", `/orders/${order.id}/fulfillments`, { trackingNumber: "1Z1" })).status, 201);
    const me = (await w.app.request("/admin/v1/me", { headers: { authorization: `Bearer ${legacy}` } }));
    assert.equal((await me.json() as { permissionMode: string }).permissionMode, "legacy_all");
  });

  test("an orders & fulfillment packer reads and fulfils orders", async () => {
    assert.equal((await as(packer)("GET", "/orders")).status, 200);
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    assert.equal((await as(packer)("GET", `/orders/${order.id}`)).status, 200);
    const made = await as(packer)("POST", `/orders/${order.id}/fulfillments`, { trackingNumber: "1Z2" });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const me = await (await w.app.request("/admin/v1/me", { headers: { authorization: `Bearer ${packer}` } })).json() as { permissionMode: string; scopes: string[] };
    assert.equal(me.permissionMode, "scoped");
    assert.deepEqual(me.scopes, [...ROLE_PRESETS.orders_fulfillment.scopes]);
  });

  test("a packer cannot edit products, view finance, create discounts, read customers or change settings (403)", async () => {
    const tries: [string, string, unknown?][] = [
      ["PATCH", `/products/${productId}`, { title: "Renamed", expectedVersion: 1 }],
      ["GET", "/finance/balance"],
      ["POST", "/discounts", { title: "TENOFF", code: "TENOFF", valueType: "percentage", value: 10 }],
      ["GET", "/discounts"],
      ["GET", "/customers"],
      ["PATCH", "/checkout-settings", { shippingPhone: "REQUIRED" }],
      ["GET", "/settings-pages"],
    ];
    for (const [method, path, body] of tries) {
      const res = await as(packer)(method, path, body);
      assert.equal(res.status, 403, `${method} ${path}: ${JSON.stringify(res.json)}`);
      assert.match(String(res.json.message ?? res.json.error), /limited to its granted scopes/, `${method} ${path}`);
    }
  });

  test("a read-only support key reads orders and products and cannot refund, cancel or edit (403)", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    assert.equal((await as(support)("GET", `/orders/${order.id}`)).status, 200);
    assert.equal((await as(support)("GET", `/products/${productId}`)).status, 200);
    const edit = await as(support)("PATCH", `/products/${productId}`, { title: "Renamed", expectedVersion: await productVersion() });
    assert.equal(edit.status, 403, JSON.stringify(edit.json));
    assert.equal(edit.json.code, "missing_scope");
    assert.match(String(edit.json.error), /lacks write_products/);
    const cancel = await as(support)("POST", `/orders/${order.id}/cancel`, { reason: "customer", restock: false });
    assert.equal(cancel.status, 403, JSON.stringify(cancel.json));
    assert.match(String(cancel.json.error), /lacks write_orders/);
    const refund = await as(support)("POST", `/orders/${order.id}/refunds`, { amountMinor: 100, reason: "customer" });
    assert.equal(refund.status, 403, JSON.stringify(refund.json));
    const fulfil = await as(support)("POST", `/orders/${order.id}/fulfillments`, { trackingNumber: "1Z3" });
    assert.equal(fulfil.status, 403, JSON.stringify(fulfil.json));
    assert.equal((await w.db.select({ title: products.title }).from(products).where(eq(products.id, productId)))[0].title, "Tee");
  });

  test("a scoped staff key cannot approve what it could not ask for", async () => {
    const asked = await as(legacy)("PATCH", "/checkout-settings", { shippingPhone: "REQUIRED" });
    assert.equal(asked.status, 202, JSON.stringify(asked.json));
    const approve = await as(packer)("POST", `/approvals/${asked.json.requestId}/approve`, { note: "ok" });
    assert.equal(approve.status, 403, JSON.stringify(approve.json));
  });

  test("Admin GraphQL, which has no per-resource read gate, refuses a scoped staff key and still serves a legacy one", async () => {
    const gql = (key: string) => w.app.request("/admin/api/2026-10/graphql.json", { method: "POST", headers: { "x-shopify-access-token": key, "content-type": "application/json" }, body: JSON.stringify({ query: "{ shop { name } }" }) });
    const refused = await gql(packer);
    assert.equal(refused.status, 403);
    assert.match(JSON.stringify(await refused.json()), /limited to its granted scopes/);
    assert.equal((await gql(legacy)).status, 200);
  });

  test("an owner mints a staff key from a preset and narrows or widens it; the same access again changes nothing", async () => {
    const minted = await as(owner)("POST", "/keys", { kind: "person", role: "staff", display: "Cat Catalog", preset: "catalog_manager" });
    assert.equal(minted.status, 201, JSON.stringify(minted.json));
    assert.equal(minted.json.permissionMode, "scoped");
    assert.deepEqual(minted.json.scopes, [...ROLE_PRESETS.catalog_manager.scopes]);
    const id = minted.json.id as string;
    const cat = minted.json.key as string;
    assert.equal((await as(cat)("GET", "/products")).status, 200);
    assert.equal((await as(cat)("GET", "/orders")).status, 403);

    const set = await as(owner)("POST", `/keys/${id}/access`, { permissionMode: "scoped", scopes: ["read_orders"] });
    assert.equal(set.status, 200, JSON.stringify(set.json));
    assert.equal(set.json.changed, true);
    assert.equal((await as(cat)("GET", "/orders")).status, 200);
    assert.equal((await as(cat)("GET", "/products")).status, 403);
    const again = await as(owner)("POST", `/keys/${id}/access`, { permissionMode: "scoped", scopes: ["read_orders"] });
    assert.equal(again.json.changed, false);
    assert.equal((await w.events("keys/access_set")).filter((e) => e.key_id === id).length, 1);

    assert.equal((await as(owner)("POST", `/keys/${id}/access`, { preset: "full_staff" })).status, 200);
    assert.equal((await as(cat)("GET", "/customers")).status, 200);
    const listed = (await as(owner)("GET", "/keys")).json.keys as { id: string; permissionMode: string }[];
    assert.equal(listed.find((k) => k.id === id)?.permissionMode, "legacy_all");
  });

  test("no one but an owner mints a key or sets a staff key's access, and bad access is a 400", async () => {
    const [packerRow] = await w.db.select({ id: govKeys.id }).from(govKeys).where(and(eq(govKeys.orgId, w.shop.orgId), eq(govKeys.display, "Pat Packer")));
    for (const key of [legacy, packer]) {
      const mint = await as(key)("POST", "/keys", { kind: "person", role: "staff", display: "Sneaky", preset: "full_staff" });
      assert.equal(mint.status, 403, JSON.stringify(mint.json));
      const widen = await as(key)("POST", `/keys/${packerRow.id}/access`, { preset: "full_staff" });
      assert.equal(widen.status, 403, JSON.stringify(widen.json));
    }
    assert.equal((await w.db.select({ mode: govKeys.permissionMode }).from(govKeys).where(eq(govKeys.id, packerRow.id)))[0].mode, "scoped");
    const ownerKey = (await w.db.select({ id: govKeys.id }).from(govKeys).where(and(eq(govKeys.orgId, w.shop.orgId), eq(govKeys.display, "Olive Owner"))))[0].id;
    assert.equal((await as(owner)("POST", `/keys/${ownerKey}/access`, { preset: "orders_fulfillment" })).status, 400);
    assert.equal((await as(owner)("POST", `/keys/${packerRow.id}/access`, { permissionMode: "scoped", scopes: ["write_everything"] })).status, 400);
    assert.equal((await as(owner)("POST", `/keys/${packerRow.id}/access`, { preset: "nope" })).status, 400);
    assert.equal((await as(owner)("POST", "/keys", { kind: "agent", display: "Bot", onBehalfOf: packerRow.id, preset: "orders_fulfillment" })).status, 400);
  });
});
