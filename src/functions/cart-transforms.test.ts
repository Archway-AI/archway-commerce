import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { eq } from "drizzle-orm";
import { createApp, installApp, uninstallApp } from "../apps/store.ts";
import { priceCart } from "../cart/pricing.ts";
import { loadNewCartItems } from "../cart/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { mockShop } from "../content/test-support.ts";
import { withTx, type Tx } from "../db/client.ts";
import { splitStatements } from "../db/migration-sql.ts";
import { isPolicyViolation, restrictedTestDatabase } from "../db/rls-test-support.ts";
import { cartTransforms, customers, orders, shopFunctions } from "../db/schema.ts";
import { loadPricingInputs } from "../pricing/load.ts";
import { installFunctionInput } from "./admin-input.ts";
import { applyCartTransforms } from "./apply.ts";
import { createCartTransform, deleteCartTransform, findCartTransformFunction, getCartTransform, listCartTransforms } from "./cart-transforms.ts";
import { shutdownFunctionHost } from "./host.ts";
import { installFunction, setFunctionEnabled } from "./store.ts";
import { CART_TRANSFORM_TARGET } from "./targets.ts";
import { staticOutputWasm } from "./test-support.ts";

const cart = { buyerEmail: null, buyerCountry: "CA", deliveryAddress: null };
const scopes = ["write_cart_transforms", "read_products"];
const installer = { display: "Test shop", keyId: null };
const moduleInput = (appId: string, handle = "pack") => ({
  appId, handle, title: "Pack", target: CART_TRANSFORM_TARGET,
  inputQuery: 'query { cart { lines { id quantity } } cartTransform { metafield(namespace:"bundle",key:"settings") { value } } }',
  wasmBase64: Buffer.from(staticOutputWasm('{"operations":[]}')).toString("base64"),
  configuration: { pack: "pair" },
});
const activation = (fn: { id: string; handle: string; version: number }) => ({
  functionHandle: fn.handle, functionId: fn.id, functionVersion: fn.version, blockOnFailure: true,
  metafields: [{ namespace: "bundle", key: "settings", type: "json", value: '{"pack":2}' }],
});
async function setup(tx: Tx, orgId: string, title: string, grants = scopes) {
  const app = await createApp(tx, orgId, { title, kind: "custom", scopes: grants }, "test");
  const { installation } = await installApp(tx, orgId, app.id, grants, installer, { merge: false });
  return { appId: app.id, installationId: installation.id, appLegacyId: String(app.legacyId) };
}

after(shutdownFunctionHost);

test("a deployed module needs a separate activation, and a new installation cannot inherit a pending deployment", async t => {
  const s = await mockShop("transform_deploy");
  t.after(() => s.dropAll());
  const owner = await withTx(s.db, tx => setup(tx, s.orgId, "Packing"));
  const body = moduleInput(owner.appId);
  const fn = await s.ok("POST", "/functions", body, 201);
  assert.equal(fn.appId, owner.appId);
  assert.equal(fn.enabled, false);
  assert.equal((await s.admin("POST", `/functions/${fn.id}/enable`, { expectedVersion: fn.version })).status, 409);
  assert.deepEqual((await loadPricingInputs(s.db, s.orgId, cart)).functions, []);
  assert.equal((await s.admin("POST", "/functions", { ...body, appId: randomUUID() })).status, 403);
  assert.equal((await s.admin("POST", "/functions", { ...body, appId: undefined })).status, 400);
  assert.equal((await s.admin("POST", "/functions", { ...body, apiVersion: "2025-01" })).status, 400);
  assert.equal((await s.admin("POST", "/functions", { ...body, discountClasses: ["PRODUCT"] })).status, 400);
  const active = await withTx(s.db, tx => createCartTransform(tx, s.orgId, owner, activation(fn)));
  assert.notEqual(active.id, fn.id);
  assert.equal((await s.admin("POST", `/functions/${fn.id}/disable`, { expectedVersion: fn.version + 1 })).status, 409);
  await withTx(s.db, tx => uninstallApp(tx, s.orgId, owner.appId, async () => ({})));
  assert.deepEqual((await loadPricingInputs(s.db, s.orgId, cart)).functions, []);
  assert.deepEqual(await s.db.select().from(cartTransforms).where(eq(cartTransforms.orgId, s.orgId)), []);
  await withTx(s.db, tx => installApp(tx, s.orgId, owner.appId, scopes, installer, { merge: false }));
  await assert.rejects(withTx(s.db, tx => installFunction(tx, s.orgId, installFunctionInput(body), owner.installationId)), /installation changed/);
});

test("pricing loads only granted transforms, ordered by activation and isolated by app and shop", async t => {
  const { app, admin } = await restrictedTestDatabase(t, "cart_transform_rls");
  const { orgId } = await seedShop(admin.db);
  const other = await seedShop(admin.db);
  const run = <T>(fn: (tx: Tx) => Promise<T>) => withTx(app.db, fn, { orgId });
  const first = await withTx(admin.db, tx => setup(tx, orgId, "First"));
  const second = await withTx(admin.db, tx => setup(tx, orgId, "Second"));
  const fn = await run(tx => installFunction(tx, orgId, installFunctionInput(moduleInput(first.appId))));
  const otherFn = await run(tx => installFunction(tx, orgId, installFunctionInput(moduleInput(second.appId))));
  const spare = await run(tx => installFunction(tx, orgId, installFunctionInput(moduleInput(first.appId, "spare"))));
  const loaded = () => run(async tx => (await loadPricingInputs(tx, orgId, cart)).functions);
  assert.deepEqual(await loaded(), []);
  await assert.rejects(run(tx => setFunctionEnabled(tx, orgId, fn.id, fn.version, true)), /cartTransformCreate/);
  await assert.rejects(run(tx => createCartTransform(tx, orgId, first, activation(otherFn))), /No deployed/);
  const b = await run(tx => createCartTransform(tx, orgId, second, activation(otherFn)));
  const a = await run(tx => createCartTransform(tx, orgId, first, activation(fn)));
  assert.notEqual(a.id, b.id);
  assert.match(a.metafields[0].legacyId!, /^\d+$/);
  assert.notEqual(a.metafields[0].legacyId, b.metafields[0].legacyId);
  const live = await loaded();
  assert.deepEqual(live.map(row => row.id), [otherFn.id, fn.id]);
  assert.deepEqual(live[1].configuration, { pack: "pair" });
  assert.deepEqual(live[1].cartTransform, { id: a.id, ...first, metafields: a.metafields, blockOnFailure: true, canReadCustomers: false });
  assert.deepEqual(await run(tx => listCartTransforms(tx, orgId, first)), [a]);
  assert.equal(await run(tx => getCartTransform(tx, orgId, first, b.id)), null);
  await assert.rejects(run(tx => createCartTransform(tx, orgId, first, activation(fn))), /already registered/);
  await assert.rejects(run(tx => createCartTransform(tx, orgId, first, activation(spare))), /only one/);
  await assert.rejects(run(tx => deleteCartTransform(tx, orgId, first, b.id)), /not found/);
  assert.deepEqual(await withTx(app.db, tx => tx.select().from(cartTransforms), { orgId: other.orgId }), []);
  await assert.rejects(withTx(app.db, tx => tx.insert(cartTransforms).values({ ...a, id: randomUUID() }), { orgId: other.orgId }),
    (e: Error) => isPolicyViolation(e.cause ?? e));
  await run(tx => deleteCartTransform(tx, orgId, first, a.id));
  await assert.rejects(run(tx => createCartTransform(tx, orgId, first, activation(fn))), /changed after submission/);
  assert.equal((await run(tx => findCartTransformFunction(tx, orgId, first, fn.handle)))?.version, fn.version + 2);
  await withTx(admin.db, tx => installApp(tx, orgId, second.appId, ["read_products"], installer, { merge: false }));
  assert.deepEqual(await loaded(), []);
  await withTx(admin.db, tx => installApp(tx, orgId, second.appId, scopes, installer, { merge: false }));
  assert.deepEqual(await loaded(), []);
  // Even an accidentally enabled module has no pricing authority without a registration.
  await admin.db.update(shopFunctions).set({ enabled: true }).where(eq(shopFunctions.id, fn.id));
  assert.deepEqual(await loaded(), []);
  const migration = readFileSync(new URL("../../db/0933_cart_transforms.sql", import.meta.url), "utf8");
  const client = await admin.pool.connect();
  try {
    for (const statement of splitStatements(migration)) await client.query(statement);
  } finally {
    client.release();
  }
  assert.deepEqual(await loaded(), []);
});

test("each transform's live installation grant controls the customer data its Wasm guest receives", async t => {
  const { app, admin } = await restrictedTestDatabase(t, "cart_transform_customer_access");
  const { orgId } = await seedShop(admin.db);
  const customerId = randomUUID();
  const email = "buyer@example.com";
  const phone = "+16135550128";
  await admin.db.insert(customers).values({
    orgId, id: customerId, legacyId: 815n, email, phone, firstName: "Ann", lastName: "Buyer", tags: ["vip"],
  });
  await admin.db.insert(orders).values({
    orgId, id: randomUUID(), legacyId: 816n, customerId, number: 816, currency: "CAD", placedAt: new Date(),
    financialStatus: "paid", subtotalMinor: 100n, totalMinor: 100n, capturedMinor: 100n,
    stripeCheckoutSessionId: "fixture-816", stripeAmountTotalMinor: 100n,
  });
  const run = <T>(fn: (tx: Tx) => Promise<T>) => withTx(app.db, fn, { orgId });
  const inputQuery = `query {
    cart {
      lines { quantity }
      buyer: buyerIdentity {
        email phone isAuthenticated
        customer { ...Profile }
      }
      billingAddress { address1 phone }
      deliveryGroups { destination: deliveryAddress { address1 phone } }
    }
  }
  fragment Profile on Customer { id firstName lastName email numberOfOrders hasAnyTag(tags: ["vip"]) }`;
  const activate = async (name: string, grants: string[]) => {
    const owner = await withTx(admin.db, tx => setup(tx, orgId, name, grants));
    const fn = await run(tx => installFunction(tx, orgId, installFunctionInput({ ...moduleInput(owner.appId), inputQuery })));
    await run(tx => createCartTransform(tx, orgId, owner, activation(fn)));
    return { ...owner, functionId: fn.id };
  };
  const limited = await activate("No access", scopes);
  const buyerApp = await activate("Buyer access", [...scopes, "write_customers", "read_customers"]);
  const deliveryAddress = { countryCode: "CA", address1: "Delivery street", phone };
  const buyer = {
    ...cart, id: randomUUID(), token: "test", buyerEmail: email, buyerPhone: phone, currency: "CAD",
    verifiedCustomerId: customerId, attributes: [], discountCodes: [], deliveryAddress,
    billingAddress: {
      ...deliveryAddress, address1: "Billing street", address2: null, name: null, firstName: null, lastName: null,
      company: null, city: null, province: null, provinceCode: null, zip: null, country: null,
    },
  };
  const read = (allowed: boolean) => run(async tx => {
    const { variants: [variant] } = await loadNewCartItems(tx, orgId, buyer.id, ["11"]);
    const line = { id: randomUUID(), variantId: variant.id, quantity: 1, attributes: [], position: 1, sellingPlanId: null, discountable: true };
    const inputs = await loadPricingInputs(tx, orgId, buyer);
    const priceLines = [{ id: line.id, quantity: line.quantity, unitMinor: BigInt(variant.priceMinor), requiresShipping: true }];
    const priceContext = { shipping: inputs.shipping, destination: inputs.destination };
    const basePricing = priceCart(priceLines, [], buyer.currency, priceContext);
    assert.deepEqual(inputs.functions.map(fn => [fn.id, fn.cartTransform?.canReadCustomers]), [
      [limited.functionId, false], [buyerApp.functionId, allowed],
    ]);
    const { runs, blocked } = await applyCartTransforms({
      orgId, cart: buyer, entries: [{ line, variant }], priceLines, priceContext, basePricing,
      discounts: [], presentmentCurrencyRate: "1.0", verifiedCustomer: inputs.verifiedCustomer, functions: inputs.functions,
    });
    assert.equal(blocked, false, JSON.stringify(runs.map(r => r.errorMessage)));
    const hidden = { cart: { lines: [{ quantity: 1 }], buyer: null, billingAddress: null, deliveryGroups: [{ destination: null }] } };
    assert.deepEqual(runs[0].inputJson, hidden);
    assert.deepEqual(runs[1].inputJson, allowed ? { cart: {
      lines: [{ quantity: 1 }],
      buyer: { email, phone, isAuthenticated: true, customer: {
        id: "gid://shopify/Customer/815", firstName: "Ann", lastName: "Buyer", email, numberOfOrders: 1, hasAnyTag: true,
      } },
      billingAddress: { address1: "Billing street", phone },
      deliveryGroups: [{ destination: { address1: "Delivery street", phone } }],
    } } : hidden);
    assert.ok(runs.every(r => r.status === "success" && r.fuelUsed > 0n));
  });
  await read(true);
  for (const grant of ["write_customers", "read_customers", null]) {
    await withTx(admin.db, tx => installApp(tx, orgId, buyerApp.appId, grant ? [...scopes, grant] : scopes, installer, { merge: false }));
    await read(grant !== null);
  }
});
