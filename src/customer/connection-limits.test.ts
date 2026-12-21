// The Customer Account API's connections take what its cost estimate assumes: `first` and `last` from 0 to 250, and 250 when neither is given.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { FakeStripe, seedShop, testDatabase } from "../checkout/test-support.ts";
import { customerAddresses, customers } from "../db/schema.ts";
import { API_VERSION } from "../http/api-version.ts";
import { setLogSink } from "../ops/log.ts";
import { SHOP_ID, customerApp, newClient, query, signIn } from "./test-support.ts";

describe("Customer Account connection sizes", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: ReturnType<typeof customerApp>;
  let token: string;
  let restoreLog: () => void;

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("caconn");
    app = customerApp(t.db, new FakeStripe());
    const shop = await seedShop(t.db);
    token = (await signIn(app, await newClient(t.db, shop.orgId), "many@example.com")).tokens.access_token;
    const [customer] = await t.db.select().from(customers).where(eq(customers.orgId, shop.orgId));
    await t.db.insert(customerAddresses).values(Array.from({ length: 260 }, (_, i) => ({
      orgId: shop.orgId, id: randomUUIDv7(), legacyId: BigInt(5000 + i), customerId: customer.id, address1: `${i} Main St`, countryCode: "CA",
    })));
  });
  after(async () => { restoreLog(); await t.drop(); });

  const addresses = (args: string) => query(app, token, `{ customer { addresses${args} { nodes { id } pageInfo { hasNextPage } } } }`);

  test("first and last over 250 are refused", async () => {
    for (const [args, name] of [["(first: 251)", "first"], ["(first: 100000)", "first"], ["(last: 251)", "last"], ["(first: -1)", "first"]]) {
      const { json } = await addresses(args);
      assert.deepEqual([json.data, json.errors?.map((e) => [e.message, e.extensions.code])], [undefined, [[`Argument '${name}' must be between 0 and 250.`, "BAD_USER_INPUT"]]], args);
    }
  });

  test("a custom scalar's JSON is not walked for input arrays, however deep it is", async () => {
    const skip = 'mutation($d: DateTime) { subscriptionBillingCycleSkip(billingCycleInput: { contractId: "gid://shopify/SubscriptionContract/1", selector: { date: $d } }) { userErrors { message } } }';
    // The body is written by hand: JSON.stringify recurses too.
    const sent = async (variable: string) => {
      const res = await app.app.request(`/${SHOP_ID}/account/customer/api/${API_VERSION}/graphql`, {
        method: "POST", headers: { "content-type": "application/json", authorization: token }, body: `{"query":${JSON.stringify(skip)},"variables":{"d":${variable}}}`,
      });
      return [res.status, await res.json()];
    };
    const shallow = await sent('["x"]');
    assert.equal(shallow[0], 200);
    for (const depth of [5_000, 40_000]) assert.deepEqual(await sent(`${"[".repeat(depth)}"x"${"]".repeat(depth)}`), shallow, `${depth} deep`);
  });

  test("a page without first or last holds 250, and smaller pages are as asked", async () => {
    const page = async (args: string) => {
      const { json } = await addresses(args);
      assert.equal(json.errors, undefined, `${args} ${JSON.stringify(json.errors)}`);
      const c = json.data.customer.addresses;
      return [c.nodes.length, c.pageInfo.hasNextPage];
    };
    assert.deepEqual(await page(""), [250, true]);
    assert.deepEqual(await page("(first: 250)"), [250, true]);
    assert.deepEqual(await page("(last: 250)"), [250, false]);
    assert.deepEqual(await page("(first: 3)"), [3, true]);
    assert.deepEqual(await page("(first: 0)"), [0, true]);
  });
});
