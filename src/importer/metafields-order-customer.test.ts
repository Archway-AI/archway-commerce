import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "graphql";
import { ADMIN_TOKEN, mockShop } from "../content/test-support.ts";
import { appApi } from "./api.ts";
import { readInputs } from "./files.ts";
import type { MetafieldDraft } from "./model.ts";
import { runImport } from "./run.ts";
import { loadShopifyDrafts } from "./shopify-api.ts";

test("Shopify bulk queries include metafields on customers and orders and parse them into drafts", async () => {
  const bulkQueries: string[] = [];
  const money = (amount: string) => ({ shopMoney: { amount, currencyCode: "USD" } });
  const customerId = "gid://shopify/Customer/501";
  const orderId = "gid://shopify/Order/901";

  const customersBulk = [
    {
      id: customerId,
      firstName: "Maya",
      lastName: "Reader",
      defaultEmailAddress: { emailAddress: "maya@storybook.example", marketingState: "SUBSCRIBED" },
    },
    {
      id: "gid://shopify/Metafield/1",
      __parentId: customerId,
      namespace: "storybook",
      key: "reading_level",
      type: "single_line_text_field",
      value: "early-reader",
    },
  ].map((row) => JSON.stringify(row)).join("\n");

  const ordersBulk = [
    {
      id: orderId,
      name: "#2042",
      number: 2042,
      email: "maya@storybook.example",
      currencyCode: "USD",
      processedAt: "2026-10-01T12:00:00Z",
      displayFinancialStatus: "PAID",
      totalPriceSet: money("39.99"),
    },
    {
      id: "gid://shopify/LineItem/9011",
      __parentId: orderId,
      title: "Custom Storybook",
      quantity: 1,
      originalUnitPriceSet: money("39.99"),
    },
    {
      id: "gid://shopify/Metafield/2",
      __parentId: orderId,
      namespace: "storybook",
      key: "book_spec",
      type: "json",
      value: JSON.stringify({ childName: "Leo", theme: "space" }),
    },
    {
      id: "gid://shopify/Metafield/3",
      __parentId: orderId,
      namespace: "storybook",
      key: "dedication",
      type: "multi_line_text_field",
      value: "For Leo,\nReach for the stars!",
    },
  ].map((row) => JSON.stringify(row)).join("\n");

  const drafts = await loadShopifyDrafts({
    async bulk(query) {
      parse(query);
      bulkQueries.push(query);
      if (query.startsWith("{ customers ")) return customersBulk;
      if (query.startsWith("{ orders ")) return ordersBulk;
      return "";
    },
    async query<T>(query: string) {
      if (query.includes("ImportShopCurrency")) {
        return { shop: { currencyCode: "USD" }, currentAppInstallation: { accessScopes: [{ handle: "read_all_orders" }] } } as T;
      }
      return {} as T;
    },
  }, "USD");

  assert.deepEqual(drafts.errors, []);
  const customerQuery = bulkQueries.find((q) => q.startsWith("{ customers "));
  const orderQuery = bulkQueries.find((q) => q.startsWith("{ orders "));
  assert.match(customerQuery ?? "", /metafields \{ edges \{ node \{ id namespace key type value \} \} \}/);
  assert.match(orderQuery ?? "", /metafields \{ edges \{ node \{ id namespace key type value \} \} \}/);

  assert.deepEqual(drafts.customers[0].metafields, [
    { namespace: "storybook", key: "reading_level", type: "single_line_text_field", value: "early-reader" },
  ]);
  assert.deepEqual(drafts.orders[0].metafields, [
    { namespace: "storybook", key: "book_spec", type: "json", value: JSON.stringify({ childName: "Leo", theme: "space" }) },
    { namespace: "storybook", key: "dedication", type: "multi_line_text_field", value: "For Leo,\nReach for the stars!" },
  ]);
});

test("runImport persists customer and order metafields without storing raw private values in governance history and is idempotent on rerun", async (t) => {
  const s = await mockShop("imp_order_customer_mf");
  t.after(() => s.dropAll());
  const { currency } = await s.one<{ currency: string }>("select currency from base.cm__shops limit 1");

  const customerId = "gid://shopify/Customer/7001";
  const orderId = "gid://shopify/Order/8001";
  const bookSpec = JSON.stringify({ childName: "CanaryChild7x9", hairColor: "curly-brown" });
  const dedication = "CanaryDedication9z2";
  const customerNote = "CanaryCustomerPref4q1";
  const jsonl = [
    {
      id: customerId,
      firstName: "Maya",
      lastName: "Reader",
      defaultEmailAddress: { emailAddress: "maya@storybook.example", marketingState: "SUBSCRIBED" },
    },
    {
      id: "gid://shopify/Metafield/70011",
      __parentId: customerId,
      namespace: "storybook",
      key: "profile_pref",
      type: "string",
      value: customerNote,
    },
    {
      id: orderId,
      name: "#3001",
      number: 3001,
      email: "maya@storybook.example",
      currencyCode: currency,
      processedAt: "2026-10-01T12:00:00Z",
      displayFinancialStatus: "PAID",
      totalPriceSet: { shopMoney: { amount: "39.99", currencyCode: currency } },
    },
    {
      id: "gid://shopify/LineItem/80011",
      __parentId: orderId,
      title: "Personalized Book",
      quantity: 1,
      originalUnitPriceSet: { shopMoney: { amount: "39.99", currencyCode: currency } },
    },
    {
      id: "gid://shopify/Metafield/80012",
      __parentId: orderId,
      namespace: "storybook",
      key: "book_spec",
      type: "json_string",
      value: bookSpec,
    },
    {
      id: "gid://shopify/Metafield/80013",
      __parentId: orderId,
      namespace: "storybook",
      key: "dedication",
      type: "single_line_text_field",
      value: dedication,
    },
  ].map((row) => JSON.stringify(row)).join("\n");

  const realApi = appApi(s.app, s.orgId, ADMIN_TOKEN);
  let metafieldWrites = 0;
  const importApi: typeof realApi = {
    call(method, path, body) {
      if (method === "PUT" && (path === "/metafields" || path === "/imports/order-metafields")) metafieldWrites++;
      return realApi.call(method, path, body);
    },
  };
  const run = () => runImport(
    readInputs({ bulk: ["storybook.jsonl"] }, currency, () => jsonl).drafts,
    { api: importApi, dryRun: false, by: "test", format: "bulk_jsonl", record: false },
  );

  const first = await run();
  assert.deepEqual(first.errors, [], JSON.stringify(first.errors));
  assert.equal(first.counts.customer?.create, 1);
  assert.equal(first.counts.order?.create, 1);
  assert.equal(metafieldWrites, 2);

  const { customer } = await s.ok("GET", "/customers?email=maya@storybook.example");
  const { order } = await s.ok("GET", "/orders-by-source/8001");
  const custMf = (await s.ok("GET", `/metafields?ownerType=CUSTOMER&ownerId=${customer.id}`)).metafields as MetafieldDraft[];
  const orderMf = (await s.ok("GET", `/metafields?ownerType=ORDER&ownerId=${order.id}`)).metafields as MetafieldDraft[];

  assert.deepEqual(
    custMf.map(({ namespace, key, type, value }) => ({ namespace, key, type, value })),
    [{ namespace: "storybook", key: "profile_pref", type: "single_line_text_field", value: customerNote }],
  );
  assert.deepEqual(
    orderMf.map(({ namespace, key, type, value }) => ({ namespace, key, type, value })).sort((a, b) => a.key.localeCompare(b.key)),
    [
      { namespace: "storybook", key: "book_spec", type: "json", value: bookSpec },
      { namespace: "storybook", key: "dedication", type: "single_line_text_field", value: dedication },
    ],
  );

  // Governance history must never store raw private customer or order metafield values.
  const govText = JSON.stringify(await s.t_pool_rows("select params, execution_result from base.cm__gov_requests where org_id = $1", [s.orgId]));
  for (const canary of [bookSpec, dedication, customerNote]) {
    assert.ok(!govText.includes(canary), `governance history leaked private metafield value ${canary}`);
  }

  // Rerun writes zero metafields.
  metafieldWrites = 0;
  const second = await run();
  assert.deepEqual(second.errors, []);
  assert.equal(second.counts.customer?.unchanged, 1);
  assert.equal(second.counts.order?.unchanged, 1);
  assert.equal(metafieldWrites, 0);
});
