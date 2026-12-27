import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { eq } from "drizzle-orm";
import { createApp, installApp, uninstallApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { mockShop } from "../content/test-support.ts";
import { withTx, type Queryable, type Tx } from "../db/client.ts";
import { splitStatements } from "../db/migration-sql.ts";
import { isPolicyViolation, restrictedTestDatabase } from "../db/rls-test-support.ts";
import { deliveryCustomizations, functionRuns, shopFunctions } from "../db/schema.ts";
import { loadPricingInputs } from "../pricing/load.ts";
import { installFunctionInput } from "./admin-input.ts";
import { shutdownFunctionHost } from "./host.ts";
import {
  activateDeliveryCustomizations, createDeliveryCustomization, deleteDeliveryCustomization, findDeliveryFunction,
  getDeliveryCustomization, listDeliveryCustomizations, updateDeliveryCustomization,
} from "./delivery-customizations.ts";
import { installFunction, setFunctionEnabled } from "./store.ts";
import { DELIVERY_CUSTOMIZATION_TARGET, DELIVERY_OPTIONS_TRANSFORM_TARGET } from "./targets.ts";
import { staticOutputWasm } from "./test-support.ts";

const cart = { buyerEmail: null, buyerCountry: "CA", deliveryAddress: null };
const checkoutPricing = (db: Queryable, orgId: string) =>
  loadPricingInputs(db, orgId, cart, undefined, [], undefined, { paymentCustomizations: true });
const scopes = ["write_delivery_customizations"];
const installer = { display: "Test shop", keyId: null };
const moduleBody = (appId?: string) => ({
  appId, handle: "delivery-rules", title: "Delivery rules",
  target: appId ? DELIVERY_OPTIONS_TRANSFORM_TARGET : DELIVERY_CUSTOMIZATION_TARGET,
  inputQuery: 'query { cart { lines { id quantity } } deliveryCustomization { metafield(namespace:"rules",key:"settings") { value } } }',
  wasmBase64: Buffer.from(staticOutputWasm('{"operations":[]}')).toString("base64"),
});
const input = (fn: { id: string; handle: string; version: number }, title: string, enabled = true) => ({
  title, enabled, functionHandle: fn.handle, functionId: fn.id, functionVersion: fn.version,
  metafields: [{ namespace: "rules", key: "settings", type: "single_line_text_field", value: title }],
});

async function setup(tx: Tx, orgId: string, title: string) {
  const app = await createApp(tx, orgId, { title, kind: "custom", scopes }, "test");
  const { installation } = await installApp(tx, orgId, app.id, scopes, installer, { merge: false });
  return { appId: app.id, installationId: installation.id };
}

after(shutdownFunctionHost);

test("delivery schedules use live grants and restored access cannot revive stale approvals", async t => {
  const s = await mockShop("delivery_schedule");
  t.after(() => s.dropAll());
  const org = s.orgId;
  const run = <T>(fn: (tx: Tx) => Promise<T>) => withTx(s.db, fn);
  const owner = await run(tx => setup(tx, org, "Delivery"));
  const grant = (next: string[]) => run(tx => installApp(tx, org, owner.appId, next, installer, { merge: false }));
  const body = { ...moduleBody(owner.appId), startsAt: "2026-11-01T00:00:00Z", endsAt: "2026-12-01T00:00:00Z" };
  const fn = await s.ok("POST", "/functions", body, 201);
  assert.equal(fn.enabled, false);
  assert.equal((await s.admin("POST", "/functions", { ...body, appId: undefined })).status, 400);
  assert.equal((await s.admin("POST", "/functions", { ...body, apiVersion: "2026-07" })).status, 400);
  assert.equal((await s.admin("POST", `/functions/${fn.id}/enable`, { expectedVersion: fn.version })).status, 409);
  await assert.rejects(run(tx => tx.update(shopFunctions).set({ enabled: true }).where(eq(shopFunctions.id, fn.id))),
    (e: Error) => (e.cause as { code: string }).code === "23514");
  const load = async (when = body.startsAt) => (await loadPricingInputs(s.db, org, cart, new Date(when))).functions;
  assert.deepEqual(await load(), []);
  const row = await run(tx => createDeliveryCustomization(tx, org, owner, input(fn, "Private settings")));
  assert.deepEqual(await load("2026-10-31T23:59:59Z"), []);
  assert.equal((await load())[0].deliveryCustomization?.id, row.id);
  assert.deepEqual(await load(body.endsAt), []);
  await grant(["read_delivery_customizations"]);
  assert.deepEqual(await load(), []);
  assert.equal((await getDeliveryCustomization(s.db, org, owner, row.id))?.enabled, false);
  await assert.rejects(run(tx => createDeliveryCustomization(tx, org, owner, input(fn, "No write"))), /write_delivery_customizations/);
  assert.equal((await s.admin("POST", "/functions", { ...body, handle: "refused" })).status, 403);
  await grant(scopes);
  assert.deepEqual(await load(), []);
  await assert.rejects(run(tx => createDeliveryCustomization(tx, org, owner, input(fn, "Stale"))), /changed/);
  await assert.rejects(run(tx => updateDeliveryCustomization(tx, org, owner, row.id, { version: row.version, enabled: true })), /changed/);
  await run(tx => uninstallApp(tx, org, owner.appId, async () => ({})));
  assert.equal(await findDeliveryFunction(s.db, org, owner, fn.handle), null);
  const events = await s.t_pool_rows(`select audience_installation_id, topic, payload from base.cm__outbox where org_id=$1
    and topic in ('delivery_customizations/update','functions/update') order by created_at, id`, [org]);
  assert.equal(events.length, 6);
  assert.ok(events.every(event => event.audience_installation_id === owner.installationId));
  const changes = events.filter(event => event.topic === "delivery_customizations/update").map(event => event.payload);
  assert.deepEqual(changes.map(e => e.operation), ["create", "update", "delete"]);
  assert.ok(!JSON.stringify(events).includes("Private settings"));
});

test("registrations are separate by installation, keep their own run history and enforce batch versions", async t => {
  const { admin, app } = await restrictedTestDatabase(t, "delivery_registration");
  const { orgId } = await seedShop(admin.db);
  const other = await seedShop(admin.db);
  const run = <T>(fn: (tx: Tx) => Promise<T>) => withTx(app.db, fn, { orgId });
  const a = await withTx(admin.db, tx => setup(tx, orgId, "Alpha"));
  const b = await withTx(admin.db, tx => setup(tx, orgId, "Beta"));
  const fn = await run(tx => installFunction(tx, orgId, installFunctionInput(moduleBody(a.appId))));
  const second = await run(tx => installFunction(tx, orgId, installFunctionInput(moduleBody(b.appId))));
  assert.equal((await run(tx => findDeliveryFunction(tx, orgId, b, fn.handle)))?.id, second.id);
  await assert.rejects(run(tx => createDeliveryCustomization(tx, orgId, a, input(second, "Other"))), /cannot be changed/);
  const one = await run(tx => createDeliveryCustomization(tx, orgId, a, input(fn, "First")));
  const two = await run(tx => createDeliveryCustomization(tx, orgId, a, input(fn, "Second")));
  assert.deepEqual(await run(async tx => (await loadPricingInputs(tx, orgId, cart)).functions.map(fn => fn.deliveryCustomization?.id)), [one.id, two.id]);
  const load = () => run(async tx => (await checkoutPricing(tx, orgId)).functions);
  const both = await load();
  assert.deepEqual(both.map(f => [f.id, f.deliveryCustomization?.id, f.deliveryCustomization?.metafields[0].value]),
    [[fn.id, one.id, "First"], [fn.id, two.id, "Second"]]);
  assert.strictEqual(both[0].wasmBytes, both[1].wasmBytes, "checkout loads shared module bytes once");
  assert.equal(both[0].deliveryCustomization?.canReadCustomers, false);
  await withTx(admin.db, tx => installApp(tx, orgId, a.appId, [...scopes, "read_customers"], installer, { merge: false }));
  assert.equal((await load())[0].deliveryCustomization?.canReadCustomers, true);
  assert.deepEqual(await run(tx => listDeliveryCustomizations(tx, orgId, b)), []);
  assert.deepEqual(await withTx(app.db, tx => tx.select().from(deliveryCustomizations), { orgId: other.orgId }), []);
  await assert.rejects(withTx(app.db, tx => tx.insert(deliveryCustomizations).values({ ...one, id: randomUUID() }), { orgId: other.orgId }),
    (e: Error) => isPolicyViolation(e.cause ?? e));
  await assert.rejects(run(tx => tx.insert(deliveryCustomizations).values({ ...one, id: randomUUID(), installationId: b.installationId })),
    (e: Error) => (e.cause as { code: string }).code === "23503");
  const ids = [two.id, one.id];
  const versions = { [one.id]: one.version, [two.id]: two.version };
  const edited = await run(tx => updateDeliveryCustomization(tx, orgId, a, one.id, {
    version: one.version, metafields: [{ ...one.metafields[0], value: "Changed" }],
  }));
  assert.equal(edited.metafields[0].legacyId, one.metafields[0].legacyId);
  await assert.rejects(run(tx => activateDeliveryCustomizations(tx, orgId, a, ids, false, versions)), /changed/);
  assert.equal((await load()).length, 2);
  versions[one.id] = edited.version;
  assert.deepEqual(await run(tx => activateDeliveryCustomizations(tx, orgId, a, ids, false, versions)), { ids });
  assert.deepEqual(await load(), []);
  const log = {
    orgId, id: randomUUID(), functionId: fn.id, deliveryCustomizationId: one.id,
    target: DELIVERY_OPTIONS_TRANSFORM_TARGET, status: "failure" as const, fuelLimit: 10n,
  };
  await run(tx => tx.insert(functionRuns).values(log));
  await assert.rejects(run(tx => tx.insert(functionRuns).values({ ...log, id: randomUUID(), functionId: second.id })), (e: Error) =>
    (e.cause as { code: string }).code === "23503");
  await assert.rejects(run(tx => tx.insert(functionRuns).values({ ...log, id: randomUUID(), deliveryCustomizationId: null })),
    (e: Error) => (e.cause as { code: string }).code === "23514");
  await run(tx => deleteDeliveryCustomization(tx, orgId, a, one.id, edited.version + 1));
  assert.equal(await run(tx => getDeliveryCustomization(tx, orgId, a, one.id)), null);
  const [retained] = await run(tx => tx.select().from(functionRuns).where(eq(functionRuns.id, log.id)));
  assert.equal(retained.deliveryCustomizationId, one.id);
  const [retired] = await run(tx => tx.select().from(deliveryCustomizations).where(eq(deliveryCustomizations.id, one.id)));
  assert.deepEqual(retired.metafields, []);
  assert.notEqual(retired.title, one.title);
  const client = await admin.pool.connect();
  try {
    for (const name of ["0933_cart_transforms", "0934_payment_customizations", "0936_cart_validations", "0937_delivery_customizations"]) {
      const migration = readFileSync(new URL(`../../db/${name}.sql`, import.meta.url), "utf8");
      for (const statement of splitStatements(migration)) await client.query(statement);
    }
  } finally {
    client.release();
  }
  assert.deepEqual((await run(tx => listDeliveryCustomizations(tx, orgId, a))).map(item => item.id), [two.id]);
});

test("ordinary delivery functions and app registrations share the final activation slot", async t => {
  const s = await mockShop("delivery_limit");
  t.after(() => s.dropAll());
  const org = s.orgId;
  const run = <T>(fn: (tx: Tx) => Promise<T>) => withTx(s.db, fn);
  const a = await run(tx => setup(tx, org, "First"));
  const b = await run(tx => setup(tx, org, "Second"));
  const first = await run(tx => installFunction(tx, org, installFunctionInput(moduleBody(a.appId))));
  const second = await run(tx => installFunction(tx, org, installFunctionInput(moduleBody(b.appId))));
  const ordinary = await run(tx => installFunction(tx, org, installFunctionInput(moduleBody())));
  await run(tx => setFunctionEnabled(tx, org, ordinary.id, ordinary.version, true));
  await run(async tx => {
    for (let i = 0; i < 23; i++) await createDeliveryCustomization(tx, org, a, input(first, `Rule ${i}`));
  });
  const final = await Promise.allSettled([
    run(tx => createDeliveryCustomization(tx, org, a, input(first, "Last A"))),
    run(tx => createDeliveryCustomization(tx, org, b, input(second, "Last B"))),
  ]);
  assert.equal(final.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(final.find(r => r.status === "rejected")?.reason.userErrors[0].code, "MAXIMUM_ACTIVE_DELIVERY_CUSTOMIZATIONS");
  const off = await run(tx => createDeliveryCustomization(tx, org, b, input(second, "Inactive", false)));
  await assert.rejects(run(tx => updateDeliveryCustomization(tx, org, b, off.id, { enabled: true, version: off.version })), /25 active/);
  await assert.rejects(run(tx => activateDeliveryCustomizations(tx, org, b, [off.id], true, { [off.id]: off.version })), /25 active/);
  const extra = await s.ok("POST", "/functions", { ...moduleBody(), handle: "overflow" }, 201);
  const refused = await s.admin("POST", `/functions/${extra.id}/enable`, { expectedVersion: extra.version });
  assert.equal(refused.status, 400);
  assert.equal(refused.json.userErrors[0].code, "MAXIMUM_EXCEEDED");
  const cartFns = (await loadPricingInputs(s.db, org, cart)).functions;
  assert.equal(cartFns.length, 25);
  assert.deepEqual(cartFns.filter(f => !f.deliveryCustomization).map(f => f.id), [ordinary.id]);
  assert.equal((await checkoutPricing(s.db, org)).functions.length, 25);
});
