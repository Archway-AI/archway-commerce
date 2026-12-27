// A list that is not a connection is charged as one object by the estimate, however many it holds, so lists that lead back to their parent multiply the
// answer for almost no cost. What the lists actually return is counted as the query runs, and past the limit the answer is refused whole.
import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { getIntrospectionQuery } from "graphql";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { orders, paymentTransactions, productOptionValues, productOptions, products, shops, variantOptionValues, variants } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { API_VERSION } from "./api-version.ts";

const TOKEN = "storefront-token-lists";
const VARIANTS = 8;
const TRANSACTIONS = 20;
type Body = { data?: any; errors?: { message: string; extensions: Record<string, unknown> }[] };

describe("objects returned by lists", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Awaited<ReturnType<typeof createApp>>;
  let owner: string;
  let restoreLog: () => void;
  const orderGid = "gid://shopify/Order/900";

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("listsize");
    const { orgId } = await seedShop(t.db);
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(TOKEN).digest("hex") }).where(eq(shops.orgId, orgId));
    const productId = randomUUIDv7(), optionId = randomUUIDv7(), orderId = randomUUIDv7();
    await t.db.insert(products).values({ orgId, id: productId, legacyId: 500n, handle: "ring", title: "Ring" });
    await t.db.insert(productOptions).values({ orgId, id: optionId, legacyId: 501n, productId, name: "Size", position: 1 });
    for (let i = 0; i < VARIANTS; i++) {
      const variantId = randomUUIDv7(), optionValueId = randomUUIDv7();
      await t.db.insert(variants).values({ orgId, id: variantId, legacyId: BigInt(600 + i), productId, title: `S${i}`, position: i + 1, priceMinor: 1000n, currency: "CAD", inventoryTracked: false });
      await t.db.insert(productOptionValues).values({ orgId, id: optionValueId, legacyId: BigInt(700 + i), optionId, name: `S${i}`, position: i + 1 });
      await t.db.insert(variantOptionValues).values({ orgId, variantId, optionId, optionValueId });
    }
    await t.db.insert(orders).values({
      orgId, id: orderId, legacyId: 900n, number: 1001, email: "a@example.test", currency: "CAD", subtotalMinor: 18_000n, shippingMinor: 0n, taxMinor: 0n, discountMinor: 0n,
      totalMinor: 18_000n, stripeAmountTotalMinor: 18_000n, capturedMinor: 18_000n, financialStatus: "paid", fulfillmentStatus: "unfulfilled", status: "open", stripeCheckoutSessionId: "cs_lists", placedAt: new Date(),
    });
    await t.db.insert(paymentTransactions).values(Array.from({ length: TRANSACTIONS }, (_, i) => ({
      orgId, id: randomUUIDv7(), legacyId: BigInt(950 + i), orderId, provider: "stripe" as const, kind: "sale" as const, status: "succeeded" as const, amountMinor: 1000n, currency: "CAD",
      stripeObjectId: `ch_lists_${i}`, providerEventId: `evt_lists_${i}`,
    })));
    owner = (await createKey(t.db, { orgId, kind: "person", role: "owner", display: "Owner" })).key;
    app = await createApp(t.db);
  });
  after(async () => { restoreLog(); await t.drop(); });

  const post = async (path: string, headers: Record<string, string>, query: string) => {
    const res = await app.request(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ query }) });
    assert.equal(res.status, 200);
    return await res.json() as Body;
  };
  const storefront = (query: string) => post(`/api/${API_VERSION}/graphql.json`, { "x-shopify-storefront-access-token": TOKEN }, query);
  const admin = (query: string) => post(`/admin/api/${API_VERSION}/graphql.json`, { "x-shopify-access-token": owner }, query);
  const nest = (hops: number, open: string, leaf: string) => `${`${open} { `.repeat(hops)}${leaf}${" } }".repeat(hops)}`;
  const adjacent = (hops: number) => `{ product(handle: "ring") { ${nest(hops, "adjacentVariants { product", "id")} } }`;
  const transactions = (hops: number) => nest(hops, "transactions { order", "id");
  const refusal = (body: Body) => [body.data == null, body.errors?.map((e) => [e.extensions.code, e.extensions.maxNodes, e.extensions.operationExecuted ?? false])];

  test("the Storefront refuses a list cycle that returns more than 1,000,000 values, and answers a shorter one", async () => {
    const under = await storefront(adjacent(4));
    assert.equal(under.errors, undefined);
    let level = under.data.product.adjacentVariants;
    assert.equal(level.length, VARIANTS - 1);
    for (let hop = 1; hop < 4; hop++) level = level[0].product.adjacentVariants;
    assert.equal(level.length, VARIANTS - 1);
    // 7 + 49 + ... + 7^7 variants of 3 values each.
    assert.deepEqual(refusal(await storefront(adjacent(7))), [true, [["MAX_NODES_EXCEEDED", 1_000_000, false]]]);
  });

  test("Admin refuses one past 500,000 values, and answers a shorter one", async () => {
    const under = await admin(`{ order(id: "${orderGid}") { ${transactions(3)} } }`);
    assert.equal(under.errors, undefined);
    assert.equal(under.data.order.transactions[19].order.transactions[19].order.transactions.length, TRANSACTIONS);
    // 20 + 20^2 + 20^3 + 20^4 transactions of 3 values each (505,260 > 500,000).
    assert.deepEqual(refusal(await admin(`{ order(id: "${orderGid}") { ${transactions(4)} } }`)), [true, [["MAX_NODES_EXCEEDED", 500_000, false]]]);
  });

  test("Admin reads an order's transactions once, however often a query comes back to the order", async () => {
    const query = t.pool.query.bind(t.pool);
    let reads = 0;
    (t.pool as { query: unknown }).query = (...args: any[]) => {
      if (String(args[0]?.text ?? args[0]).includes('from "base"."cm__payment_transactions"')) reads++;
      return (query as (...a: any[]) => unknown)(...args);
    };
    try {
      assert.equal((await admin(`{ order(id: "${orderGid}") { ${transactions(3)} } }`)).errors, undefined);
    } finally {
      (t.pool as { query: unknown }).query = query;
    }
    assert.equal(reads, 1);
  });

  test("a mutation refused this way says it ran, and it did", async () => {
    const body = await admin(`mutation { orderUpdate(input: { id: "${orderGid}", note: "seen" }) { order { ${transactions(4)} } userErrors { message } } }`);
    assert.deepEqual(refusal(body), [true, [["MAX_NODES_EXCEEDED", 500_000, true]]]);
    assert.equal((await admin(`{ order(id: "${orderGid}") { note } }`)).data.order.note, "seen");
  });

  test("introspection's lists count as any others: a client's whole read of a schema is answered, one that names each field hundreds of times is not", async () => {
    const whole = getIntrospectionQuery({ descriptions: true, specifiedByUrl: true, directiveIsRepeatable: true, schemaDescription: true, inputValueDeprecation: true, oneOf: true });
    for (const read of [storefront, admin]) {
      const body = await read(whole);
      assert.equal(body.errors, undefined);
      assert.ok(body.data.__schema.types.length > 50);
    }
    // Under the cost cap: one read, with each field of each type named 300 times.
    const names = Array.from({ length: 300 }, (_, i) => `a${i}: name`).join(" ");
    assert.deepEqual(refusal(await admin(`{ __schema { types { fields { ${names} } } } }`)), [true, [["MAX_NODES_EXCEEDED", 500_000, false]]]);
  });

  test("the Admin API bills each read of its schema by what it returns, so aliased reads meet the cost cap", async () => {
    const reads = (n: number) => `{ ${Array.from({ length: n }, (_, i) => `a${i}: __schema { types { name fields { name } } }`).join(" ")} }`;
    const one = await admin(reads(1));
    assert.equal(one.errors, undefined);
    const twenty = await admin(reads(20));
    assert.equal(twenty.data ?? null, null);
    assert.deepEqual(twenty.errors?.map((e) => e.extensions.code), ["MAX_COST_EXCEEDED"]);
    const types = Array.from({ length: 200 }, (_, i) => `t${i}: __type(name: "Order") { fields { name } }`).join(" ");
    assert.deepEqual((await admin(`{ ${types} }`)).errors?.map((e) => e.extensions.code), ["MAX_COST_EXCEEDED"]);
    assert.equal((await admin('{ __type(name: "Order") { name fields { name } } }')).errors, undefined);
  });

  test("aliases under a list count, so a wide selection under a short cycle is refused too", async () => {
    const wide = Array.from({ length: 700 }, (_, i) => `a${i}: __typename`).join(" ");
    const body = await storefront(`{ product(handle: "ring") { ${nest(4, "adjacentVariants { product", wide)} } }`);
    assert.deepEqual(refusal(body), [true, [["MAX_NODES_EXCEEDED", 1_000_000, false]]]);
  });
});
