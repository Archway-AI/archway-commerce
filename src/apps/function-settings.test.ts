import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { mockShop, type MockShop } from "../content/test-support.ts";
import { withTx } from "../db/client.ts";
import { staticOutputWasm } from "../functions/test-support.ts";
import { createKey } from "../governance/keys.ts";
import type { Json } from "../orders/test-support.ts";
import { installApp } from "./store.ts";

describe("Merchant Function settings", () => {
  let s: MockShop;
  before(async () => {
    s = await mockShop("function_settings", {
      events: { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false },
    });
  });
  after(async () => { await s.dropAll(); });

  async function install(title: string, scopes: string[], appUrl = "https://rules.example/console?session=discard") {
    const { app } = await s.ok("POST", "/apps", { kind: "custom", title, scopes, appUrl }, 201);
    const path = "/apps/" + app.id;
    const { accessToken } = await s.ok("POST", path + "/install", {});
    const deploy = (handle: string, target: string, settings: Json = {}) => s.ok("POST", "/functions", {
      appId: app.id, target, handle, title: handle, ...settings,
      inputQuery: "query { cart { lines { id } } }",
      wasmBase64: Buffer.from(staticOutputWasm('{"operations":[]}')).toString("base64"),
    }, 201);
    const read = async () => (await s.ok("GET", path)).app.functionSettings;
    async function mutate(selection: string, variables: Json = {}) {
      const query = "mutation" + (variables.id ? "($id:ID!)" : "") + " { result:" + selection + " }";
      const res = await s.app.request("/admin/api/2026-10/graphql.json", {
        method: "POST", body: JSON.stringify({ query, variables }),
        headers: { "content-type": "application/json", "x-shopify-access-token": accessToken, "idempotency-key": randomUUID() },
      });
      const body = await res.json() as Json;
      assert.equal(res.status, 200);
      assert.equal(body.errors, undefined, JSON.stringify(body.errors));
      assert.deepEqual(body.data.result.userErrors, []);
      return body.data.result.item;
    }
    return { path, app, deploy, read, mutate };
  }

  test("opt-out hides creation but leaves the installed app's current delivery rules editable", async () => {
    const scopes = ["write_delivery_customizations", "read_delivery_customizations"];
    const { path, app, read, deploy, mutate } = await install("Local routes", scopes);
    const fn = await deploy("same-day", "cart.delivery-options.transform.run", {
      description: "Local delivery", ui: { enableCreate: false, paths: { details: "/rules/:id?tab=shipping" } },
    });
    assert.deepEqual(await read(), []);
    const first = await mutate('deliveryCustomizationCreate(deliveryCustomization:{functionHandle:"same-day",title:"Weekdays"}) {item:deliveryCustomization{id} userErrors{message}}');
    const second = await mutate('deliveryCustomizationCreate(deliveryCustomization:{functionHandle:"same-day",title:"Weekends"}) {item:deliveryCustomization{id} userErrors{message}}');
    const id = second.id.split("/").at(-1);
    assert.equal((await read())[0].owners.length, 2);
    await mutate('deliveryCustomizationDelete(id:$id){item:deletedId userErrors{message}}', { id: first.id });
    assert.deepEqual(await read(), [{
      id: fn.id, title: "same-day", apiType: "delivery_customization", description: "Local delivery", createUrl: null,
      owners: [{ id, title: "Weekends", detailsUrl: "https://rules.example/console/rules/" + id + "?tab=shipping" }],
    }]);
    const staff = await createKey(s.db, { orgId: s.orgId, kind: "person", role: "staff", display: "Staff" });
    const staffView = await s.admin("GET", path, undefined, staff.key);
    assert.equal(staffView.status, 200);
    assert.equal(staffView.json.app.functionSettings, undefined);
    assert.ok((await s.ok("GET", "/apps")).apps.every((row: Json) => row.functionSettings === undefined));
    const other = await install("Other routes", scopes);
    assert.deepEqual(await other.read(), []);
    await withTx(s.db, tx => installApp(tx, s.orgId, app.id, ["read_delivery_customizations"], { display: "Owner", keyId: null }, { merge: false }));
    assert.deepEqual(await read(), []);
    await s.ok("POST", path + "/uninstall", {});
    assert.equal(await read(), undefined);
    await s.ok("POST", path + "/install", {});
    assert.deepEqual(await read(), []);
  });

  test("payment, validation and cart transform use their own registrations and respect the one-transform limit", async () => {
    const { deploy, read, mutate } = await install("Checkout rules", ["write_payment_customizations", "write_validations", "write_cart_transforms"]);
    const payment = await deploy("pay", "cart.payment-methods.transform.run", { ui: { paths: { create: "/pay/new" } } });
    await deploy("check", "cart.validations.generate.run", { ui: { paths: { details: "/check/:id" } } });
    await deploy("merge", "cart.transform.run", { ui: { paths: { details: "/merge/:id" } } });
    await deploy("alternate", "cart.transform.run");
    const base = "https://rules.example/console/";
    assert.deepEqual((await read()).map((row: Json) => row.createUrl), [base + "pay/new", base, base, base]);
    const pay = await mutate('paymentCustomizationCreate(paymentCustomization:{functionHandle:"pay",title:"Local"}){item:paymentCustomization{id} userErrors{message}}');
    const check = await mutate('validationCreate(validation:{functionHandle:"check"}){item:validation{id} userErrors{message}}');
    const cart = await mutate('cartTransformCreate(functionHandle:"merge"){item:cartTransform{id} userErrors{message}}');
    const settings = await read();
    assert.equal(settings.length, 3);
    assert.equal(settings[0].id, payment.id);
    assert.deepEqual(settings[0].owners, [{ id: pay.id.split("/").at(-1), title: "Local", detailsUrl: base }]);
    assert.equal(settings[1].owners[0].detailsUrl, base + "check/" + check.id.split("/").at(-1));
    assert.equal(settings[2].owners[0].detailsUrl, base + "merge/" + cart.id.split("/").at(-1));
    assert.equal(settings[2].createUrl, null);
  });

  test("an app URL unsuitable for navigation never receives a Function link", async () => {
    const { deploy, read } = await install("Unsafe app", ["write_validations"], "http://outside.example/");
    await deploy("cart-check", "cart.validations.generate.run");
    assert.deepEqual(await read(), []);
  });
});
