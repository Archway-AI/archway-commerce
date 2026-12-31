// Unimplemented root operations on the Storefront and Customer Account schemas must fail loud
// with UNSUPPORTED_OPERATION instead of silently resolving to null with no errors.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { buildSchema as buildGraphqlSchema, graphql } from "graphql";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import { customerApp, newClient, signIn, SHOP_ID } from "../customer/test-support.ts";
import { shops } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { API_VERSION } from "./api-version.ts";
import { rejectUnsupportedRoots } from "./unsupported-roots.ts";

type GraphqlBody = {
  data?: Record<string, unknown> | null;
  errors?: Array<{ message: string; path?: Array<string | number>; extensions?: { code?: string } }>;
};

const TOKEN = "unsupported-roots-storefront-token";

describe("rejectUnsupportedRoots (unit)", () => {
  test("preserves implemented resolvers, fails unimplemented roots, handles aliases and non-null propagation", async () => {
    const schema = buildGraphqlSchema(`
      schema { query: QueryRoot, mutation: Mutation }
      type QueryRoot {
        ok: String!
        nullableMissing: String
        nonNullMissing: String!
      }
      type Mutation {
        doWork: Boolean
        missingMut: Boolean
      }
    `);
    schema.getQueryType()!.getFields().ok.resolve = () => "yes";
    schema.getMutationType()!.getFields().doWork.resolve = () => true;
    rejectUnsupportedRoots(schema);

    const partial = await graphql({ schema, source: "{ ok aliased: nullableMissing }" });
    assert.deepEqual({ ...partial.data }, { ok: "yes", aliased: null });
    assert.equal(partial.errors?.length, 1);
    assert.equal(partial.errors![0].message, "The QueryRoot.nullableMissing operation is not supported.");
    assert.deepEqual(partial.errors![0].path, ["aliased"]);
    assert.equal(partial.errors![0].extensions?.code, "UNSUPPORTED_OPERATION");

    const propagated = await graphql({ schema, source: "{ ok required: nonNullMissing }" });
    assert.equal(propagated.data, null);
    assert.equal(propagated.errors?.length, 1);
    assert.equal(propagated.errors![0].message, "The QueryRoot.nonNullMissing operation is not supported.");
    assert.deepEqual(propagated.errors![0].path, ["required"]);
    assert.equal(propagated.errors![0].extensions?.code, "UNSUPPORTED_OPERATION");

    const mut = await graphql({ schema, source: "mutation { doWork nope: missingMut }" });
    assert.deepEqual({ ...mut.data }, { doWork: true, nope: null });
    assert.equal(mut.errors?.length, 1);
    assert.equal(mut.errors![0].message, "The Mutation.missingMut operation is not supported.");
    assert.deepEqual(mut.errors![0].path, ["nope"]);
    assert.equal(mut.errors![0].extensions?.code, "UNSUPPORTED_OPERATION");
  });
});

describe("fail-loud unsupported Storefront and Customer Account operations", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let restoreLog: () => void;

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("unsup_roots");
    const shop = await seedShop(t.db);
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(TOKEN).digest("hex") }).where(eq(shops.orgId, shop.orgId));
  });

  after(async () => {
    restoreLog();
    await t.drop();
  });

  test("Storefront API: rejects unimplemented queries and mutations with UNSUPPORTED_OPERATION, preserving partial execution and aliases", async () => {
    const app = await createApp(t.db, fakeDeps(new FakeStripe()));
    const post = async (query: string): Promise<GraphqlBody> => {
      const res = await app.request(`/api/${API_VERSION}/graphql.json`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-shopify-storefront-access-token": TOKEN },
        body: JSON.stringify({ query }),
      });
      assert.equal(res.status, 200);
      return await res.json() as GraphqlBody;
    };

    // Partial execution alongside valid `shop` query + alias
    const partial = await post(`{
      shop { name }
      legacyCustomer: customer(customerAccessToken: "tok") { id }
    }`);
    assert.ok((partial.data?.shop as { name?: string } | undefined)?.name);
    assert.equal(partial.data?.legacyCustomer, null);
    assert.equal(partial.errors?.length, 1);
    assert.equal(partial.errors![0].message, "The QueryRoot.customer operation is not supported.");
    assert.deepEqual(partial.errors![0].path, ["legacyCustomer"]);
    assert.equal(partial.errors![0].extensions?.code, "UNSUPPORTED_OPERATION");

    // Unimplemented Storefront mutations
    const createCust = await post(`mutation {
      reg: customerCreate(input: { email: "a@example.com", password: "secret" }) { customer { id } }
    }`);
    assert.deepEqual(createCust.data, { reg: null });
    assert.equal(createCust.errors?.length, 1);
    assert.equal(createCust.errors![0].message, "The Mutation.customerCreate operation is not supported.");
    assert.deepEqual(createCust.errors![0].path, ["reg"]);
    assert.equal(createCust.errors![0].extensions?.code, "UNSUPPORTED_OPERATION");

    const tokCreate = await post(`mutation {
      customerAccessTokenCreate(input: { email: "a@example.com", password: "secret" }) { customerAccessToken { accessToken } }
    }`);
    assert.deepEqual(tokCreate.data, { customerAccessTokenCreate: null });
    assert.equal(tokCreate.errors?.[0]?.message, "The Mutation.customerAccessTokenCreate operation is not supported.");
    assert.equal(tokCreate.errors?.[0]?.extensions?.code, "UNSUPPORTED_OPERATION");

    const shopPay = await post(`mutation {
      shopPayPaymentRequestSessionCreate(sourceIdentifier: "cart-1") { shopPayPaymentRequestSession { token } }
    }`);
    assert.deepEqual(shopPay.data, { shopPayPaymentRequestSessionCreate: null });
    assert.equal(shopPay.errors?.[0]?.message, "The Mutation.shopPayPaymentRequestSessionCreate operation is not supported.");
    assert.equal(shopPay.errors?.[0]?.extensions?.code, "UNSUPPORTED_OPERATION");
  });

  test("Customer Account API: rejects unimplemented queries and mutations with UNSUPPORTED_OPERATION, partial execution, aliases, and non-null propagation", async () => {
    const c = customerApp(t.db, new FakeStripe());
    const shop = await seedShop(t.db);
    const client = await newClient(t.db, shop.orgId);
    const { tokens } = await signIn(c, client, "unsupported@example.com");

    const post = async (query: string): Promise<GraphqlBody> => {
      const res = await c.app.request(`/${SHOP_ID}/account/customer/api/${API_VERSION}/graphql`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: tokens.access_token },
        body: JSON.stringify({ query }),
      });
      assert.equal(res.status, 200);
      return await res.json() as GraphqlBody;
    };

    // Partial execution alongside valid `customer` query + alias
    const partial = await post(`{
      customer { id }
      org: company(id: "gid://shopify/Company/1") { id }
    }`);
    assert.ok((partial.data?.customer as { id?: string } | undefined)?.id);
    assert.equal(partial.data?.org, null);
    assert.equal(partial.errors?.length, 1);
    assert.equal(partial.errors![0].message, "The QueryRoot.company operation is not supported.");
    assert.deepEqual(partial.errors![0].path, ["org"]);
    assert.equal(partial.errors![0].extensions?.code, "UNSUPPORTED_OPERATION");

    // Non-null unsupported root field bubbles null to top-level data
    const nonNull = await post(`{
      customer { id }
      extMeta: uiExtensionMetafields { key }
    }`);
    assert.equal(nonNull.data, null);
    assert.equal(nonNull.errors?.length, 1);
    assert.equal(nonNull.errors![0].message, "The QueryRoot.uiExtensionMetafields operation is not supported.");
    assert.deepEqual(nonNull.errors![0].path, ["extMeta"]);
    assert.equal(nonNull.errors![0].extensions?.code, "UNSUPPORTED_OPERATION");

    // Unimplemented Customer Account mutations
    const resend = await post(`mutation {
      gift: resendGiftCard(orderId: "gid://shopify/Order/1") { userErrors { message } }
    }`);
    assert.deepEqual(resend.data, { gift: null });
    assert.equal(resend.errors?.length, 1);
    assert.equal(resend.errors![0].message, "The Mutation.resendGiftCard operation is not supported.");
    assert.deepEqual(resend.errors![0].path, ["gift"]);
    assert.equal(resend.errors![0].extensions?.code, "UNSUPPORTED_OPERATION");

    const reqEdit = await post(`mutation {
      orderRequestEdit(orderId: "gid://shopify/Order/1", lineItems: { removals: [] }) { userErrors { message } }
    }`);
    assert.deepEqual(reqEdit.data, { orderRequestEdit: null });
    assert.equal(reqEdit.errors?.[0]?.message, "The Mutation.orderRequestEdit operation is not supported.");
    assert.equal(reqEdit.errors?.[0]?.extensions?.code, "UNSUPPORTED_OPERATION");
  });
});
