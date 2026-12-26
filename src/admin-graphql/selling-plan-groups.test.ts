// SUB-APP-OWNERSHIP2: selling plan groups through the Admin GraphQL API, over the real route, the real checkout, Stripe events (FakeStripe) and
// standalone governance:
//   - App A (write_purchase_options) makes a group with sellingPlanGroupCreate; a checkout of its plan makes a contract App A owns, which App A changes at once;
//   - App A updates, adds and removes products and variants of, and deletes its own group; App B (also write_purchase_options) is refused App A's group and
//     the shop's, with no governance request;
//   - scopes: no write_purchase_options is ACCESS_DENIED on every mutation, no read_products or read_purchase_options on both queries;
//   - an id is read as gid://shopify/... or gid://archway/..., and always answered as gid://shopify/...;
//   - GATE-SUB-APP-OWNERSHIP1 L6: staff or an agent key naming a group's app on the REST routes is refused 403 owner_only, with no pending request;
//   - GATE-SUB-APP-OWNERSHIP1 L1: a draft or contract id that names no row is not the app's (ownsSubscriptionTarget fails closed), with no request;
//   - GATE-SUB-APP-OWNERSHIP2 M1/M2: an input the action would refuse, a merchantCode or a plan position is refused at once, with no request;
//   - GATE-SUB-APP-OWNERSHIP2 L4: an app's request approved after its group became the shop's is refused by the action under the group's lock.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, count, eq } from "drizzle-orm";
import { createApp as createShopApp, installApp } from "../apps/store.ts";
import { withTx } from "../db/client.ts";
import { govPolicy, govRequests, outbox, products, sellingPlanGroupProducts, sellingPlanGroups, subscriptionContracts } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { updateGroup } from "../subscriptions/plans.ts";
import { setLogSink } from "../ops/log.ts";
import { ownsSellingPlanGroup, ownsSubscriptionTarget } from "../subscriptions/ownership.ts";
import { ADMIN_TOKEN, GROUP_BODY, IDS, deliver, planCart, startCheckout, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

const NOT_GROUP_OWNER = "The app does not own this selling plan group";
const NOT_CONTRACT_OWNER = "The app does not own this subscription contract";

describe("selling plan groups in the Admin GraphQL API (SUB-APP-OWNERSHIP2)", () => {
  let w: World;
  let restoreLog: () => void;
  type App = { id: string; token: string };
  let appA: App;
  let appB: App;
  let productsOnly: App;
  let reader: App;
  let noRead: App;
  let readOnly: App;
  let staffKey: string;
  let agentKey: string;
  let shopGroup: { id: string; gid: string };
  let productGid: string;

  const ERRORS = "userErrors { field message code }";
  const GROUP_FIELDS = `id appId name summary merchantCode options createdAt productsCount { count } productVariantsCount { count }
    products(first: 5) { nodes { id } } productVariants(first: 5) { nodes { id } }
    sellingPlans(first: 5) { nodes { id name description options position category
      billingPolicy { ... on SellingPlanRecurringBillingPolicy { interval intervalCount } }
      deliveryPolicy { ... on SellingPlanRecurringDeliveryPolicy { interval intervalCount } }
      pricingPolicies { ... on SellingPlanRecurringPricingPolicy { afterCycle } ... on SellingPlanPricingPolicyBase { adjustmentType adjustmentValue {
        ... on SellingPlanPricingPolicyPercentageValue { percentage } ... on MoneyV2 { amount currencyCode } } } } } }`;
  const CREATE = `mutation($input: SellingPlanGroupInput!, $resources: SellingPlanGroupResourceInput) {
    sellingPlanGroupCreate(input: $input, resources: $resources) { sellingPlanGroup { ${GROUP_FIELDS} } ${ERRORS} } }`;
  const UPDATE = `mutation($id: ID!, $input: SellingPlanGroupInput!) { sellingPlanGroupUpdate(id: $id, input: $input) {
    sellingPlanGroup { ${GROUP_FIELDS} } deletedSellingPlanIds ${ERRORS} } }`;
  const DELETE = `mutation($id: ID!) { sellingPlanGroupDelete(id: $id) { deletedSellingPlanGroupId ${ERRORS} } }`;
  const ADD = `mutation($id: ID!, $ids: [ID!]!) { sellingPlanGroupAddProducts(id: $id, productIds: $ids) { sellingPlanGroup { id productsCount { count } } ${ERRORS} } }`;
  const REMOVE = `mutation($id: ID!, $ids: [ID!]!) { sellingPlanGroupRemoveProducts(id: $id, productIds: $ids) { removedProductIds ${ERRORS} } }`;
  const ADD_VARIANTS = `mutation($id: ID!, $ids: [ID!]!) { sellingPlanGroupAddProductVariants(id: $id, productVariantIds: $ids) {
    sellingPlanGroup { id productVariants(first: 10) { nodes { id } } } ${ERRORS} } }`;
  const REMOVE_VARIANTS = `mutation($id: ID!, $ids: [ID!]!) { sellingPlanGroupRemoveProductVariants(id: $id, productVariantIds: $ids) { removedProductVariantIds ${ERRORS} } }`;
  const ONE = `query($id: ID!) { sellingPlanGroup(id: $id) { id appId name } }`;
  const LIST = `query($q: String) { sellingPlanGroups(first: 10, query: $q, sortKey: NAME) { nodes { id name } } }`;
  const CONTRACT_UPDATE = `mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } ${ERRORS} } }`;
  const DRAFT_UPDATE = `mutation($d: ID!) { subscriptionDraftUpdate(draftId: $d, input: { note: "x" }) { draft { id } ${ERRORS} } }`;

  const post = (document: string, variables: Json, token: string, key?: string) => w.app.request("/admin/api/2026-10/graphql.json", {
    method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, ...(key ? { "idempotency-key": key } : {}) }, body: JSON.stringify({ query: document, variables }),
  });
  const gql = async (document: string, variables: Json, token = ADMIN_TOKEN, key?: string) => {
    const res = await post(document, variables, token, key);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data?: any; errors?: unknown[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const govCount = async () => (await w.t.db.select({ n: count() }).from(govRequests).where(eq(govRequests.orgId, w.shop.orgId)))[0].n;
  const groupRow = async (gid: string) => (await w.t.db.select().from(sellingPlanGroups)
    .where(and(eq(sellingPlanGroups.orgId, w.shop.orgId), eq(sellingPlanGroups.legacyId, BigInt(gid.split("/").pop()!)))))[0];
  const toArchway = (gid: string) => gid.replace("gid://shopify/", "gid://archway/");

  const plan = (name: string, over: Json = {}) => ({
    name, options: ["1 week"],
    billingPolicy: { recurring: { interval: "WEEK", intervalCount: 1 } }, deliveryPolicy: { recurring: { interval: "WEEK", intervalCount: 1 } },
    pricingPolicies: [{ fixed: { adjustmentType: "PERCENTAGE", adjustmentValue: { percentage: 10 } } }], ...over,
  });
  const create = (token: string, name: string, resources: Json = { productIds: [productGid] }) =>
    gql(CREATE, { input: { name, appId: "my-sub-app", options: ["Delivery every"], sellingPlansToCreate: [plan(`${name} weekly`)] }, resources }, token);

  const install = async (title: string, scopes: string[], ownerKeyId: string): Promise<App> => withTx(w.t.db, async (tx) => {
    const made = await createShopApp(tx, w.shop.orgId, { title, kind: "custom", scopes }, "test");
    const { token } = await installApp(tx, w.shop.orgId, made.id, scopes, { display: "Owner two", keyId: ownerKeyId }, { merge: false });
    return { id: made.id, token: token!.token };
  });

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("spgql", { flatShippingMinor: 0n });
    const ownerKeyId = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Owner two" })).id;
    staffKey = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sam Staff" })).key;
    agentKey = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "Ops agent", onBehalfOf: ownerKeyId })).key;
    const subscriptions = ["read_products", "write_purchase_options", "read_purchase_options", "read_own_subscription_contracts", "write_own_subscription_contracts"];
    appA = await install("Subscriptions A", [...subscriptions, "write_products"], ownerKeyId);
    productsOnly = await install("Products only", ["write_products"], ownerKeyId);
    appB = await install("Subscriptions B", subscriptions, ownerKeyId);
    reader = await install("Purchase options reader", ["read_purchase_options"], ownerKeyId);
    noRead = await install("Orders only", ["read_orders"], ownerKeyId);
    readOnly = await install("Reads products", ["read_products"], ownerKeyId);
    const made = await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id));
    assert.equal(made.status, 201);
    const shop = (await made.json()) as { id: string; gid: string };
    shopGroup = { id: shop.id, gid: shop.gid };
    productGid = `gid://shopify/Product/${w.product.legacyId}`;
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });

  test("App A's group: made with sellingPlanGroupCreate it is App A's, a checkout of its plan makes a contract App A owns, and App A changes it at once", async () => {
    // The default policy holds a selling plan group write at level 1: the app's request waits for a person, and the group it makes is still the app's.
    const asked = (await create(appA.token, "A box")).sellingPlanGroupCreate;
    assert.deepEqual([asked.sellingPlanGroup, asked.userErrors.map((e: Json) => e.code)], [null, ["PENDING_APPROVAL"]]);
    const requestId = /requestId: ([0-9a-f-]{36})/.exec(asked.userErrors[0].message)![1];
    const approved = await w.admin(`/approvals/${requestId}/approve`, { note: "ok" }, "POST");
    assert.equal(approved.status, 200, await approved.clone().text());
    const [made] = (await gql(LIST, { q: "name:'A box'" }, appA.token)).sellingPlanGroups.nodes;
    const g = (await gql(`query($id: ID!) { sellingPlanGroup(id: $id) { ${GROUP_FIELDS} } }`, { id: made.id }, appA.token)).sellingPlanGroup;
    // The shop lets its apps' selling plan group writes run without a person (level 2) from here on.
    const level2 = { level: 2 };
    await w.t.db.insert(govPolicy).values({ orgId: w.shop.orgId, rules: { "cm.selling_plan_group.create": level2, "cm.selling_plan_group.update": level2, "cm.selling_plan_group.delete": level2 } });
    assert.match(g.id, /^gid:\/\/shopify\/SellingPlanGroup\/\d+$/);
    assert.deepEqual([g.appId, g.name, g.merchantCode, g.options, g.productsCount.count, g.products.nodes.map((n: Json) => n.id)],
      ["my-sub-app", "A box", "A box", ["Delivery every"], 1, [productGid]]);
    const [p] = g.sellingPlans.nodes;
    assert.equal(g.summary, p.name);
    assert.match(p.id, /^gid:\/\/shopify\/SellingPlan\/\d+$/);
    assert.deepEqual([p.name, p.options, p.category, p.billingPolicy, p.deliveryPolicy, p.pricingPolicies],
      ["A box weekly", ["1 week"], "SUBSCRIPTION", { interval: "WEEK", intervalCount: 1 }, { interval: "WEEK", intervalCount: 1 },
        [{ adjustmentType: "PERCENTAGE", adjustmentValue: { percentage: 10 } }]]);
    // Ownership is the requester's, never an input: the label is the app's own `appId`.
    const row = await groupRow(g.id);
    assert.deepEqual([row.appId, row.appName], [appA.id, "my-sub-app"]);

    // A shopper checks out on App A's plan; Stripe completes it: the contract is App A's.
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: p.id }], "ada@example.com"));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "ada@example.com", subscription: IDS.subscription, invoice: IDS.firstInvoice }))).status, 200);
    const [contract] = await w.t.db.select().from(subscriptionContracts)
      .where(and(eq(subscriptionContracts.orgId, w.shop.orgId), eq(subscriptionContracts.stripeSubscriptionId, IDS.subscription)));
    assert.equal(contract.appId, appA.id);
    const contractGid = `gid://shopify/SubscriptionContract/${contract.legacyId}`;
    const opened = (await gql(CONTRACT_UPDATE, { id: contractGid }, appA.token)).subscriptionContractUpdate;
    assert.deepEqual(opened.userErrors, []);
    assert.match(opened.draft.id, /^gid:\/\/shopify\/SubscriptionDraft\//);
    // App B may not.
    assert.deepEqual((await gql(CONTRACT_UPDATE, { id: contractGid }, appB.token)).subscriptionContractUpdate.userErrors.map((e: Json) => e.message), [NOT_CONTRACT_OWNER]);
  });

  test("App A updates, adds and removes products and variants of, and deletes its own group; plans are created, updated and deleted by id", async () => {
    const g = (await create(appA.token, "A second")).sellingPlanGroupCreate.sellingPlanGroup;
    const planGid = g.sellingPlans.nodes[0].id;
    const upd = (await gql(UPDATE, { id: g.id, input: {
      name: "A renamed",
      sellingPlansToUpdate: [{ id: planGid, pricingPolicies: [{ fixed: { adjustmentType: "FIXED_AMOUNT", adjustmentValue: { fixedValue: "1.50" } } }] }],
      sellingPlansToCreate: [plan("A monthly", { options: ["1 month"], billingPolicy: { recurring: { interval: "MONTH", intervalCount: 1 } },
        deliveryPolicy: { recurring: { interval: "MONTH", intervalCount: 1 } }, pricingPolicies: [] })],
    } }, appA.token)).sellingPlanGroupUpdate;
    assert.deepEqual(upd.userErrors, []);
    assert.equal(upd.sellingPlanGroup.name, "A renamed");
    const plans = upd.sellingPlanGroup.sellingPlans.nodes;
    assert.deepEqual(plans.map((p: Json) => [p.name, p.pricingPolicies]), [
      ["A second weekly", [{ adjustmentType: "FIXED_AMOUNT", adjustmentValue: { amount: "1.5", currencyCode: plans[0].pricingPolicies[0].adjustmentValue.currencyCode } }]],
      ["A monthly", []],
    ]);
    assert.equal(plans[0].id, planGid, "an updated plan keeps its id");
    // Delete the first plan by its archway gid; the answer names it as Shopify does.
    const dropped = (await gql(UPDATE, { id: g.id, input: { sellingPlansToDelete: [toArchway(planGid)] } }, appA.token)).sellingPlanGroupUpdate;
    assert.deepEqual([dropped.userErrors, dropped.deletedSellingPlanIds, dropped.sellingPlanGroup.sellingPlans.nodes.map((p: Json) => p.name)], [[], [planGid], ["A monthly"]]);

    // Products: remove, add back (by archway gid); variants: add one, remove it.
    const removed = (await gql(REMOVE, { id: g.id, ids: [productGid] }, appA.token)).sellingPlanGroupRemoveProducts;
    assert.deepEqual([removed.userErrors, removed.removedProductIds], [[], [productGid]]);
    const added = (await gql(ADD, { id: toArchway(g.id), ids: [toArchway(productGid)] }, appA.token)).sellingPlanGroupAddProducts;
    assert.deepEqual([added.userErrors, added.sellingPlanGroup.id, added.sellingPlanGroup.productsCount.count], [[], g.id, 1]);
    const missing = (await gql(ADD, { id: g.id, ids: ["gid://shopify/Product/999999999"] }, appA.token)).sellingPlanGroupAddProducts;
    assert.deepEqual(missing.userErrors.map((e: Json) => e.code), ["PRODUCT_DOES_NOT_EXIST"]);
    await gql(REMOVE, { id: g.id, ids: [productGid] }, appA.token);
    const withVariant = (await gql(ADD_VARIANTS, { id: g.id, ids: [w.shop.B.gid] }, appA.token)).sellingPlanGroupAddProductVariants;
    assert.deepEqual([withVariant.userErrors, withVariant.sellingPlanGroup.productVariants.nodes.map((n: Json) => n.id)], [[], [w.shop.B.gid]]);
    const noVariant = (await gql(REMOVE_VARIANTS, { id: g.id, ids: [w.shop.B.gid] }, appA.token)).sellingPlanGroupRemoveProductVariants;
    assert.deepEqual([noVariant.userErrors, noVariant.removedProductVariantIds], [[], [w.shop.B.gid]]);

    // What Archway cannot store is refused, not dropped.
    const unsupported = (await gql(UPDATE, { id: g.id, input: { description: "Nice", sellingPlansToCreate: [plan("Anchored", {
      options: ["2 weeks"], billingPolicy: { recurring: { interval: "WEEK", intervalCount: 2, anchors: [{ type: "WEEKDAY", day: 1 }] } },
      deliveryPolicy: { recurring: { interval: "WEEK", intervalCount: 2 } } })] } }, appA.token)).sellingPlanGroupUpdate;
    assert.deepEqual(unsupported.userErrors.map((e: Json) => e.code).sort(), ["INVALID", "SELLING_PLAN_ANCHORS_NOT_ALLOWED"]);

    const deleted = (await gql(DELETE, { id: toArchway(g.id) }, appA.token)).sellingPlanGroupDelete;
    assert.deepEqual([deleted.userErrors, deleted.deletedSellingPlanGroupId], [[], g.id]);
    assert.equal(await groupRow(g.id), undefined);
    assert.deepEqual((await gql(DELETE, { id: g.id }, appA.token)).sellingPlanGroupDelete.userErrors.map((e: Json) => e.code), ["GROUP_DOES_NOT_EXIST"]);
  });

  test("App B is refused App A's group and the shop's group, before governance stores anything; the actions refuse it too", async () => {
    const a = (await create(appA.token, "A third")).sellingPlanGroupCreate.sellingPlanGroup;
    const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
    const held = { gov: await govCount(), a: json(await groupRow(a.id)), shop: json(await groupRow(shopGroup.gid)) };
    for (const target of [a.id, shopGroup.gid, toArchway(a.id)]) {
      const refusedB = [
        (await gql(UPDATE, { id: target, input: { name: "B's now" } }, appB.token)).sellingPlanGroupUpdate,
        (await gql(DELETE, { id: target }, appB.token)).sellingPlanGroupDelete,
        (await gql(ADD, { id: target, ids: [productGid] }, appB.token)).sellingPlanGroupAddProducts,
        (await gql(REMOVE, { id: target, ids: [productGid] }, appB.token)).sellingPlanGroupRemoveProducts,
        (await gql(ADD_VARIANTS, { id: target, ids: [w.shop.A.gid] }, appB.token)).sellingPlanGroupAddProductVariants,
      ];
      for (const out of refusedB) assert.deepEqual(out.userErrors.map((e: Json) => [e.code, e.message]), [["INVALID", NOT_GROUP_OWNER]], target);
    }
    // App A may not change the shop's group either.
    assert.deepEqual((await gql(UPDATE, { id: shopGroup.gid, input: { name: "A's now" } }, appA.token)).sellingPlanGroupUpdate.userErrors.map((e: Json) => e.message), [NOT_GROUP_OWNER]);
    assert.deepEqual({ gov: await govCount(), a: json(await groupRow(a.id)), shop: json(await groupRow(shopGroup.gid)) }, held);
    // The pre-check is the same table the action enforces under its lock (plans.ts requireGroupWriter).
    assert.equal(await ownsSellingPlanGroup(w.t.db, w.shop.orgId, appB.id, { id: shopGroup.id }), false);
    assert.equal(await ownsSellingPlanGroup(w.t.db, w.shop.orgId, appB.id, { id: randomUUID() }), false, "a group that is not there is not the app's");
    assert.equal(await ownsSellingPlanGroup(w.t.db, w.shop.orgId, appB.id, { body: { appId: appA.id } }), false, "a new group naming another owner");
    assert.equal(await ownsSellingPlanGroup(w.t.db, w.shop.orgId, appB.id, { body: {} }), true);
    // An owner's token still changes the shop's group (a person is not an app).
    assert.deepEqual((await gql(UPDATE, { id: shopGroup.gid, input: { name: "Subscribe and save" } })).sellingPlanGroupUpdate.userErrors, []);
  });

  test("scopes: no write_purchase_options is ACCESS_DENIED on every mutation; no read_products or read_purchase_options is refused both queries", async () => {
    const gov = await govCount();
    for (const [doc, vars] of [
      [CREATE, { input: { name: "x", sellingPlansToCreate: [plan("x")] } }], [UPDATE, { id: shopGroup.gid, input: { name: "x" } }], [DELETE, { id: shopGroup.gid }],
      [ADD, { id: shopGroup.gid, ids: [productGid] }], [REMOVE, { id: shopGroup.gid, ids: [productGid] }],
      [ADD_VARIANTS, { id: shopGroup.gid, ids: [w.shop.A.gid] }], [REMOVE_VARIANTS, { id: shopGroup.gid, ids: [w.shop.A.gid] }],
    ] as const) {
      for (const token of [readOnly.token, reader.token]) {
        const body = (await (await post(doc, vars, token)).json()) as { errors?: { extensions?: { code?: string } }[] };
        assert.deepEqual(body.errors?.map((e) => e.extensions?.code), ["ACCESS_DENIED"], doc.slice(0, 40));
      }
    }
    assert.equal(await govCount(), gov);
    for (const [doc, vars] of [[ONE, { id: shopGroup.gid }], [LIST, {}]] as const) {
      const body = (await (await post(doc, vars, noRead.token)).json()) as { errors?: { extensions?: { code?: string } }[] };
      assert.deepEqual(body.errors?.map((e) => e.extensions?.code), ["ACCESS_DENIED"]);
    }
    // read_purchase_options alone reads groups, and read_products alone does too (Shopify's alternatives).
    for (const token of [reader.token, readOnly.token]) assert.equal((await gql(ONE, { id: shopGroup.gid }, token)).sellingPlanGroup?.id, shopGroup.gid, token === reader.token ? "reader" : "readOnly");
    // A group's products are read with read_products: an app with read_purchase_options alone is refused that field (non-null, so its group is null).
    const body = (await (await post(`query($id: ID!) { sellingPlanGroup(id: $id) { id products(first: 1) { nodes { id } } } }`, { id: shopGroup.gid }, reader.token)).json()) as Json;
    assert.deepEqual(body.errors.map((e: Json) => [e.extensions.code, e.path.join(".")]), [["ACCESS_DENIED", "sellingPlanGroup.products"]]);
  });

  test("ids: gid://archway/SellingPlanGroup/... is read like gid://shopify/...; answers are always gid://shopify/...; search and sort", async () => {
    const legacy = shopGroup.gid.split("/").pop();
    for (const id of [shopGroup.gid, `gid://archway/SellingPlanGroup/${legacy}`, `gid://shopify/SellingPlanGroup/${shopGroup.id}`]) {
      assert.equal((await gql(ONE, { id }, appB.token)).sellingPlanGroup.id, shopGroup.gid, id);
    }
    assert.equal((await gql(ONE, { id: "gid://archway/SellingPlanGroup/999999999" }, appB.token)).sellingPlanGroup, null);
    assert.equal((await gql(ONE, { id: "gid://evil/SellingPlanGroup/1" }, appB.token)).sellingPlanGroup, null);
    const all = (await gql(LIST, {}, appB.token)).sellingPlanGroups.nodes as { id: string; name: string }[];
    assert.ok(all.every((g) => g.id.startsWith("gid://shopify/SellingPlanGroup/")));
    assert.deepEqual(all.map((g) => g.name), [...all.map((g) => g.name)].sort((a, b) => a.localeCompare(b)));
    assert.deepEqual((await gql(LIST, { q: "name:Subscribe" }, appB.token)).sellingPlanGroups.nodes.map((g: Json) => g.id), [shopGroup.gid]);
  });

  test("L6: staff or an agent key naming a group's app on the REST routes is refused 403 owner_only at once, with no pending request", async () => {
    const body = { ...GROUP_BODY(w.product.id), name: "Staff's", appId: appA.id };
    for (const token of [staffKey, agentKey]) {
      const gov = await govCount();
      const made = await w.admin("/selling-plan-groups", body, "POST", token);
      assert.equal(made.status, 403, await made.clone().text());
      const patched = await w.admin(`/selling-plan-groups/${shopGroup.id}`, { appId: appA.id, expectedVersion: 1 }, "PATCH", token);
      assert.equal(patched.status, 403, await patched.clone().text());
      assert.equal(await govCount(), gov, "no 202 pending request");
    }
    // Staff naming no app, or the owner the group already has (none), is not a choice: it goes on to governance as before.
    const plain = await w.admin("/selling-plan-groups", { ...GROUP_BODY(w.product.id), name: "Staff plain" }, "POST", staffKey);
    assert.ok([201, 202].includes(plain.status), `${plain.status}`);
    const same = await w.admin("/selling-plan-groups", { ...GROUP_BODY(w.product.id), name: "Staff null", appId: null }, "POST", staffKey);
    assert.ok([201, 202].includes(same.status), `${same.status}`);
    // The owner still names an app.
    assert.equal((await w.admin("/selling-plan-groups", { ...body, name: "Owner's" })).status, 201);
  });

  test("L1: a draft or contract id that names no row is not the app's (fail closed), and nothing is submitted", async () => {
    for (const params of [{ contractId: randomUUID() }, { draftId: randomUUID() }, { draftId: "not-a-uuid" }, { contractId: 12 }]) {
      assert.equal(await ownsSubscriptionTarget(w.t.db, w.shop.orgId, appA.id, params), false, JSON.stringify(params));
    }
    const gov = await govCount();
    const contract = (await gql(CONTRACT_UPDATE, { id: "gid://shopify/SubscriptionContract/999999999" }, appA.token)).subscriptionContractUpdate;
    assert.deepEqual(contract.userErrors.map((e: Json) => e.code), ["INVALID"]);
    const draft = (await gql(DRAFT_UPDATE, { d: `gid://shopify/SubscriptionDraft/${randomUUID()}` }, appA.token)).subscriptionDraftUpdate;
    assert.deepEqual(draft.userErrors.map((e: Json) => e.code), ["INVALID"]);
    assert.equal(await govCount(), gov);
  });

  test("M1: an input the action would refuse is refused with its userErrors before governance stores a request", async () => {
    const own = (await create(appA.token, "A checked")).sellingPlanGroupCreate.sellingPlanGroup;
    const long = "x".repeat(256);
    const errorsOf = (out: Json) => out.userErrors.map((e: Json) => [e.code, e.field.join(".")]);
    const gov = await govCount();
    const refusals: [string, Json, Json[]][] = [
      ["too-long group name", { name: long, options: ["Every"], sellingPlansToCreate: [plan("p")] }, [["TOO_LONG", "input.name"]]],
      ["too-long plan name", { name: "g", options: ["Every"], sellingPlansToCreate: [plan(long)] }, [["TOO_LONG", "input.sellingPlansToCreate.0.name"]]],
      ["too-long label", { name: "g", appId: long, options: ["Every"], sellingPlansToCreate: [plan("p")] }, [["TOO_LONG", "input.appId"]]],
      ["duplicate plan name", { name: "g", options: ["Every"], sellingPlansToCreate: [plan("Same"), plan("Same", { options: ["2 weeks"] })] },
        [["SELLING_PLAN_DUPLICATE_NAME", "input.sellingPlansToCreate.1.name"]]],
      ["duplicate options", { name: "g", options: ["Every"], sellingPlansToCreate: [plan("One"), plan("Two")] }, [["SELLING_PLAN_DUPLICATE_OPTIONS", "input.sellingPlansToCreate.1.options"]]],
      ["plan options without the group's", { name: "g", sellingPlansToCreate: [plan("p")] }, [["INVALID", "input.options"]]],
      ["mismatched options", { name: "g", options: ["Every", "Size"], sellingPlansToCreate: [plan("One")] }, [["INVALID", "input.sellingPlansToCreate.0.options"]]],
      ["four options", { name: "g", options: ["a", "b", "c", "d"], sellingPlansToCreate: [plan("One", { options: ["1", "2", "3", "4"] })] }, [["INVALID", "input.options"]]],
      ["32 plans", { name: "g", options: ["Every"], sellingPlansToCreate: Array.from({ length: 32 }, (_x, i) => plan(`P${i}`, { options: [`${i}`] })) },
        [["SELLING_PLAN_COUNT_UPPER_BOUND", "input.sellingPlansToCreate"]]],
      ["interval count over 365", { name: "g", options: ["Every"], sellingPlansToCreate: [plan("p", { billingPolicy: { recurring: { interval: "DAY", intervalCount: 366 } },
        deliveryPolicy: { recurring: { interval: "DAY", intervalCount: 366 } } })] }, [["INVALID", "input.sellingPlansToCreate.0.billingPolicy.recurring.intervalCount"]]],
      ["negative percentage", { name: "g", options: ["Every"], sellingPlansToCreate: [plan("p", { pricingPolicies: [{ fixed: { adjustmentType: "PERCENTAGE", adjustmentValue: { percentage: -5 } } }] })] },
        [["PRICING_POLICY_ADJUSTMENT_VALUE_AND_TYPE_MUST_MATCH", "input.sellingPlansToCreate.0.pricingPolicies.0.fixed.adjustmentValue"]]],
    ];
    for (const [label, input, expected] of refusals) {
      const out = (await gql(CREATE, { input }, appA.token)).sellingPlanGroupCreate;
      assert.deepEqual([out.sellingPlanGroup, errorsOf(out)], [null, expected], label);
    }
    // The same checks on an update, against the plans the group keeps.
    const kept = own.sellingPlans.nodes[0];
    const updates: [string, Json, Json[]][] = [
      ["too-long name", { name: long }, [["TOO_LONG", "input.name"]]],
      ["a new plan named like a kept one", { sellingPlansToCreate: [plan(kept.name, { options: ["2 weeks"] })] }, [["SELLING_PLAN_DUPLICATE_NAME", "input.sellingPlansToCreate.0.name"]]],
      ["a new plan with the kept plan's options", { sellingPlansToCreate: [plan("Other")] }, [["SELLING_PLAN_DUPLICATE_OPTIONS", "input.sellingPlansToCreate.0.options"]]],
      ["a too-long plan name", { sellingPlansToUpdate: [{ id: kept.id, name: long }] }, [["TOO_LONG", "input.sellingPlansToUpdate.0.name"]]],
    ];
    for (const [label, input, expected] of updates) {
      const out = (await gql(UPDATE, { id: own.id, input }, appA.token)).sellingPlanGroupUpdate;
      assert.deepEqual([out.sellingPlanGroup, errorsOf(out)], [null, expected], label);
    }
    assert.equal(await govCount(), gov, "no governance request for an input the action would refuse");
  });

  test("M2: merchantCode and a plan's position are refused with INVALID naming the field, not dropped, with no governance request", async () => {
    const own = (await create(appA.token, "A positioned")).sellingPlanGroupCreate.sellingPlanGroup;
    const gov = await govCount();
    const made = (await gql(CREATE, { input: { name: "Coded", merchantCode: "CODE", options: ["Every"], sellingPlansToCreate: [plan("p", { position: 1 })] } }, appA.token)).sellingPlanGroupCreate;
    assert.deepEqual([made.sellingPlanGroup, made.userErrors.map((e: Json) => [e.code, e.field.join(".")]).sort()],
      [null, [["INVALID", "input.merchantCode"], ["INVALID", "input.sellingPlansToCreate.0.position"]]]);
    const upd = (await gql(UPDATE, { id: own.id, input: { merchantCode: "CODE", sellingPlansToUpdate: [{ id: own.sellingPlans.nodes[0].id, position: 2 }],
      sellingPlansToCreate: [plan("Later", { options: ["2 weeks"], position: 3 })] } }, appA.token)).sellingPlanGroupUpdate;
    assert.deepEqual(upd.userErrors.map((e: Json) => [e.code, e.field.join(".")]).sort(), [
      ["INVALID", "input.merchantCode"], ["INVALID", "input.sellingPlansToCreate.0.position"], ["INVALID", "input.sellingPlansToUpdate.0.position"]]);
    assert.equal(await govCount(), gov);
    // A null merchantCode or position says nothing and is accepted.
    const plain = (await gql(UPDATE, { id: own.id, input: { name: "A positioned too", merchantCode: null, sellingPlansToUpdate: [{ id: own.sellingPlans.nodes[0].id, position: null }] } }, appA.token)).sellingPlanGroupUpdate;
    assert.deepEqual([plain.userErrors, plain.sellingPlanGroup.merchantCode], [[], "A positioned too"]);
  });

  test("product and variant membership validates all groups, preserves versions on replay and checks both scopes", async () => {
    const make = async (name: string) => (await create(appA.token, name, {})).sellingPlanGroupCreate.sellingPlanGroup.id;
    const ids = [await make("Bundle one"), await make("Bundle two")];
    const mutation = (name: string, key: string) => `mutation($id: ID!, $ids: [ID!]!) {
      edit: ${name}(id:$id, sellingPlanGroupIds:$ids) { ${key} { id sellingPlanGroups(first: 50) { nodes { id } } } ${ERRORS} }
    }`;
    const join = mutation("productJoinSellingPlanGroups", "product");
    const product = { id: productGid, ids };
    const before = await govCount();
    for (const token of [appB.token, productsOnly.token]) {
      const denied = await (await post(join, product, token)).json() as Json;
      assert.equal(denied.errors[0].extensions.code, "ACCESS_DENIED");
    }
    const denied = (await gql(join, { ...product, ids: [ids[0], shopGroup.gid] }, appA.token)).edit;
    assert.equal(denied.userErrors[0].message, NOT_GROUP_OWNER);
    const missing = (await gql(join, { ...product, ids: [ids[0], "gid://shopify/SellingPlanGroup/99999999"] })).edit;
    assert.equal(missing.userErrors[0].code, "GROUP_DOES_NOT_EXIST");
    assert.equal(await govCount(), before);
    const events = async () => (await w.t.db.select({ n: count() }).from(outbox)
      .where(and(eq(outbox.orgId, w.shop.orgId), eq(outbox.topic, "selling_plan_groups/update"))))[0].n;
    const initial = await events();
    const key = randomUUID();
    const joined = (await gql(join, product, ADMIN_TOKEN, key)).edit;
    assert.deepEqual(joined.userErrors, []);
    const selected = (node: Json) => node.sellingPlanGroups.nodes.filter((g: Json) => ids.includes(g.id)).map((g: Json) => g.id);
    assert.deepEqual(selected(joined.product), ids);
    assert.deepEqual((await gql(join, product, ADMIN_TOKEN, key)).edit, joined);
    assert.deepEqual((await gql(join, product)).edit, joined);
    assert.equal(await events(), initial + 2);
    assert.equal((await groupRow(ids[0])).version, 2);
    const left = (await gql(mutation("productLeaveSellingPlanGroups", "product"), product)).edit;
    assert.deepEqual(selected(left.product), []);
    const variant = { id: w.shop.B.gid, ids };
    const add = (await gql(mutation("productVariantJoinSellingPlanGroups", "productVariant"), variant)).edit;
    assert.deepEqual(selected(add.productVariant), ids);
    const remove = (await gql(mutation("productVariantLeaveSellingPlanGroups", "productVariant"), variant)).edit;
    assert.deepEqual(selected(remove.productVariant), []);

    const pending = (await gql(join, product, appA.token)).edit;
    assert.equal(pending.userErrors[0].code, "PENDING_APPROVAL");
    const requestId = /requestId: ([0-9a-f-]{36})/.exec(pending.userErrors[0].message)![1];
    const old = await groupRow(ids[0]);
    await gql(UPDATE, { id: ids[1], input: { name: "Changed since review" } });
    assert.equal((await w.admin(`/approvals/${requestId}/approve`, { note: "ok" }, "POST")).status, 200);
    const [ledger] = await w.t.db.select().from(govRequests).where(eq(govRequests.id, requestId));
    assert.equal(ledger.status, "failed");
    assert.equal((await groupRow(ids[0])).version, old.version);
  });

  test("product joins cannot make a group too large to edit and roll back other groups", async () => {
    const make = async (name: string) => (await create(ADMIN_TOKEN, name, {})).sellingPlanGroupCreate.sellingPlanGroup.id;
    const ids = [await make("Space"), await make("Full")];
    const [empty, full] = await Promise.all(ids.map(groupRow));
    const orgId = w.shop.orgId;
    const fixtures = Array.from({ length: 250 }, (_, i) => ({
      orgId, id: randomUUID(), legacyId: BigInt(90000 + i), handle: `member-${i}`, title: `Member ${i}`,
    }));
    await w.t.db.insert(products).values(fixtures);
    await w.t.db.insert(sellingPlanGroupProducts).values(fixtures.map(p => ({ orgId, groupId: full.id, productId: p.id })));
    const join = `mutation($id: ID!, $ids: [ID!]!) {
      productJoinSellingPlanGroups(id:$id,sellingPlanGroupIds:$ids) { product { id } ${ERRORS} }
    }`;
    const result = (await gql(join, { id: productGid, ids })).productJoinSellingPlanGroups;
    assert.equal(result.product, null);
    assert.match(result.userErrors[0].message, /250/);
    assert.equal(await w.t.db.$count(sellingPlanGroupProducts, eq(sellingPlanGroupProducts.groupId, empty.id)), 0);
    assert.equal(await w.t.db.$count(sellingPlanGroupProducts, eq(sellingPlanGroupProducts.groupId, full.id)), 250);
  });

  test("L4: an app's update approved after its group became the shop's is refused by the action under the group's lock", async () => {
    const own = (await create(appA.token, "A handed over")).sellingPlanGroupCreate.sellingPlanGroup;
    const before = await groupRow(own.id);
    assert.equal(before.appId, appA.id);
    // The owner hands the group to the shop; App A's update, checked and stored before, then reaches the action (an approval or a replay).
    const handed = await w.admin(`/selling-plan-groups/${before.id}`, { appId: null, expectedVersion: before.version }, "PATCH");
    assert.equal(handed.status, 200, await handed.clone().text());
    const now = await groupRow(own.id);
    assert.equal(now.appId, null);
    await assert.rejects(withTx(w.t.db, (tx) => updateGroup(tx, w.shop.orgId, now.id, now.version, { name: "A's again" }, { app: appA.id, owner: false })),
      (e: Error) => e.message === NOT_GROUP_OWNER);
    // A stale version is not what refuses it: the ownership check comes first, under the lock.
    await assert.rejects(withTx(w.t.db, (tx) => updateGroup(tx, w.shop.orgId, now.id, before.version, { name: "A's again" }, { app: appA.id, owner: false })),
      (e: Error) => e.message === NOT_GROUP_OWNER);
    const after = await groupRow(own.id);
    assert.deepEqual([after.name, after.appId, after.version], [now.name, null, now.version]);
    // And through the Admin GraphQL API App A is refused before governance.
    const gov = await govCount();
    assert.deepEqual((await gql(UPDATE, { id: own.id, input: { name: "A's again" } }, appA.token)).sellingPlanGroupUpdate.userErrors.map((e: Json) => e.message), [NOT_GROUP_OWNER]);
    assert.equal(await govCount(), gov);
  });
});
