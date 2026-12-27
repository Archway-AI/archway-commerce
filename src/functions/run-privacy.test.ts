import assert from "node:assert/strict";
import { after, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { redactCustomer } from "../customer/privacy.ts";
import { signInCustomer } from "../customer/store.ts";
import { withTx } from "../db/client.ts";
import { functionRuns } from "../db/schema.ts";
import { world } from "../subscriptions/test-support.ts";
import { installFunctionInput } from "./admin-input.ts";
import { recordFunctionRuns, type PendingFunctionRun } from "./apply.ts";
import { createDeliveryCustomization } from "./delivery-customizations.ts";
import { shutdownFunctionHost } from "./host.ts";
import { installFunction } from "./store.ts";
import { DELIVERY_OPTIONS_TRANSFORM_TARGET } from "./targets.ts";
import { staticOutputWasm } from "./test-support.ts";

after(shutdownFunctionHost);

test("a delivery run follows its buyer through a cart transfer, a late write and erasure before checkout", async t => {
  const w = await world("fnprivacy");
  t.after(() => w.t.drop());
  const { db } = w.t;
  const { orgId } = w.shop;
  const first = "first@example.test";
  const next = "second@example.test";
  const buyer = await withTx(db, tx => signInCustomer(tx, orgId, first, new Date()));
  const fn = await withTx(db, async tx => {
    const scopes = ["write_delivery_customizations", "read_customers"];
    const app = await createApp(tx, orgId, { title: "Delivery", kind: "custom", scopes }, "test");
    const { installation } = await installApp(tx, orgId, app.id, scopes, { display: "test", keyId: null }, { merge: false });
    const fn = await installFunction(tx, orgId, installFunctionInput({
      appId: app.id, handle: "private-delivery", title: "Delivery", target: DELIVERY_OPTIONS_TRANSFORM_TARGET,
      inputQuery: "query { cart { buyerIdentity { email } } }",
      wasmBase64: Buffer.from(staticOutputWasm('{"operations":[]}', "diagnostic")).toString("base64"),
    }));
    await createDeliveryCustomization(tx, orgId, { appId: app.id, installationId: installation.id }, {
      title: "Delivery", enabled: true, functionHandle: fn.handle, functionId: fn.id, functionVersion: fn.version,
    });
    return fn;
  });
  const history = () => db.select().from(functionRuns)
    .where(and(eq(functionRuns.orgId, orgId), eq(functionRuns.functionId, fn.id))).orderBy(asc(functionRuns.createdAt), asc(functionRuns.id));
  const made = await w.storefront(`mutation($input: CartInput!) {
      cartCreate(input:$input) { cart { id } userErrors { message } }
    }`, { input: {
      lines: [{ merchandiseId: w.shop.A.gid, quantity: 1 }],
      buyerIdentity: { email: first, deliveryAddressPreferences: [{ deliveryAddress: { country: "CA" } }] },
    } });
  assert.equal(made.json.errors, undefined);
  assert.deepEqual(made.json.data.cartCreate.userErrors, []);
  const id = made.json.data.cartCreate.cart.id;
  const read = async () => {
    const response = await w.storefront("query($id: ID!) { cart(id: $id) { id cost { subtotalAmount { amount } } } }", { id });
    assert.equal(response.json.errors, undefined);
    assert.equal(response.json.data.cart.id, id);
  };
  await read();
  const before = await history();
  const row = before.at(-1)!;
  assert.equal(row.status, "success");
  assert.deepEqual(row.inputJson, { cart: { buyerIdentity: { email: first } } });
  const late: PendingFunctionRun = {
    ...row, deliveryCustomizationId: row.deliveryCustomizationId!, paymentCustomizationId: undefined, validationId: undefined,
    buyerEmail: first, status: "failure", errorCode: "TRAP", errorMessage: first, logs: first, outputJson: { message: first },
  };
  await recordFunctionRuns(db, [late]);
  const allFirst = await history();
  assert.equal(allFirst.at(-1)?.logs, first);
  const moved = await w.storefront(`mutation($id: ID!, $email: String!) {
    cartBuyerIdentityUpdate(cartId:$id, buyerIdentity:{email:$email}) { cart { id } userErrors { message } }
  }`, { id, email: next });
  assert.equal(moved.json.errors, undefined);
  assert.deepEqual(moved.json.data.cartBuyerIdentityUpdate.userErrors, []);
  await read();
  await recordFunctionRuns(db, [late]);
  const transferred = await history();
  const second = transferred.filter(r => JSON.stringify(r.inputJson).includes(next));
  assert.ok(second.length);
  const assertMetricsOnly = (run: typeof row) => {
    assert.deepEqual([run.inputJson, run.outputJson, run.logs, run.errorMessage], [null, null, "", null]);
    assert.equal(run.fuelUsed, row.fuelUsed);
  };
  for (const previous of allFirst) assertMetricsOnly(transferred.find(r => r.id === previous.id)!);
  assertMetricsOnly(transferred.at(-1)!);
  await withTx(db, tx => redactCustomer(tx, orgId, buyer.customer.id, { by: "test", reason: null }, true, new Date()));
  await recordFunctionRuns(db, [late]);
  const erased = await history();
  assert.equal(erased.length, transferred.length + 1);
  assertMetricsOnly(erased.at(-1)!);
  assert.deepEqual(erased.filter(r => JSON.stringify(r.inputJson).includes(next)), second);
});
