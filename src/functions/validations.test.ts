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
import { cartValidations, functionRuns, shopFunctions } from "../db/schema.ts";
import { loadPricingInputs } from "../pricing/load.ts";
import { installFunctionInput } from "./admin-input.ts";
import { shutdownFunctionHost } from "./host.ts";
import {
  createValidation, deleteValidation, findValidationFunction,
  getValidation, listValidations, updateValidation,
} from "./validations.ts";
import { installFunction } from "./store.ts";
import { PAYMENT_CUSTOMIZATION_TARGET, VALIDATION_TARGET } from "./targets.ts";
import { staticOutputWasm } from "./test-support.ts";

const cart = { buyerEmail: null, buyerCountry: "CA", deliveryAddress: null };
const checkoutPricing = (db: Queryable, orgId: string) =>
  loadPricingInputs(db, orgId, cart, undefined, [], undefined, { paymentCustomizations: true });
const scopes = ["write_validations"];
const installer = { display: "Test shop", keyId: null };
const moduleBody = (appId?: string) => ({
  appId, handle: "cart-guard", title: "Cart guard",
  target: VALIDATION_TARGET, apiType: "validation", apiVersion: "2026-10",
  inputQuery: 'query { cart { lines { id quantity } } buyerJourney { step } validation { metafield(namespace:"rules",key:"settings") { value } } }',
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

test("module deployment requires write_validations and a distinct registration to run", async t => {
  const s = await mockShop("validation_deployment");
  t.after(() => s.dropAll());
  const org = s.orgId;
  const owner = await withTx(s.db, tx => setup(tx, org, "Cart validations"));
  const body = moduleBody(owner.appId);
  const fn = await s.ok("POST", "/functions", body, 201);
  assert.equal(fn.enabled, false);
  await assert.rejects(withTx(s.db, tx => tx.update(shopFunctions).set({ enabled: true }).where(eq(shopFunctions.id, fn.id))),
    (e: Error) => (e.cause as { code: string }).code === "23514");
  assert.equal((await s.admin("POST", `/functions/${fn.id}/enable`, { expectedVersion: fn.version })).status, 409);
  assert.equal((await s.admin("POST", "/functions", { ...body, appId: undefined })).status, 400);
  assert.equal((await s.admin("POST", "/functions", { ...body, target: PAYMENT_CUSTOMIZATION_TARGET })).status, 400);
  assert.deepEqual((await checkoutPricing(s.db, org)).functions, []);
  assert.equal((await s.admin("POST", "/functions", { ...body, apiVersion: "2026-07" })).status, 400);
  const created = await withTx(s.db, tx => createValidation(tx, org, owner, { functionHandle: fn.handle, functionVersion: fn.version }));
  assert.notEqual(created.id, fn.id);
  assert.deepEqual([created.title, created.enabled, created.blockOnFailure], [fn.title, false, false]);
  assert.deepEqual((await loadPricingInputs(s.db, org, cart)).functions, []);
  const row = await withTx(s.db, tx => updateValidation(tx, org, owner, created.id, {
    ...input(fn, "Private text"), blockOnFailure: true, version: created.version,
  }));
  const [active] = (await loadPricingInputs(s.db, org, cart)).functions;
  assert.equal(active.validation?.id, row.id);
  assert.equal(active.validation?.blockOnFailure, true);
  await withTx(s.db, tx => installApp(tx, org, owner.appId, ["read_products"], installer, { merge: false }));
  assert.equal((await s.admin("POST", "/functions", { ...body, handle: "denied" })).status, 403);
  assert.deepEqual((await checkoutPricing(s.db, org)).functions, []);
  await withTx(s.db, tx => installApp(tx, org, owner.appId, scopes, installer, { merge: false }));
  const disabled = await getValidation(s.db, org, owner, row.id);
  assert.equal(disabled?.enabled, false);
  assert.equal(disabled?.version, row.version + 1);
  await assert.rejects(withTx(s.db, tx => updateValidation(tx, org, owner, row.id, { version: row.version, enabled: true })), /changed/);
  await withTx(s.db, tx => uninstallApp(tx, org, owner.appId, async () => ({})));
  assert.deepEqual((await checkoutPricing(s.db, org)).functions, []);
  const events = await s.t_pool_rows(`select audience_installation_id, topic, payload from base.cm__outbox where org_id=$1
    and topic in ('validations/update','functions/update') order by created_at, id`, [org]);
  assert.equal(events.length, 7);
  assert.ok(events.every(event => event.audience_installation_id === owner.installationId));
  const changes = events.filter(event => event.topic === "validations/update").map(event => event.payload);
  assert.deepEqual(changes.map(e => e.operation), ["create", "update", "update", "delete"]);
  assert.deepEqual(changes[1], {
    id: created.id, function_id: fn.id, enabled: true, block_on_failure: true, version: row.version, operation: "update",
  });
  assert.ok(!JSON.stringify(events).includes("Private text"));
});

test("a pending validation creation expires on scope reduction even when write access returns before approval", async t => {
  const s = await mockShop("validation_regrant");
  t.after(() => s.dropAll());
  const org = s.orgId;
  const app = await withTx(s.db, tx => createApp(tx, org, { title: "Regrant", kind: "custom", scopes }, "test"));
  const grant = (next: string[]) => withTx(s.db, tx => installApp(tx, org, app.id, next, installer, { merge: false }));
  const initial = await grant(scopes);
  const owner = { appId: app.id, installationId: initial.installation.id };
  const fn = await s.ok("POST", "/functions", moduleBody(app.id), 201);
  const held = await s.app.request("/admin/api/2026-10/graphql.json", {
    method: "POST", headers: {
      "content-type": "application/json", "x-shopify-access-token": initial.token!.token,
      "idempotency-key": randomUUID(), "x-archway-approval": "required",
    },
    body: JSON.stringify({ query: `mutation {
      validationCreate(validation: {functionHandle:"cart-guard", title:"Pending", enable:true}) {
        userErrors {code}
      }
    }` }),
  });
  const body = await held.json() as { data: { validationCreate: { userErrors: { code: string }[] } } };
  assert.equal(body.data.validationCreate.userErrors[0].code, "PENDING_APPROVAL");
  const pending = held.headers.get("x-governance-request");
  assert.ok(pending);
  await grant(["read_validations"]);
  await grant(["read_validations"]);
  assert.equal((await grant(scopes)).installation.id, owner.installationId);
  assert.deepEqual(await findValidationFunction(s.db, org, owner, fn.handle), { id: fn.id, version: fn.version + 1 });
  const receipt = await s.ok("POST", `/approvals/${pending}/approve`, {});
  assert.equal(receipt.approval.status, "failed");
  assert.deepEqual(await listValidations(s.db, org, owner), []);
  assert.deepEqual((await checkoutPricing(s.db, org)).functions, []);
});

test("validations isolate app and tenant data, share module bytes and retain run IDs through deletion and migration replay", async t => {
  const { admin, app } = await restrictedTestDatabase(t, "validation_registration");
  const { orgId } = await seedShop(admin.db);
  const other = await seedShop(admin.db);
  const run = <T>(fn: (tx: Tx) => Promise<T>) => withTx(app.db, fn, { orgId });
  const a = await withTx(admin.db, tx => setup(tx, orgId, "Alpha"));
  const b = await withTx(admin.db, tx => setup(tx, orgId, "Beta"));
  const fn = await run(tx => installFunction(tx, orgId, installFunctionInput(moduleBody(a.appId))));
  const second = await run(tx => installFunction(tx, orgId, installFunctionInput(moduleBody(b.appId))));
  assert.equal((await run(tx => findValidationFunction(tx, orgId, b, fn.handle)))?.id, second.id);
  await assert.rejects(run(tx => createValidation(tx, orgId, a, input(second, "Other"))), /cannot be changed/);
  const one = await run(tx => createValidation(tx, orgId, a, input(fn, "First")));
  const two = await run(tx => createValidation(tx, orgId, a, input(fn, "Second")));
  assert.deepEqual(await run(async tx => (await loadPricingInputs(tx, orgId, cart)).functions.map(f => f.validation?.id)), [one.id, two.id]);
  const load = () => run(async tx => (await checkoutPricing(tx, orgId)).functions);
  const both = await load();
  assert.deepEqual(both.map(f => [f.id, f.validation?.id, f.validation?.metafields[0].value]),
    [[fn.id, one.id, "First"], [fn.id, two.id, "Second"]]);
  assert.strictEqual(both[0].wasmBytes, both[1].wasmBytes, "checkout loads shared module bytes once");
  assert.equal(both[0].validation?.canReadCustomers, false);
  await withTx(admin.db, tx => installApp(tx, orgId, a.appId, [...scopes, "read_customers"], installer, { merge: false }));
  assert.equal((await load())[0].validation?.canReadCustomers, true);
  assert.deepEqual(await run(tx => listValidations(tx, orgId, b)), []);
  await assert.rejects(run(tx => tx.insert(cartValidations).values({
    ...one, id: randomUUID(), installationId: b.installationId,
  })), (e: Error) => (e.cause as { code: string }).code === "23503");
  assert.deepEqual(await withTx(app.db, tx => tx.select().from(cartValidations), { orgId: other.orgId }), []);
  await assert.rejects(withTx(app.db, tx => tx.insert(cartValidations).values({ ...one, id: randomUUID() }), { orgId: other.orgId }),
    (e: Error) => isPolicyViolation(e.cause ?? e));
  const edited = await run(tx => updateValidation(tx, orgId, a, one.id, {
    version: one.version, metafields: [{ ...one.metafields[0], value: "Changed" }],
  }));
  assert.equal(edited.metafields[0].legacyId, one.metafields[0].legacyId);
  await assert.rejects(run(tx => updateValidation(tx, orgId, a, one.id, { version: one.version, enabled: false })), /changed/);
  await assert.rejects(run(tx => updateValidation(tx, orgId, b, one.id, { version: edited.version, enabled: false })), /not found/);
  await assert.rejects(run(tx => deleteValidation(tx, orgId, a, one.id, one.version)), /changed/);
  assert.equal((await load()).length, 2);
  const log = {
    orgId, id: randomUUID(), functionId: fn.id, validationId: one.id,
    target: VALIDATION_TARGET, status: "failure" as const, fuelLimit: 10n,
  };
  await run(tx => tx.insert(functionRuns).values(log));
  await assert.rejects(run(tx => tx.insert(functionRuns).values({ ...log, id: randomUUID(), functionId: second.id })), (e: Error) =>
    (e.cause as { code: string }).code === "23503");
  await assert.rejects(run(tx => tx.insert(functionRuns).values({ ...log, id: randomUUID(), validationId: null })), (e: Error) =>
    (e.cause as { code: string }).code === "23514");
  await run(tx => deleteValidation(tx, orgId, a, one.id, edited.version));
  assert.deepEqual((await load()).map(f => f.validation?.id), [two.id]);
  assert.equal(await run(tx => getValidation(tx, orgId, a, one.id)), null);
  const [retained] = await run(tx => tx.select().from(functionRuns).where(eq(functionRuns.id, log.id)));
  assert.equal(retained.validationId, one.id);
  const [retired] = await run(tx => tx.select().from(cartValidations).where(eq(cartValidations.id, one.id)));
  assert.deepEqual(retired.metafields, []);
  assert.notEqual(retired.title, one.title);
  const client = await admin.pool.connect();
  try {
    for (const name of ["0933_cart_transforms", "0934_payment_customizations", "0936_cart_validations"]) {
      const migration = readFileSync(new URL(`../../db/${name}.sql`, import.meta.url), "utf8");
      for (const statement of splitStatements(migration)) await client.query(statement);
    }
  } finally {
    client.release();
  }
  assert.deepEqual((await run(tx => listValidations(tx, orgId, a))).map(item => item.id), [two.id]);
});

test("two installations racing for the final active validation slot cannot exceed the shop limit", async t => {
  const s = await mockShop("validation_limit");
  t.after(() => s.dropAll());
  const org = s.orgId;
  const run = <T>(fn: (tx: Tx) => Promise<T>) => withTx(s.db, fn);
  const a = await run(tx => setup(tx, org, "First"));
  const b = await run(tx => setup(tx, org, "Second"));
  const first = await run(tx => installFunction(tx, org, installFunctionInput(moduleBody(a.appId))));
  const second = await run(tx => installFunction(tx, org, installFunctionInput(moduleBody(b.appId))));
  await run(async tx => {
    for (let i = 0; i < 24; i++) await createValidation(tx, org, a, input(first, `Rule ${i}`));
  });
  const final = await Promise.allSettled([
    run(tx => createValidation(tx, org, a, input(first, "Last A"))),
    run(tx => createValidation(tx, org, b, input(second, "Last B"))),
  ]);
  assert.equal(final.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(final.find(r => r.status === "rejected")?.reason.userErrors[0].code, "MAX_VALIDATIONS_ACTIVATED");
  const off = await run(tx => createValidation(tx, org, b, input(second, "Inactive", false)));
  await assert.rejects(run(tx => updateValidation(tx, org, b, off.id, { enabled: true, version: off.version })), /25 active/);
  assert.equal((await loadPricingInputs(s.db, org, cart)).functions.length, 25);
  assert.equal((await checkoutPricing(s.db, org)).functions.length, 25);
});
