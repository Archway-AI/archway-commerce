import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { govPolicy, govRequests } from "../db/schema.ts";
import { gid } from "../format.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, world, type Json, type World } from "../subscriptions/test-support.ts";

const fields = `id options { id name position optionValues { id name hasVariants } }
  variants(first:20) { nodes { id title position price sku inventoryQuantity selectedOptions { name value } } }`;
const result = `product { ${fields} } userErrors { code field message }`;
const read = `query($id:ID!) { result:product(id:$id) { ${fields} } }`;
const create = `mutation($id:ID!, $options:[OptionCreateInput!]!, $strategy:ProductOptionCreateVariantStrategy) {
  result:productOptionsCreate(productId:$id,options:$options,variantStrategy:$strategy){${result}}
}`;
const update = `mutation($id:ID!, $option:OptionUpdateInput!, $add:[OptionValueCreateInput!], $rename:[OptionValueUpdateInput!], $drop:[ID!], $strategy:ProductOptionUpdateVariantStrategy) {
  result:productOptionUpdate(productId:$id,option:$option,optionValuesToAdd:$add,optionValuesToUpdate:$rename,optionValuesToDelete:$drop,variantStrategy:$strategy){${result}}
}`;
const reorder = `mutation($id:ID!, $options:[OptionReorderInput!]!) {
  result:productOptionsReorder(productId:$id, options:$options){${result}}
}`;
const remove = `mutation($id:ID!, $options:[ID!]!, $strategy:ProductOptionDeleteStrategy) {
  result:productOptionsDelete(productId:$id,options:$options,strategy:$strategy){deletedOptionsIds ${result}}
}`;
const size = (value: string, priceMinor = 1250) => ({ options: [{ name: "Size", value }], sku: value, priceMinor });
const color = { name: "Color", position: 1, values: [{ name: "Red" }, { name: "Blue" }] };

describe("Admin product option edits", () => {
  let w: World;
  let restore: () => void;
  before(async () => {
    restore = setLogSink(() => {});
    w = await world("agqloptedit", { adminBucketSize: 50000 });
  });
  after(async () => {
    restore();
    await w.t.drop();
  });

  async function product(handle: string, variants: Json[]) {
    const response = await w.admin("/products", { title: handle, handle, variants });
    const row = await response.json() as Json;
    assert.equal(response.status, 201, JSON.stringify(row));
    return gid("Product", row.legacyId);
  }

  async function post(query: string, variables: Json, key: string = randomUUID(), token = ADMIN_TOKEN) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, "idempotency-key": key },
      body: JSON.stringify({ query, variables }),
    });
    const body = await response.json() as Json;
    assert.equal(response.status, 200, JSON.stringify(body));
    return { ...body, request: response.headers.get("x-governance-request") } as Json;
  }

  async function run(query: string, variables: Json, key?: string, token?: string) {
    const body = await post(query, variables, key, token);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return { ...body.data.result, request: body.request } as Json;
  }

  async function once(query: string, variables: Json) {
    const key = randomUUID();
    const response = await run(query, variables, key);
    assert.deepEqual(response.userErrors, []);
    assert.ok(response.request);
    assert.deepEqual(await run(query, variables, key), response);
    return response;
  }

  test("IDs, inventory, prices and selections round-trip through all four mutations, retries, and a new storefront read", async () => {
    const id = await product("options-shirt", [
      { ...size("S"), inventoryQuantities: [{ locationId: w.shop.locationId, availableQuantity: 8 }] },
      { ...size("L", 1550), inventoryQuantities: [{ locationId: w.shop.locationId, availableQuantity: 5 }] },
    ]);
    const initial = await run(read, { id });
    const [small, large] = initial.variants.nodes;
    const created = await once(create, { id, options: [color] });
    const [hue, fit] = created.product.options;
    const [red, blue] = hue.optionValues;
    assert.deepEqual([hue.position, fit.position], [1, 2]);
    assert.deepEqual([red.hasVariants, blue.hasVariants], [true, false]);
    assert.deepEqual(created.product.variants.nodes.map((v: Json) => v.title), ["Red / S", "Red / L"]);
    assert.equal(fit.id, initial.options[0].id);

    const renamed = await once(update, {
      id, option: { id: hue.id, name: "Shade" }, add: [{ name: "Mint" }], rename: [{ id: red.id, name: "Rose" }], drop: [blue.id],
    });
    const shade = renamed.product.options[0];
    assert.equal(shade.id, hue.id);
    assert.deepEqual(shade.optionValues[0], { ...red, name: "Rose" });
    assert.deepEqual(shade.optionValues.map((v: Json) => v.name), ["Rose", "Mint"]);

    const moved = await once(reorder, { id, options: [
      { id: fit.id, values: fit.optionValues.map((v: Json) => ({ id: v.id })).reverse() }, { id: hue.id },
    ] });
    const rows = moved.product.variants.nodes;
    assert.deepEqual(rows.map((v: Json) => [v.id, v.sku, v.price, v.title]), [
      [large.id, "L", large.price, "L / Rose"], [small.id, "S", small.price, "S / Rose"],
    ]);
    const shop = await w.storefront(`query { product(handle:"options-shirt"){ variants(first:10){nodes{id title selectedOptions{name value}}} } }`);
    assert.equal(shop.json.errors, undefined, JSON.stringify(shop.json.errors));
    assert.deepEqual(shop.json.data.product.variants.nodes, rows.map(({ id, title, selectedOptions }: Json) => ({ id, title, selectedOptions })));

    const deleted = await once(remove, { id, options: [hue.id], strategy: "NON_DESTRUCTIVE" });
    assert.deepEqual(deleted.deletedOptionsIds, [hue.id]);
    assert.deepEqual(deleted.product.options, [{ ...fit, position: 1, optionValues: [...fit.optionValues].reverse() }]);
    assert.deepEqual(deleted.product.variants.nodes.map((v: Json) => [v.id, v.inventoryQuantity]), [[large.id, 5], [small.id, 8]]);
  });

  test("standalone variant becomes the first choice and returns to Default Title without changing ID", async () => {
    const id = await product("standalone-option", [{ priceMinor: 2000 }]);
    const initial = await run(read, { id });
    const made = await once(create, { id, options: [{ name: "Finish", values: [{ name: "Satin" }] }] });
    assert.equal(made.product.variants.nodes[0].title, "Satin");
    assert.equal(made.product.options.length, 1);
    const deleted = await once(remove, { id, options: [made.product.options[0].id] });
    assert.deepEqual(deleted.product.variants, initial.variants);
  });

  test("invalid references, collisions, destructive strategies and mixed keys leave every selection unchanged", async () => {
    const id = await product("option-rollback", [size("S"), size("L")]);
    const initial = await run(read, { id });
    const [option] = initial.options;
    const other = await product("other-option", [size("S")]);
    const [foreign] = (await run(read, { id: other })).options;
    for (const [query, args, code] of [
      [update, { option: { id: option.id, name: "Fit" }, drop: [option.optionValues[0].id] }, "OPTION_VALUE_HAS_VARIANTS"],
      [update, { option: { id: option.id }, add: [{ name: "L" }] }, "DUPLICATED_OPTION_VALUE"],
      [update, { option: { id: option.id, position: 2 } }, "INVALID_POSITION"],
      [update, { option: { id: option.id }, add: [{ name: "XL" }], strategy: "MANAGE" }, null],
      [remove, { options: [foreign.id] }, "OPTION_DOES_NOT_EXIST"],
      [remove, { options: [option.id] }, "CANNOT_DELETE_OPTION_WITH_MULTIPLE_VALUES"],
      [remove, { options: [option.id], strategy: "NON_DESTRUCTIVE" }, "CANNOT_USE_NON_DESTRUCTIVE_STRATEGY"],
      [remove, { options: [option.id], strategy: "POSITION" }, "CANNOT_USE_NON_DESTRUCTIVE_STRATEGY"],
      [reorder, { options: [{ id: option.id, name: "Size" }] }, "MIXING_ID_AND_NAME_KEYS_IS_NOT_ALLOWED"],
      [reorder, { options: [{ name: "Size", values: [{ name: "S" }] }] }, "MISSING_OPTION_VALUE"],
      [create, { options: [{ ...color, position: 3 }] }, "POSITION_OUT_OF_BOUNDS"],
      [create, { options: [color], strategy: "CREATE" }, null],
    ] as const) {
      const refused = await run(query, { id, ...args });
      assert.equal(refused.userErrors[0].code, code, JSON.stringify(refused));
    }
    assert.deepEqual(await run(read, { id }), initial);
  });

  test("names can be swapped atomically and then reordered by name", async () => {
    const id = await product("value-swap", [size("S"), size("L")]);
    const [option] = (await run(read, { id })).options;
    const [small, large] = option.optionValues;
    const result = await once(update, { id, option: { id: option.id }, rename: [{ id: small.id, name: "L" }, { id: large.id, name: "S" }] });
    assert.deepEqual(result.product.options[0].optionValues, [{ ...small, name: "L" }, { ...large, name: "S" }]);
    const moved = await once(reorder, { id, options: [{ name: "Size", values: [{ name: "S" }, { name: "L" }] }] });
    assert.deepEqual(moved.product.variants.nodes.map((v: Json) => v.sku), ["L", "S"]);
  });

  test("multiple explicit positions are applied together and remain contiguous after edits", async () => {
    const id = await product("option-positions", [size("M")]);
    const created = await once(create, { id, options: [
      { name: "Fit", position: 3, values: [{ name: "Slim" }] }, color,
    ] });
    const [hue, original, fit] = created.product.options;
    assert.equal(created.product.variants.nodes[0].title, "Red / M / Slim");
    const moved = await once(update, { id, option: { id: fit.id, position: 1 } });
    assert.deepEqual(moved.product.options.map((o: Json) => [o.id, o.position]), [[fit.id, 1], [hue.id, 2], [original.id, 3]]);
    assert.equal(moved.product.variants.nodes[0].title, "Slim / Red / M");
    const removed = await once(remove, { id, options: [fit.id, hue.id], strategy: "NON_DESTRUCTIVE" });
    assert.deepEqual(removed.deletedOptionsIds, [fit.id, hue.id]);
    assert.deepEqual(removed.product.options, [{ ...original, position: 1 }]);
  });

  test("concurrent requests to add the same option on distinct keys commit once", async () => {
    const id = await product("concurrent-add", [size("S"), size("L")]);
    const args = { id, options: [color] };
    const replies = await Promise.all([run(create, args), run(create, args)]);
    const accepted = replies.filter(reply => reply.userErrors.length === 0);
    assert.equal(accepted.length, 1, JSON.stringify(replies));
    const current = await run(read, { id });
    assert.deepEqual(current.options, accepted[0].product.options);
    assert.deepEqual(current.variants, accepted[0].product.variants);
    assert.deepEqual(current.options.map((o: Json) => o.name), ["Color", "Size"]);
  });

  test("shop credentials, app grants, and stale approval after a variant write", async () => {
    const id = await product("option-access", [size("S"), size("L")]);
    const { orgId } = w.shop;
    const initial = await run(read, { id });
    const [option] = initial.options;
    const [first, last] = initial.variants.nodes;
    const other = await seedShop(w.t.db);
    const outsider = await createKey(w.t.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other" });
    const owner = await createKey(w.t.db, { orgId, kind: "person", role: "owner", display: "Installer" });
    const grant = (scope: string) => withTx(w.t.db, async tx => {
      const app = await createApp(tx, orgId, { title: scope, kind: "custom", scopes: [scope] }, "test");
      return (await installApp(tx, orgId, app.id, [scope], { display: "Installer", keyId: owner.id }, { merge: false })).token!.token;
    });
    const reader = await grant("read_products");
    const rename = { id, option: { id: option.id, name: "Fit" } };
    for (const [query, args] of [
      [create, { id, options: [color] }], [update, rename], [remove, { id, options: [option.id] }], [reorder, { id, options: [{ id: option.id }] }],
    ] as const) {
      assert.equal((await post(query, args, undefined, reader)).errors[0].extensions.code, "ACCESS_DENIED");
      assert.equal((await run(query, args, undefined, outsider.key)).userErrors[0].code, "PRODUCT_DOES_NOT_EXIST");
    }

    const writer = await grant("write_products");
    const key = randomUUID();
    const changed = await run(update, rename, key, writer);
    assert.deepEqual(changed.userErrors, []);
    assert.equal(changed.product.options[0].name, "Fit");
    assert.ok((await run(update, { id, option: { id: option.id, name: "Different" } }, key, writer)).userErrors.length);

    await w.t.db.insert(govPolicy).values({ orgId, rules: { "cm.product_options.set": { level: 1, twoPeople: true } } });
    const pending = await run(create, { id, options: [color] });
    assert.equal(pending.userErrors[0].code, "PENDING_APPROVAL");
    const move = await run(`mutation($id:ID!,$variant:ID!){
      result:productVariantsBulkReorder(productId:$id, positions:[{id:$variant, position:1}]){userErrors{message}}
    }`, { id, variant: last.id });
    assert.deepEqual(move.userErrors, []);
    const approver = await createKey(w.t.db, { orgId, kind: "person", role: "staff", display: "Reviewer" });
    const approval = await w.admin(`/approvals/${pending.request}/approve`, {}, "POST", approver.key);
    assert.equal(approval.status, 200);
    const [request] = await w.t.db.select().from(govRequests).where(eq(govRequests.id, pending.request));
    assert.equal(request.status, "failed");
    assert.match(JSON.stringify(request.outcome), /refused_409/);
    const current = await run(read, { id });
    assert.deepEqual(current.options, changed.product.options);
    assert.deepEqual(current.variants.nodes.map((v: Json) => v.id), [last.id, first.id]);
  });
});
