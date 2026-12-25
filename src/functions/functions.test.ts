// End-to-end integration tests for Shopify-compatible Wasm Discount Functions:
// governed admin install/enable/disable with L2 agent execution and outbox validation,
// the real compiled Rust sample discount function through Storefront GraphQL Cart -> Checkout -> Paid Order -> DB invariants,
// Shopify mutual combination rules against built-in discount codes, limit-breach and bad-output resilience with run logs,
// and multi-shop tenant isolation.
import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, asc, eq, sql } from "drizzle-orm";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { ACP_ADDRESS, ACP_PROFILE } from "../checkout/agent-harness.ts";
import {
  FakeStripe,
  beginCheckout,
  deliver,
  fakeDeps,
  seedShop,
  sessionObject,
  stripeEvent,
  testDatabase,
  usedCount,
} from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import {
  carts,
  checkouts,
  collectionProducts,
  collections,
  discountCodes,
  exchangeRates,
  functionRuns,
  govRequests,
  marketCountries,
  markets,
  orderDiscounts,
  orders,
  outbox,
  products,
  shopFunctions,
  shops,
} from "../db/schema.ts";
import { EVENT_CATALOGUE } from "../events/catalogue.ts";
import { problems } from "../events/schema.ts";
import { redactCustomer } from "../customer/privacy.ts";
import { signInCustomer } from "../customer/store.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp, opsDepsFromEnv } from "../server.ts";
import { recordFunctionRuns } from "./apply.ts";
import type { PendingFunctionRun } from "./apply.ts";
import { shutdownFunctionHost } from "./host.ts";

// Real compiled Rust sample discount function and its real Shopify GraphQL input query from disk.
const SAMPLE_WASM = readFileSync(
  new URL("../../tests/fixtures/discount-function/discount_function.wasm", import.meta.url),
);
const SAMPLE_QUERY = readFileSync(
  new URL("../../tests/fixtures/discount-function/src/cart_lines_discounts_generate_run.graphql", import.meta.url),
  "utf8",
);
const SAMPLE_SHA256 = createHash("sha256").update(SAMPLE_WASM).digest("hex");
const SAMPLE_BASE64 = SAMPLE_WASM.toString("base64");
const MINIMAL_QUERY = "query { cart { lines { id } } }";

// Minimal Wasm binary encoders for security, limit-breach, and bad-output fixtures.
const uleb = (n: number): number[] => {
  const out: number[] = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
};
const sleb = (n: number): number[] => {
  const out: number[] = [];
  let v = n | 0;
  for (;;) {
    const b = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) {
      out.push(b);
      return out;
    }
    out.push(b | 0x80);
  }
};
const str = (s: string): number[] => {
  const bytes = [...Buffer.from(s, "utf8")];
  return [...uleb(bytes.length), ...bytes];
};
const sec = (id: number, body: number[]): number[] => [id, ...uleb(body.length), ...body];
const wasmModule = (sections: number[][]): Uint8Array =>
  new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...sections.flat()]);

/** Unrolled infinite-loop module that exhausts Shopify's 11M instruction fuel well within the 500ms timeout. */
const infiniteLoopWasm = (): Uint8Array => {
  const step = [0x20, 0x00, 0x41, 0x01, 0x6a, 0x21, 0x00]; // local.get 0; i32.const 1; i32.add; local.set 0
  const unrolled = Array.from({ length: 64 }, () => step).flat();
  const body = [1, 1, 0x7f, 0x03, 0x40, ...unrolled, 0x0c, 0x00, 0x0b, 0x0b];
  return wasmModule([
    sec(1, [1, 0x60, 0, 0]),
    sec(3, [1, 0]),
    sec(5, [1, 0x00, 1]),
    sec(7, [2, ...str("memory"), 0x02, 0, ...str("_start"), 0x00, 0]),
    sec(10, [1, ...uleb(body.length), ...body]),
  ]);
};

/** Module that attempts `memory.grow(200)` (~12.8 MiB > Shopify's 10 MiB linear memory cap). */
const memoryHogWasm = (): Uint8Array => {
  const body = [0, 0x41, ...sleb(200), 0x40, 0x00, 0x1a, 0x0b];
  return wasmModule([
    sec(1, [1, 0x60, 0, 0]),
    sec(3, [1, 0]),
    sec(5, [1, 0x00, 1]),
    sec(7, [2, ...str("memory"), 0x02, 0, ...str("_start"), 0x00, 0]),
    sec(10, [1, ...uleb(body.length), ...body]),
  ]);
};

/** Module importing `wasi_snapshot_preview1.path_open` (disallowed filesystem import). */
const fsImportWasm = (): Uint8Array =>
  wasmModule([
    sec(1, [2, 0x60, 0, 0, 0x60, 0, 0]),
    sec(2, [1, ...str("wasi_snapshot_preview1"), ...str("path_open"), 0x00, 1]),
    sec(3, [1, 0]),
    sec(5, [1, 0x00, 1]),
    sec(7, [2, ...str("memory"), 0x02, 0, ...str("_start"), 0x00, 1]),
    sec(10, [1, 2, 0, 0x0b]),
  ]);

/** Module that writes fixed stdout bytes (fd=1) and optional stderr bytes (fd=2) via WASI `fd_write`. */
const staticOutputWasm = (stdoutText: string, stderrText = ""): Uint8Array => {
  const outBytes = [...Buffer.from(stdoutText, "utf8")];
  const errBytes = [...Buffer.from(stderrText, "utf8")];
  const outPtr = 256;
  const errPtr = outPtr + outBytes.length + 16;
  const body = [
    0,
    0x41, ...sleb(0), 0x41, ...sleb(outPtr), 0x36, 0x02, 0x00,
    0x41, ...sleb(4), 0x41, ...sleb(outBytes.length), 0x36, 0x02, 0x00,
    0x41, ...sleb(1), 0x41, ...sleb(0), 0x41, ...sleb(1), 0x41, ...sleb(16), 0x10, 0x00, 0x1a,
    ...(errBytes.length
      ? [
          0x41, ...sleb(0), 0x41, ...sleb(errPtr), 0x36, 0x02, 0x00,
          0x41, ...sleb(4), 0x41, ...sleb(errBytes.length), 0x36, 0x02, 0x00,
          0x41, ...sleb(2), 0x41, ...sleb(0), 0x41, ...sleb(1), 0x41, ...sleb(16), 0x10, 0x00, 0x1a,
        ]
      : []),
    0x0b,
  ];
  const dataSegments = [
    [0x00, 0x41, ...sleb(outPtr), 0x0b, ...uleb(outBytes.length), ...outBytes],
    ...(errBytes.length ? [[0x00, 0x41, ...sleb(errPtr), 0x0b, ...uleb(errBytes.length), ...errBytes]] : []),
  ];
  return wasmModule([
    sec(1, [2, 0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 0, 0]),
    sec(2, [1, ...str("wasi_snapshot_preview1"), ...str("fd_write"), 0x00, 0]),
    sec(3, [1, 1]),
    sec(5, [1, 0x00, 1]),
    sec(7, [2, ...str("memory"), 0x02, 0, ...str("_start"), 0x00, 1]),
    sec(10, [1, ...uleb(body.length), ...body]),
    sec(11, [dataSegments.length, ...dataSegments.flat()]),
  ]);
};

type Json = Record<string, any>;

const MONEY = "{ amount currencyCode }";
const CART_FIELDS = `
  id
  checkoutUrl
  cost { subtotalAmount ${MONEY} totalAmount ${MONEY} }
  discountCodes { code applicable }
  discountApplications {
    __typename
    allocationMethod
    targetSelection
    targetType
    totalAllocatedAmount ${MONEY}
    value {
      __typename
      ... on PricingPercentageValue { percentage }
      ... on MoneyV2 ${MONEY}
    }
    ... on CartAutomaticDiscountApplication { title }
    ... on CartCodeDiscountApplication { code }
  }
  lines(first: 10) {
    nodes {
      id
      quantity
      cost { subtotalAmount ${MONEY} totalAmount ${MONEY} }
      discountAllocations {
        __typename
        discountedAmount ${MONEY}
        targetType
        ... on CartAutomaticDiscountAllocation { title }
        ... on CartCodeDiscountAllocation { code }
      }
      allDiscountAllocations: discountAllocations(lineLevelOnly: false) {
        __typename
        discountedAmount ${MONEY}
        targetType
        ... on CartAutomaticDiscountAllocation { title }
        ... on CartCodeDiscountAllocation { code }
      }
    }
  }
`;

let tokenSeq = 0;
let paymentIntentSeq = 0;

describe("Shopify-compatible Wasm discount functions end-to-end", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let restoreLog: () => void;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: Awaited<ReturnType<typeof createApp>>;
  let storefrontToken = "";
  let agentKey = "";
  // Installing a function is a person's (level 1, person-only); an owner's request is approved by them.
  let ownerKey = "";
  let staffKey = "";

  const setupShop = async (stockA = 5) => {
    const seeded = await seedShop(t.db, { stockA });
    const sfToken = `storefront-fn-token-${++tokenSeq}`;
    await t.db
      .update(shops)
      .set({ storefrontTokenSha256: createHash("sha256").update(sfToken).digest("hex") })
      .where(eq(shops.orgId, seeded.orgId));
    const staff = await createKey(t.db, {
      orgId: seeded.orgId,
      kind: "person",
      role: "staff",
      display: "Sam Staff",
    });
    const agent = await createKey(t.db, {
      orgId: seeded.orgId,
      kind: "agent",
      display: "Function Agent",
      onBehalfOf: staff.id,
    });
    const owner = await createKey(t.db, { orgId: seeded.orgId, kind: "person", role: "owner", display: "Olive Owner" });
    return { shop: seeded, storefrontToken: sfToken, staffKey: staff.key, agentKey: agent.key, ownerKey: owner.key };
  };

  const adminCall = async (
    method: string,
    path: string,
    key = agentKey,
    body?: unknown,
    orgId = shop.orgId,
  ) => {
    const res = await app.request(`/admin/v1/orgs/${orgId}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Json };
  };

  const gql = async (query: string, variables: Record<string, unknown> = {}, sfToken = storefrontToken) => {
    const res = await app.request("/api/2026-10/graphql.json", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-shopify-storefront-access-token": sfToken,
      },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200, `Storefront GraphQL returned ${res.status}`);
    const json = (await res.json()) as { data?: any; errors?: unknown };
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    return json.data;
  };

  const cartCreate = async (input: Record<string, unknown>, sfToken = storefrontToken) =>
    (
      await gql(
        `mutation($input: CartInput!) {
          cartCreate(input: $input) {
            cart { ${CART_FIELDS} }
            userErrors { field message code }
            warnings { code message target }
          }
        }`,
        { input },
        sfToken,
      )
    ).cartCreate;

  const cartRead = async (id: string, sfToken = storefrontToken) =>
    (await gql(`query($id: ID!) { cart(id: $id) { ${CART_FIELDS} } }`, { id }, sfToken)).cart;

  const installAndEnable = async (
    overrides: Record<string, unknown> = {},
    opts: { key?: string; orgId?: string } = {},
  ) => {
    const key = opts.key ?? ownerKey;
    const orgId = opts.orgId ?? shop.orgId;
    const installed = await adminCall(
      "POST",
      "/functions",
      key,
      {
        handle: `fn-${randomUUIDv7().slice(-8)}`,
        title: "Rust Discount Function",
        inputQuery: SAMPLE_QUERY,
        wasmBase64: SAMPLE_BASE64,
        wasmSha256: SAMPLE_SHA256,
        discountClasses: ["PRODUCT"],
        combinesWith: { productDiscounts: false, orderDiscounts: false, shippingDiscounts: false },
        ...overrides,
      },
      orgId,
    );
    assert.equal(installed.status, 201, JSON.stringify(installed.json));
    const enabled = await adminCall(
      "POST",
      `/functions/${installed.json.id}/enable`,
      key,
      { expectedVersion: installed.json.version },
      orgId,
    );
    assert.equal(enabled.status, 200, JSON.stringify(enabled.json));
    return enabled.json;
  };

  /** Starts checkout directly from a Storefront GraphQL cart's `checkoutUrl`. */
  const startCheckoutFromCart = async (checkoutUrl: string, targetShop: Shop = shop) => {
    const url = new URL(checkoutUrl);
    const token = url.pathname.replace(/^\/checkouts?\/(?:cn\/)?/, "");
    const res = await app.request(`${url.pathname}${url.search}`);
    assert.ok(res.status === 200 || res.status === 303, `checkout start failed: ${res.status} ${await res.text()}`);
    const [cartRow] = await t.db
      .select({ id: carts.id })
      .from(carts)
      .where(and(eq(carts.orgId, targetShop.orgId), eq(carts.token, token)));
    assert.ok(cartRow, "cart row must exist");
    const [checkout] = await t.db
      .select()
      .from(checkouts)
      .where(
        and(
          eq(checkouts.orgId, targetShop.orgId),
          eq(checkouts.cartId, cartRow.id),
          eq(checkouts.status, "open"),
        ),
      );
    assert.ok(checkout?.stripeSessionId, "open checkout with Stripe session must exist");
    return {
      checkout,
      sessionId: checkout.stripeSessionId,
      session: stripe.sessions.get(checkout.stripeSessionId)!,
    };
  };

  const completeCheckout = async (
    started: { checkout: { id: string; totalMinor: bigint | null }; sessionId: string },
    targetShop: Shop = shop,
  ) => {
    assert.notEqual(started.checkout.totalMinor, null, "checkout totalMinor must be set");
    const res = await deliver(
      app,
      targetShop.orgId,
      stripeEvent(
        "checkout.session.completed",
        sessionObject({
          checkoutId: started.checkout.id,
          orgId: targetShop.orgId,
          sessionId: started.sessionId,
          amountTotal: Number(started.checkout.totalMinor!),
          paymentIntent: `pi_test_fnh_${++paymentIntentSeq}`,
        }),
      ),
    );
    assert.equal(res.status, 200);
    const [order] = await t.db
      .select()
      .from(orders)
      .where(and(eq(orders.orgId, targetShop.orgId), eq(orders.checkoutId, started.checkout.id)));
    assert.ok(order, "paid order must be created");
    const discounts = await t.db
      .select()
      .from(orderDiscounts)
      .where(and(eq(orderDiscounts.orgId, targetShop.orgId), eq(orderDiscounts.orderId, order.id)))
      .orderBy(asc(orderDiscounts.code));
    return { order, discounts };
  };

  const assertZeroInvariants = async () => {
    const violations = await checkInvariants(t.pool);
    assert.deepEqual(violations, [], formatViolations(violations));
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("fnh");
  });

  after(async () => {
    await shutdownFunctionHost();
    await t.drop();
    restoreLog();
  });

  beforeEach(async () => {
    const env = await setupShop(5);
    shop = env.shop;
    storefrontToken = env.storefrontToken;
    staffKey = env.staffKey;
    agentKey = env.agentKey;
    ownerKey = env.ownerKey;
    stripe = new FakeStripe();
    app = await createApp(t.db, fakeDeps(stripe), opsDepsFromEnv({}, t.db));
  });

  describe("run history and buyer data", () => {
    const personal = {
      inputJson: { cart: { who: { contact: "ada@example.com" } } },
      outputJson: { operations: [], note: "ada@example.com" },
      logs: "saw ada@example.com",
    };
    const runRow = (fnId: string, cartId: string | null) => ({
      orgId: shop.orgId, id: randomUUIDv7(), functionId: fnId, target: "cart.lines.discounts.generate.run", status: "failure" as const,
      errorCode: "X", errorMessage: "boom for ada@example.com", fuelUsed: 5n, fuelLimit: 10n, memoryBytes: 1n, durationMs: 3, cartId, ...personal,
    });

    test("an agent key without customer_pii gets execution metrics only; a person still sees the payloads", async () => {
      const fn = await installAndEnable();
      await t.db.insert(functionRuns).values(runRow(fn.id, null));
      const agentRuns = (await adminCall("GET", `/functions/${fn.id}/runs`, agentKey)).json.runs;
      assert.equal(agentRuns.length, 1);
      assert.equal(agentRuns[0].fuelUsed, 5);
      assert.equal(agentRuns[0].status, "failure");
      assert.ok(!JSON.stringify(agentRuns).includes("ada@example.com"), JSON.stringify(agentRuns));
      const staffRuns = (await adminCall("GET", `/functions/${fn.id}/runs`, staffKey)).json.runs;
      assert.ok(JSON.stringify(staffRuns).includes("ada@example.com"));
    });

    test("erasing a buyer clears the run history of their carts, and a run written late is stored without payloads", async () => {
      const fn = await installAndEnable();
      const email = "ada@example.com";
      const customer = await t.db.transaction((tx) => signInCustomer(tx, shop.orgId, email, new Date()));
      const cartId = randomUUIDv7();
      await t.db.insert(carts).values({ orgId: shop.orgId, id: cartId, token: `tok-${cartId}`, keySha256: "k", currency: "CAD", buyerEmail: email, verifiedCustomerId: customer.customer.id, verifiedSessionId: randomUUIDv7() });
      await t.db.insert(functionRuns).values(runRow(fn.id, cartId));
      await t.db.transaction((tx) => redactCustomer(tx, shop.orgId, customer.customer.id, { by: "test", reason: null }, true, new Date()));
      const [kept] = await t.db.select().from(functionRuns).where(and(eq(functionRuns.orgId, shop.orgId), eq(functionRuns.cartId, cartId)));
      assert.equal(kept.fuelUsed, 5n, "the metrics stay");
      assert.equal(kept.inputJson, null);
      assert.equal(kept.outputJson, null);
      assert.equal(kept.logs, "");
      assert.equal(kept.errorMessage, null);

      const late: PendingFunctionRun = { ...runRow(fn.id, cartId), buyerEmail: email, buyerCustomerId: customer.customer.id };
      await recordFunctionRuns(t.db, [late]);
      const rows = await t.db.select().from(functionRuns).where(and(eq(functionRuns.orgId, shop.orgId), eq(functionRuns.cartId, cartId)));
      assert.equal(rows.length, 2);
      for (const row of rows) assert.ok(!JSON.stringify(row, (_k, v) => (typeof v === "bigint" ? v.toString() : v)).includes("ada@example.com"));
    });
  });

  describe("crash recovery of governed function writes", () => {
    test("a request whose runner died before committing is taken over once its claim is stale, and runs exactly once", async () => {
      const fn = await installAndEnable();
      const [req] = await t.db.select().from(govRequests)
        .where(and(eq(govRequests.orgId, shop.orgId), eq(govRequests.action, "cm.function.install")));
      // The runner claimed the request and died before its transaction committed: no function, no result, a claim ten minutes old.
      await t.db.delete(shopFunctions).where(and(eq(shopFunctions.orgId, shop.orgId), eq(shopFunctions.id, fn.id)));
      await t.db.update(govRequests).set({
        status: "approved", outcome: null, executionResult: null, claimedAt: sql`now() - interval '10 minutes'`,
      }).where(and(eq(govRequests.orgId, shop.orgId), eq(govRequests.id, req.id)));

      const retry = await adminCall("POST", `/approvals/${req.id}/execute`, agentKey, {});
      assert.equal(retry.status, 200, JSON.stringify(retry.json));
      const again = await adminCall("POST", `/approvals/${req.id}/execute`, agentKey, {});
      assert.equal(again.status, 409, "an executed request does not run again");
      const installed = await t.db.select().from(shopFunctions).where(eq(shopFunctions.orgId, shop.orgId));
      assert.equal(installed.length, 1, "installed once");
    });
  });

  describe("install input contract", () => {
    test("Shopify's DiscountAutomaticAppInput metafields field is refused by name with NOT_SUPPORTED, startsAt and endsAt are stored (db/0886); the module field is wasmBase64", async () => {
      const res = await adminCall("POST", "/functions", ownerKey, {
        handle: `fn-${randomUUIDv7().slice(-8)}`, title: "T", inputQuery: MINIMAL_QUERY, wasmBase64: SAMPLE_BASE64, metafields: [],
      });
      assert.equal(res.status, 400, JSON.stringify(res.json));
      const errors = (res.json.userErrors ?? res.json.errors) as { field: string[]; code: string; message: string }[];
      assert.deepEqual(errors.map((e) => [e.field, e.code]), [[["metafields"], "NOT_SUPPORTED"]], JSON.stringify(res.json));
      assert.match(errors[0].message, /not supported/i);
      const scheduled = await adminCall("POST", "/functions", ownerKey, {
        handle: `fn-${randomUUIDv7().slice(-8)}`, title: "T", inputQuery: MINIMAL_QUERY, wasmBase64: SAMPLE_BASE64,
        startsAt: "2026-12-01T00:00:00Z", endsAt: "2026-12-31T00:00:00Z",
      });
      assert.equal(scheduled.status, 201, JSON.stringify(scheduled.json));
      assert.deepEqual([scheduled.json.startsAt, scheduled.json.endsAt], ["2026-12-01T00:00:00.000Z", "2026-12-31T00:00:00.000Z"]);
      const old = await adminCall("POST", "/functions", ownerKey, {
        handle: `fn-${randomUUIDv7().slice(-8)}`, title: "T", inputQuery: MINIMAL_QUERY, moduleBase64: SAMPLE_BASE64,
      });
      assert.equal(old.status, 400);
    });
  });

  describe("1. Governed install, validation, enable, disable, outbox, and L2 agent execution", () => {
    test("an owner installs (an agent may not: mq7f3-install-person.test.ts), validates failures, toggles enable/disable with optimistic versioning, and queues valid functions/update outbox rows", async () => {
      // Install real Rust sample fixture as the owner (level 1: the owner's own request is approved by them).
      const installRes = await adminCall("POST", "/functions", ownerKey, {
        handle: "rust-sample-discount",
        title: "Rust Sample Discount",
        inputQuery: SAMPLE_QUERY,
        wasmBase64: SAMPLE_BASE64,
        wasmSha256: SAMPLE_SHA256,
        discountClasses: ["PRODUCT"],
        combinesWith: { productDiscounts: false, orderDiscounts: true, shippingDiscounts: false },
        configuration: { productPercentage: 20, productMessage: "20% OFF PRODUCT" },
      });
      assert.equal(installRes.status, 201, JSON.stringify(installRes.json));
      const fn = installRes.json;
      assert.equal(fn.handle, "rust-sample-discount");
      assert.equal(fn.enabled, false);
      assert.equal(fn.version, 1);
      assert.equal(fn.wasmSha256, SAMPLE_SHA256);
      assert.equal(fn.wasmSizeBytes, SAMPLE_WASM.byteLength);
      assert.equal("wasmBytes" in fn, false);
      assert.equal("wasmBase64" in fn, false);

      // Verify governance recorded L2 execution by the agent.
      const govRows = await t.db
        .select()
        .from(govRequests)
        .where(and(eq(govRequests.orgId, shop.orgId), eq(govRequests.action, "cm.function.install")));
      assert.equal(govRows.length, 1);
      assert.equal(govRows[0].level, 1);

      // Verify GET list and GET single never leak raw wasmBytes.
      const listed = await adminCall("GET", "/functions", agentKey);
      assert.equal(listed.status, 200);
      assert.equal(listed.json.functions.length, 1);
      assert.equal("wasmBytes" in listed.json.functions[0], false);

      const fetched = await adminCall("GET", `/functions/${fn.id}`, staffKey);
      assert.equal(fetched.status, 200);
      assert.equal(fetched.json.id, fn.id);
      assert.equal("wasmBytes" in fetched.json, false);

      // Verify outbox row `functions/update` matches EVENT_CATALOGUE schema.
      const outboxAfterInstall = await t.db
        .select()
        .from(outbox)
        .where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, "functions/update")))
        .orderBy(asc(outbox.createdAt), asc(outbox.id));
      assert.equal(outboxAfterInstall.length, 1);
      assert.deepEqual(
        problems(EVENT_CATALOGUE["functions/update"].payload, outboxAfterInstall[0].payload),
        [],
      );
      assert.equal((outboxAfterInstall[0].payload as Json).enabled, false);
      assert.equal((outboxAfterInstall[0].payload as Json).version, 1);

      // Duplicate handle -> 409 TAKEN.
      const dup = await adminCall("POST", "/functions", ownerKey, {
        handle: "rust-sample-discount",
        title: "Duplicate",
        inputQuery: SAMPLE_QUERY,
        wasmBase64: SAMPLE_BASE64,
        wasmSha256: SAMPLE_SHA256,
      });
      assert.equal(dup.status, 409);
      assert.equal(dup.json.userErrors[0].code, "TAKEN");
      assert.deepEqual(dup.json.userErrors[0].field, ["handle"]);

      // Validation errors -> 400 with Shopify userErrors { field, message, code }.
      const invalidWasm = await adminCall("POST", "/functions", ownerKey, {
        handle: "bad-wasm",
        title: "Bad Wasm",
        inputQuery: MINIMAL_QUERY,
        wasmBase64: Buffer.from("not-valid-wasm").toString("base64"),
      });
      assert.equal(invalidWasm.status, 400);
      assert.equal(invalidWasm.json.userErrors[0].code, "INVALID_MODULE");
      assert.deepEqual(invalidWasm.json.userErrors[0].field, ["wasmBase64"]);
      assert.equal(typeof invalidWasm.json.userErrors[0].message, "string");

      const disallowedImport = await adminCall("POST", "/functions", ownerKey, {
        handle: "fs-import",
        title: "FS Import",
        inputQuery: MINIMAL_QUERY,
        wasmBase64: Buffer.from(fsImportWasm()).toString("base64"),
      });
      assert.equal(disallowedImport.status, 400);
      assert.equal(disallowedImport.json.userErrors[0].code, "DISALLOWED_IMPORT");
      assert.deepEqual(disallowedImport.json.userErrors[0].field, ["wasmBase64"]);

      const badQuery = await adminCall("POST", "/functions", ownerKey, {
        handle: "bad-query",
        title: "Bad Query",
        inputQuery: "query { cart { fieldThatDoesNotExist } }",
        wasmBase64: SAMPLE_BASE64,
      });
      assert.equal(badQuery.status, 400);
      assert.deepEqual(badQuery.json.userErrors[0].field, ["inputQuery"]);
      assert.equal(badQuery.json.userErrors[0].code, "INVALID");

      const badSha = await adminCall("POST", "/functions", ownerKey, {
        handle: "bad-sha",
        title: "Bad SHA",
        inputQuery: SAMPLE_QUERY,
        wasmBase64: SAMPLE_BASE64,
        wasmSha256: "0".repeat(64),
      });
      assert.equal(badSha.status, 400);
      assert.deepEqual(badSha.json.userErrors[0].field, ["wasmSha256"]);
      assert.equal(badSha.json.userErrors[0].code, "INVALID");

      // While disabled, cart and checkout apply no function discount and record no runs.
      const disabledCart = await cartCreate({ lines: [{ merchandiseId: shop.A.gid, quantity: 1 }] });
      assert.equal(disabledCart.cart.cost.subtotalAmount.amount, "20.0");
      assert.equal(disabledCart.cart.cost.totalAmount.amount, "20.0");
      assert.deepEqual(disabledCart.cart.discountApplications, []);

      const disabledCheckout = await startCheckoutFromCart(disabledCart.cart.checkoutUrl);
      assert.equal(disabledCheckout.checkout.discountMinor, 0n);
      assert.equal(disabledCheckout.checkout.totalMinor, 2500n);
      await completeCheckout(disabledCheckout);

      const runsWhileDisabled = await adminCall("GET", `/functions/${fn.id}/runs`, staffKey);
      assert.equal(runsWhileDisabled.status, 200);
      assert.deepEqual(runsWhileDisabled.json.runs, []);

      // Enable via agent key (L2 -> 200, enabled: true, version: 2, queues functions/update).
      const enableRes = await adminCall("POST", `/functions/${fn.id}/enable`, agentKey, { expectedVersion: 1 });
      assert.equal(enableRes.status, 200, JSON.stringify(enableRes.json));
      assert.equal(enableRes.json.enabled, true);
      assert.equal(enableRes.json.version, 2);

      // Stale expectedVersion returns 409.
      const stale = await adminCall("POST", `/functions/${fn.id}/disable`, agentKey, { expectedVersion: 1 });
      assert.equal(stale.status, 409);

      // Cart now receives 20% discount while enabled.
      const enabledCart = await cartCreate({ lines: [{ merchandiseId: shop.A.gid, quantity: 1 }] });
      assert.equal(enabledCart.cart.cost.subtotalAmount.amount, "16.0");
      assert.equal(enabledCart.cart.cost.totalAmount.amount, "16.0");

      // Disable via agent key (L2 -> 200, enabled: false, version: 3, queues functions/update).
      const disableRes = await adminCall("POST", `/functions/${fn.id}/disable`, agentKey, { expectedVersion: 2 });
      assert.equal(disableRes.status, 200, JSON.stringify(disableRes.json));
      assert.equal(disableRes.json.enabled, false);
      assert.equal(disableRes.json.version, 3);

      // Subsequent cart returns to undiscounted total.
      const afterDisableCart = await cartCreate({ lines: [{ merchandiseId: shop.A.gid, quantity: 1 }] });
      assert.equal(afterDisableCart.cart.cost.subtotalAmount.amount, "20.0");
      assert.equal(afterDisableCart.cart.cost.totalAmount.amount, "20.0");
      assert.deepEqual(afterDisableCart.cart.discountApplications, []);

      // All 3 functions/update outbox rows validate against EVENT_CATALOGUE.
      const allOutbox = await t.db
        .select()
        .from(outbox)
        .where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, "functions/update")))
        .orderBy(asc(outbox.createdAt), asc(outbox.id));
      assert.equal(allOutbox.length, 3);
      assert.deepEqual(
        allOutbox.map((r) => [(r.payload as Json).enabled, (r.payload as Json).version]),
        [
          [false, 1],
          [true, 2],
          [false, 3],
        ],
      );
      for (const row of allOutbox) {
        assert.deepEqual(problems(EVENT_CATALOGUE["functions/update"].payload, row.payload), []);
      }

      await assertZeroInvariants();
    });
  });

  describe("2. End-to-end Rust sample discount function through Cart, Checkout, Paid Order, and Invariants", () => {
    test("12 carts created at once on one shop all carry the function's discount, and no run is HOST_BUSY", async () => {
      await installAndEnable({ discountClasses: ["PRODUCT"], configuration: { productPercentage: 20, productMessage: "20% OFF PRODUCT" } });
      const created = await Promise.all(Array.from({ length: 12 }, () => cartCreate({ lines: [{ merchandiseId: shop.A.gid, quantity: 1 }] })));
      assert.deepEqual(created.map((c) => c.cart.discountApplications.length), Array(12).fill(1));
      const failed = await t.db.select().from(functionRuns).where(and(eq(functionRuns.orgId, shop.orgId), eq(functionRuns.status, "failure")));
      assert.deepEqual(failed.map((r) => r.errorCode), []);
    });

    test("product discount target (productDiscountsAdd): Storefront cart, Stripe coupon, paid order, run logs, and 0 invariant violations", async () => {
      const fn = await installAndEnable({
        handle: "rust-product-20",
        title: "Rust 20% Product",
        discountClasses: ["PRODUCT"],
        configuration: { productPercentage: 20, productMessage: "20% OFF PRODUCT" },
      });

      const created = await cartCreate({
        lines: [
          { merchandiseId: shop.A.gid, quantity: 1 }, // $20.00 -> -$4.00 -> $16.00
          { merchandiseId: shop.B.gid, quantity: 1 }, // $10.00 -> -$2.00 -> $8.00
        ],
      });
      assert.deepEqual(created.userErrors, []);
      const cart = created.cart;
      assert.deepEqual(cart.cost.subtotalAmount, { amount: "24.0", currencyCode: "CAD" });
      assert.deepEqual(cart.cost.totalAmount, { amount: "24.0", currencyCode: "CAD" });
      assert.equal(cart.discountApplications.length, 1);
      assert.equal(cart.discountApplications[0].__typename, "CartAutomaticDiscountApplication");
      assert.equal(cart.discountApplications[0].title, "20% OFF PRODUCT");
      assert.deepEqual(cart.discountApplications[0].totalAllocatedAmount, { amount: "6.0", currencyCode: "CAD" });
      assert.equal(cart.discountApplications[0].allocationMethod, "EACH");
      assert.equal(cart.discountApplications[0].targetSelection, "ENTITLED");
      assert.deepEqual(cart.discountApplications[0].value, { __typename: "PricingPercentageValue", percentage: 20 });

      const lineAmounts = cart.lines.nodes
        .map((l: Json) => [
          l.cost.subtotalAmount.amount,
          l.cost.totalAmount.amount,
          l.discountAllocations[0]?.__typename,
          l.discountAllocations[0]?.title,
          l.discountAllocations[0]?.discountedAmount.amount,
        ])
        .sort((a: string[], b: string[]) => Number(b[0]) - Number(a[0]));
      assert.deepEqual(lineAmounts, [
        ["20.0", "16.0", "CartAutomaticDiscountAllocation", "20% OFF PRODUCT", "4.0"],
        ["10.0", "8.0", "CartAutomaticDiscountAllocation", "20% OFF PRODUCT", "2.0"],
      ]);

      // Storefront cart query returns the same discounted amounts and applications.
      const reread = await cartRead(cart.id);
      assert.deepEqual(reread.cost, cart.cost);
      assert.deepEqual(reread.discountApplications, cart.discountApplications);
      assert.deepEqual(
        reread.lines.nodes.map((l: Json) => l.discountAllocations),
        cart.lines.nodes.map((l: Json) => l.discountAllocations),
      );

      // Start checkout and verify Stripe coupon and checkout totals.
      const started = await startCheckoutFromCart(cart.checkoutUrl);
      assert.equal(started.checkout.subtotalMinor, 3000n);
      assert.equal(started.checkout.discountMinor, 600n);
      assert.equal(started.checkout.shippingMinor, 500n);
      assert.equal(started.checkout.totalMinor, 2900n);
      assert.equal(stripe.coupons.length, 1);
      assert.equal(stripe.coupons[0].amount_off, 600);
      assert.equal(stripe.coupons[0].currency, "cad");
      assert.equal(started.session.params.discounts?.[0]?.coupon, stripe.coupons[0].id);

      // Deliver checkout.session.completed -> verify paid order, cm__order_discounts, and invariants.
      const { order, discounts } = await completeCheckout(started);
      assert.equal(order.financialStatus, "paid");
      assert.equal(order.holdReason, null);
      assert.equal(order.subtotalMinor, 3000n);
      assert.equal(order.discountMinor, 600n);
      assert.equal(order.shippingMinor, 500n);
      assert.equal(order.totalMinor, 2900n);
      assert.deepEqual(
        discounts.map((d) => ({
          code: d.code,
          discountCodeId: d.discountCodeId,
          kind: d.kind,
          percentOff: d.percentOff,
          amountMinor: d.amountMinor,
        })),
        [
          {
            code: "20% OFF PRODUCT",
            discountCodeId: null,
            kind: "percentage",
            percentOff: "20.00",
            amountMinor: 600n,
          },
        ],
      );

      await assertZeroInvariants();

      // Verify run logs via Admin API.
      const runsRes = await adminCall("GET", `/functions/${fn.id}/runs`, staffKey);
      assert.equal(runsRes.status, 200);
      assert.ok(runsRes.json.runs.length >= 3, "cartCreate, cart query, and checkout start all log runs");
      const latest = runsRes.json.runs[0];
      assert.equal(latest.status, "success");
      assert.equal(latest.errorCode, null);
      assert.ok(latest.fuelUsed > 0, `expected fuelUsed > 0, got ${latest.fuelUsed}`);
      assert.ok(latest.memoryBytes > 0, `expected memoryBytes > 0, got ${latest.memoryBytes}`);
      assert.match(latest.logs, /discount-function:/);
      assert.ok(latest.inputJson && typeof latest.inputJson === "object");
      assert.ok(latest.outputJson && Array.isArray(latest.outputJson.operations));
      assert.ok(latest.outputJson.operations[0].productDiscountsAdd);
    });

    test("order discount target (orderDiscountsAdd): subtotal stays pre-order-discount, total deducts 15%, paid order and invariants pass", async () => {
      await installAndEnable({
        handle: "rust-order-15",
        title: "Rust 15% Order",
        discountClasses: ["ORDER"],
        configuration: { orderPercentage: 15, orderMessage: "15% OFF ORDER", minSubtotal: 10 },
      });

      const created = await cartCreate({
        lines: [{ merchandiseId: shop.A.gid, quantity: 1 }], // $20.00 >= $10 minSubtotal -> 15% off = $3.00
      });
      const cart = created.cart;
      assert.deepEqual(cart.cost.subtotalAmount, { amount: "20.0", currencyCode: "CAD" });
      assert.deepEqual(cart.cost.totalAmount, { amount: "17.0", currencyCode: "CAD" });
      assert.equal(cart.discountApplications.length, 1);
      assert.equal(cart.discountApplications[0].__typename, "CartAutomaticDiscountApplication");
      assert.equal(cart.discountApplications[0].title, "15% OFF ORDER");
      assert.equal(cart.discountApplications[0].allocationMethod, "ACROSS");
      assert.deepEqual(cart.lines.nodes[0].discountAllocations, [], "order discount is not line-level");
      assert.equal(cart.lines.nodes[0].allDiscountAllocations[0].discountedAmount.amount, "3.0");

      const started = await startCheckoutFromCart(cart.checkoutUrl);
      assert.equal(started.checkout.subtotalMinor, 2000n);
      assert.equal(started.checkout.discountMinor, 300n);
      assert.equal(started.checkout.totalMinor, 2200n); // 2000 - 300 + 500 shipping

      const { order, discounts } = await completeCheckout(started);
      assert.equal(order.financialStatus, "paid");
      assert.equal(order.holdReason, null);
      assert.equal(order.discountMinor, 300n);
      assert.equal(order.totalMinor, 2200n);
      assert.deepEqual(
        discounts.map((d) => [d.code, d.discountCodeId, d.amountMinor]),
        [["15% OFF ORDER", null, 300n]],
      );

      await assertZeroInvariants();
    });

    test("combined PRODUCT + ORDER targets in one function: product applies first, order applies to remaining subtotal", async () => {
      await installAndEnable({
        handle: "rust-combined-prod-order",
        title: "Rust Product + Order",
        discountClasses: ["PRODUCT", "ORDER"],
        configuration: {
          productPercentage: 20,
          productMessage: "20% ITEM",
          orderPercentage: 10,
          orderMessage: "10% ORDER",
        },
      });

      const created = await cartCreate({
        lines: [
          { merchandiseId: shop.A.gid, quantity: 1 }, // $20.00
          { merchandiseId: shop.B.gid, quantity: 1 }, // $10.00
        ],
      });
      // Subtotal $30.00 -> 20% product = $6.00 off -> post-product subtotal $24.00
      // -> 10% order on $24.00 = $2.40 off -> total $21.60 (total discount $8.40 = 840 minor)
      const cart = created.cart;
      assert.deepEqual(cart.cost.subtotalAmount, { amount: "24.0", currencyCode: "CAD" });
      assert.deepEqual(cart.cost.totalAmount, { amount: "21.6", currencyCode: "CAD" });
      assert.deepEqual(
        cart.discountApplications.map((a: Json) => [a.title, a.totalAllocatedAmount.amount]),
        [
          ["20% ITEM", "6.0"],
          ["10% ORDER", "2.4"],
        ],
      );

      const started = await startCheckoutFromCart(cart.checkoutUrl);
      assert.equal(started.checkout.subtotalMinor, 3000n);
      assert.equal(started.checkout.discountMinor, 840n);
      assert.equal(started.checkout.totalMinor, 2660n); // 3000 - 840 + 500 shipping

      const { order, discounts } = await completeCheckout(started);
      assert.equal(order.financialStatus, "paid");
      assert.equal(order.holdReason, null);
      assert.equal(order.discountMinor, 840n);
      assert.equal(order.totalMinor, 2660n);
      assert.deepEqual(
        discounts.map((d) => [d.code, d.discountCodeId, d.amountMinor]),
        [
          ["10% ORDER", null, 240n],
          ["20% ITEM", null, 600n],
        ],
      );

      await assertZeroInvariants();
    });
  });

  describe("3. Shopify combination rules with built-in discounts through cart and checkout", () => {
    const seedUsdMarket = async () => {
      const marketId = randomUUIDv7();
      await t.db.insert(markets).values({ orgId: shop.orgId, id: marketId, legacyId: 1n, handle: "us", name: "United States", currency: "USD" });
      await t.db.insert(marketCountries).values({ orgId: shop.orgId, country: "US", marketId });
      await t.db.insert(exchangeRates).values({ orgId: shop.orgId, id: randomUUIDv7(), baseCurrency: "CAD", quoteCurrency: "USD", rate: "0.75", source: "test", fetchedAt: new Date() });
    };

    test("a market cart passes its exchange rate to a Wasm discount function", async () => {
      await seedUsdMarket();
      const fn = await installAndEnable({ inputQuery: SAMPLE_QUERY.replace("{", "{ presentmentCurrencyRate") });
      const created = await cartCreate({
        lines: [{ merchandiseId: shop.A.gid, quantity: 1 }],
        buyerIdentity: { countryCode: "US" },
      });
      assert.deepEqual(created.cart.cost.totalAmount, { amount: "13.5", currencyCode: "USD" });
      const runs = (await adminCall("GET", `/functions/${fn.id}/runs`, staffKey)).json.runs;
      assert.equal(runs[0].status, "success");
      assert.equal(runs[0].inputJson.presentmentCurrencyRate, "0.75");
    });

    test("a market cart and agent checkout combine the same converted code and function discounts", async () => {
      await seedUsdMarket();
      await installAndEnable({
        combinesWith: { productDiscounts: false, orderDiscounts: true, shippingDiscounts: false },
        configuration: { productFixedAmount: "1.50" },
      });
      const cart = await cartCreate({
        lines: [{ merchandiseId: shop.A.gid, quantity: 1 }],
        buyerIdentity: { countryCode: "US" },
        discountCodes: ["FIVEOFF"],
      });
      const read = await cartRead(cart.cart.id);
      const acp = async (path: string, body: unknown, idempotencyKey: string) => {
        const res = await app.request(path, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${storefrontToken}`, "API-Version": "2026-04-17", "ACP-Agent-Profile": ACP_PROFILE,
            "Content-Type": "application/json", "Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify(body),
        });
        return { status: res.status, json: await res.json() as Json };
      };
      const sessions = "/api/acp/checkout_sessions";
      const created = await acp(sessions, {
        line_items: [{ id: shop.A.gid, quantity: 1 }],
        buyer: { email: "market-buyer@example.com" },
        fulfillment_details: { name: "Ada Lovelace", address: { ...ACP_ADDRESS, city: "Buffalo", state: "NY", country: "US", postal_code: "14201" } },
        discounts: { codes: ["FIVEOFF"] },
      }, "market-function-create");
      assert.equal(created.status, 201, created.json.code);
      const done = await acp(`${sessions}/${created.json.id}/complete`, {
        payment_data: { handler_id: "card_tokenized", instrument: { type: "card", credential: { type: "spt", token: "spt_test_market_function" } } },
      }, "market-function-complete");
      assert.equal(done.json.status, "completed", done.json.messages?.map((message: Json) => message.code).join(", "));

      // USD 15.00 - USD 1.50 function output - USD 3.75 converted code + USD 3.75 shipping.
      assert.deepEqual(cart.cart.cost.totalAmount, { amount: "9.75", currencyCode: "USD" });
      assert.deepEqual(read.cost.totalAmount, cart.cart.cost.totalAmount);
      assert.equal(created.json.totals.find((total: Json) => total.type === "total").amount, 1350);
      assert.equal(stripe.paymentIntentCalls.at(-1)?.params.amount, 1350);
      assert.equal(stripe.paymentIntentCalls.at(-1)?.params.currency, "usd");
    });

    test("mutual stacking: function (PRODUCT, combinesWith order) + built-in order code (SAVE10) both apply", async () => {
      await installAndEnable({
        handle: "rust-stack-with-order",
        title: "Stackable 20% Product",
        discountClasses: ["PRODUCT"],
        combinesWith: { productDiscounts: false, orderDiscounts: true, shippingDiscounts: false },
        configuration: { productPercentage: 20, productMessage: "20% STACKABLE" },
      });

      // SAVE10 (seeded by seedShop): order discount, 10% off, combinesWithProduct = true.
      const created = await cartCreate({
        lines: [{ merchandiseId: shop.A.gid, quantity: 1 }], // $20.00
        discountCodes: ["SAVE10"],
      });
      // Product 20% off $20.00 = $4.00 -> post-product subtotal $16.00
      // Order 10% off $16.00 = $1.60 -> total $14.40 (total discount $5.60 = 560 minor)
      assert.deepEqual(created.warnings, []);
      assert.deepEqual(created.cart.discountCodes, [{ code: "SAVE10", applicable: true }]);
      assert.deepEqual(created.cart.cost.subtotalAmount, { amount: "16.0", currencyCode: "CAD" });
      assert.deepEqual(created.cart.cost.totalAmount, { amount: "14.4", currencyCode: "CAD" });

      const started = await startCheckoutFromCart(created.cart.checkoutUrl);
      assert.equal(started.checkout.discountMinor, 560n);
      assert.equal(started.checkout.totalMinor, 1940n); // 2000 - 560 + 500 shipping
      assert.deepEqual(started.checkout.discountCodes, ["SAVE10"]);
      assert.equal(await usedCount(t.db, shop.orgId, "SAVE10"), 1);

      const { order, discounts } = await completeCheckout(started);
      assert.equal(order.financialStatus, "paid");
      assert.equal(order.holdReason, null);
      assert.equal(order.discountMinor, 560n);
      assert.equal(order.totalMinor, 1940n);
      assert.equal(discounts.length, 2);
      const fnRow = discounts.find((d) => d.discountCodeId === null);
      const codeRow = discounts.find((d) => d.discountCodeId !== null);
      assert.ok(fnRow && codeRow);
      assert.equal(fnRow.code, "20% STACKABLE");
      assert.equal(fnRow.amountMinor, 400n);
      assert.equal(codeRow.code, "SAVE10");
      assert.equal(codeRow.amountMinor, 160n);

      await assertZeroInvariants();
    });

    test("conflict (function beats code): function 25% disallows order -> SAVE10 rejected with DISCOUNT_CODE_NOT_HONOURED and unused", async () => {
      await installAndEnable({
        handle: "rust-conflict-wins",
        title: "Non-combining 25% Product",
        discountClasses: ["PRODUCT"],
        combinesWith: { productDiscounts: false, orderDiscounts: false, shippingDiscounts: false },
        configuration: { productPercentage: 25, productMessage: "25% EXCLUSIVE" },
      });

      const created = await cartCreate({
        lines: [{ merchandiseId: shop.A.gid, quantity: 1 }], // $20.00 -> 25% = $5.00 vs SAVE10 10% = $2.00
        discountCodes: ["SAVE10"],
      });
      assert.deepEqual(created.cart.cost.subtotalAmount, { amount: "15.0", currencyCode: "CAD" });
      assert.deepEqual(created.cart.cost.totalAmount, { amount: "15.0", currencyCode: "CAD" });
      assert.deepEqual(created.cart.discountCodes, [{ code: "SAVE10", applicable: false }]);
      assert.ok(
        created.warnings.some((w: Json) => w.code === "DISCOUNT_CODE_NOT_HONOURED"),
        `expected DISCOUNT_CODE_NOT_HONOURED warning, got ${JSON.stringify(created.warnings)}`,
      );

      const started = await startCheckoutFromCart(created.cart.checkoutUrl);
      assert.equal(started.checkout.discountMinor, 500n);
      assert.equal(started.checkout.totalMinor, 2000n); // 2000 - 500 + 500 shipping
      assert.deepEqual(started.checkout.discountCodes, []);
      assert.equal(await usedCount(t.db, shop.orgId, "SAVE10"), 0);

      const { order, discounts } = await completeCheckout(started);
      assert.equal(order.financialStatus, "paid");
      assert.equal(order.discountMinor, 500n);
      assert.deepEqual(
        discounts.map((d) => [d.code, d.discountCodeId, d.amountMinor]),
        [["25% EXCLUSIVE", null, 500n]],
      );

      await assertZeroInvariants();
    });

    test("conflict (code beats function, one-sided combinesWith): BIG30 disallows product -> BIG30 wins and function is skipped", async () => {
      const [big30] = await t.db
        .insert(discountCodes)
        .values({
          orgId: shop.orgId,
          id: randomUUIDv7(),
          code: "BIG30",
          kind: "percentage",
          class: "order",
          percentOff: "30.00",
          combinesWithProduct: false,
          combinesWithOrder: false,
          combinesWithShipping: false,
        })
        .returning();

      await installAndEnable({
        handle: "rust-loses-to-big30",
        title: "5% Product",
        discountClasses: ["PRODUCT"],
        combinesWith: { productDiscounts: false, orderDiscounts: true, shippingDiscounts: false },
        configuration: { productPercentage: 5, productMessage: "5% FN" },
      });

      const created = await cartCreate({
        lines: [{ merchandiseId: shop.A.gid, quantity: 1 }], // $20.00 -> BIG30 $6.00 > 5% $1.00
        discountCodes: ["BIG30"],
      });
      assert.deepEqual(created.warnings, []);
      assert.deepEqual(created.cart.discountCodes, [{ code: "BIG30", applicable: true }]);
      assert.deepEqual(created.cart.cost.subtotalAmount, { amount: "20.0", currencyCode: "CAD" });
      assert.deepEqual(created.cart.cost.totalAmount, { amount: "14.0", currencyCode: "CAD" });
      assert.equal(created.cart.discountApplications.length, 1);
      assert.equal(created.cart.discountApplications[0].__typename, "CartCodeDiscountApplication");
      assert.equal(created.cart.discountApplications[0].code, "BIG30");

      const started = await startCheckoutFromCart(created.cart.checkoutUrl);
      assert.equal(started.checkout.discountMinor, 600n);
      assert.equal(started.checkout.totalMinor, 1900n); // 2000 - 600 + 500 shipping
      assert.deepEqual(started.checkout.discountCodes, ["BIG30"]);
      assert.equal(await usedCount(t.db, shop.orgId, "BIG30"), 1);

      const { order, discounts } = await completeCheckout(started);
      assert.equal(order.financialStatus, "paid");
      assert.equal(order.discountMinor, 600n);
      assert.deepEqual(
        discounts.map((d) => [d.code, d.discountCodeId, d.amountMinor]),
        [["BIG30", big30.id, 600n]],
      );

      await assertZeroInvariants();
    });
  });

  describe("4. Limit-breach, bad-output, and fault isolation through real checkout and run logs", () => {
    test("infinite-loop Wasm hits INSTRUCTION_LIMIT_EXCEEDED while checkout succeeds undiscounted", async () => {
      const fn = await installAndEnable({
        handle: "infinite-loop",
        title: "Infinite Loop",
        inputQuery: MINIMAL_QUERY,
        wasmBase64: Buffer.from(infiniteLoopWasm()).toString("base64"),
        wasmSha256: undefined,
      });

      const started = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
      assert.equal(started.checkout.discountMinor, 0n);
      assert.equal(started.checkout.totalMinor, 2500n);
      await completeCheckout(started);

      const runs = (await adminCall("GET", `/functions/${fn.id}/runs`, staffKey)).json.runs;
      assert.ok(runs.length >= 1);
      assert.equal(runs[0].status, "failure");
      assert.equal(runs[0].errorCode, "INSTRUCTION_LIMIT_EXCEEDED");

      await assertZeroInvariants();
    });

    test("memory-hog Wasm (memory.grow(200)) hits MEMORY_LIMIT_EXCEEDED while checkout succeeds undiscounted", async () => {
      const fn = await installAndEnable({
        handle: "memory-hog",
        title: "Memory Hog",
        inputQuery: MINIMAL_QUERY,
        wasmBase64: Buffer.from(memoryHogWasm()).toString("base64"),
        wasmSha256: undefined,
      });

      const started = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
      assert.equal(started.checkout.discountMinor, 0n);
      assert.equal(started.checkout.totalMinor, 2500n);
      await completeCheckout(started);

      const runs = (await adminCall("GET", `/functions/${fn.id}/runs`, staffKey)).json.runs;
      assert.ok(runs.length >= 1);
      assert.equal(runs[0].status, "failure");
      assert.equal(runs[0].errorCode, "MEMORY_LIMIT_EXCEEDED");

      await assertZeroInvariants();
    });

    test("bad-output Wasm modules (invalid JSON, percentage 150, wrong discount class) log INVALID_OUTPUT and never fail checkout", async () => {
      const cases = [
        {
          handle: "bad-json",
          discountClasses: ["PRODUCT"],
          stdout: "not-json",
        },
        {
          handle: "bad-percentage",
          discountClasses: ["ORDER"],
          stdout: JSON.stringify({
            operations: [
              {
                orderDiscountsAdd: {
                  selectionStrategy: "FIRST",
                  candidates: [
                    {
                      message: "TOO HIGH",
                      targets: [{ orderSubtotal: { excludedCartLineIds: [] } }],
                      value: { percentage: { value: 150 } },
                    },
                  ],
                },
              },
            ],
          }),
        },
        {
          handle: "wrong-class",
          discountClasses: ["PRODUCT"],
          stdout: JSON.stringify({
            operations: [
              {
                orderDiscountsAdd: {
                  selectionStrategy: "FIRST",
                  candidates: [
                    {
                      message: "DISALLOWED CLASS",
                      targets: [{ orderSubtotal: { excludedCartLineIds: [] } }],
                      value: { percentage: { value: 10 } },
                    },
                  ],
                },
              },
            ],
          }),
        },
      ];

      for (const c of cases) {
        const fn = await installAndEnable({
          handle: c.handle,
          title: c.handle,
          inputQuery: MINIMAL_QUERY,
          wasmBase64: Buffer.from(staticOutputWasm(c.stdout)).toString("base64"),
          wasmSha256: undefined,
          discountClasses: c.discountClasses,
        });

        const started = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
        assert.equal(started.checkout.discountMinor, 0n, c.handle);
        assert.equal(started.checkout.totalMinor, 1500n, c.handle);
        await completeCheckout(started);

        const runs = (await adminCall("GET", `/functions/${fn.id}/runs`, staffKey)).json.runs;
        assert.ok(runs.length >= 1, c.handle);
        assert.equal(runs[0].status, "failure", c.handle);
        assert.equal(runs[0].errorCode, "INVALID_OUTPUT", c.handle);

        // Disable before next sub-case so each runs in isolation.
        const disabled = await adminCall("POST", `/functions/${fn.id}/disable`, agentKey, {
          expectedVersion: fn.version,
        });
        assert.equal(disabled.status, 200);
      }

      await assertZeroInvariants();
    });

    test("fault isolation: broken functions are skipped and logged as failure while healthy Rust function still discounts checkout", async () => {
      const looper = await installAndEnable({
        handle: "broken-loop",
        title: "Broken Loop",
        inputQuery: MINIMAL_QUERY,
        wasmBase64: Buffer.from(infiniteLoopWasm()).toString("base64"),
        wasmSha256: undefined,
      });
      const badJson = await installAndEnable({
        handle: "broken-json",
        title: "Broken JSON",
        inputQuery: MINIMAL_QUERY,
        wasmBase64: Buffer.from(staticOutputWasm("not-json")).toString("base64"),
        wasmSha256: undefined,
      });
      const healthy = await installAndEnable({
        handle: "healthy-rust",
        title: "Healthy Rust 20%",
        discountClasses: ["PRODUCT"],
        configuration: { productPercentage: 20, productMessage: "20% HEALTHY" },
      });

      const started = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
      assert.equal(started.checkout.discountMinor, 400n);
      assert.equal(started.checkout.totalMinor, 2100n); // 2000 - 400 + 500 shipping

      const { order, discounts } = await completeCheckout(started);
      assert.equal(order.financialStatus, "paid");
      assert.equal(order.holdReason, null);
      assert.equal(order.discountMinor, 400n);
      assert.deepEqual(
        discounts.map((d) => [d.code, d.discountCodeId, d.amountMinor]),
        [["20% HEALTHY", null, 400n]],
      );

      const looperRuns = (await adminCall("GET", `/functions/${looper.id}/runs`, staffKey)).json.runs;
      assert.equal(looperRuns[0].status, "failure");
      assert.equal(looperRuns[0].errorCode, "INSTRUCTION_LIMIT_EXCEEDED");

      const badJsonRuns = (await adminCall("GET", `/functions/${badJson.id}/runs`, staffKey)).json.runs;
      assert.equal(badJsonRuns[0].status, "failure");
      assert.equal(badJsonRuns[0].errorCode, "INVALID_OUTPUT");

      const healthyRuns = (await adminCall("GET", `/functions/${healthy.id}/runs`, staffKey)).json.runs;
      assert.equal(healthyRuns[0].status, "success");
      assert.ok(healthyRuns[0].fuelUsed > 0);
      assert.match(healthyRuns[0].logs, /discount-function:/);

      await assertZeroInvariants();
    });
  });

  describe("5. Multi-shop isolation", () => {
    test("function installed in Shop A is invisible to Shop B admin keys, carts, checkouts, and run logs", async () => {
      const shopBEnv = await setupShop(5);
      const shopB = shopBEnv.shop;

      // Install and enable the Rust discount function ONLY in Shop A.
      const fnA = await installAndEnable({
        handle: "shop-a-only-fn",
        title: "Shop A 20% Off",
        discountClasses: ["PRODUCT"],
        configuration: { productPercentage: 20, productMessage: "SHOP A 20%" },
      });

      // Shop B's admin key cannot access Shop A's org routes (401).
      assert.equal((await adminCall("GET", `/functions/${fnA.id}`, shopBEnv.staffKey, undefined, shop.orgId)).status, 401);
      assert.equal(
        (await adminCall("POST", `/functions/${fnA.id}/disable`, shopBEnv.staffKey, { expectedVersion: 2 }, shop.orgId)).status,
        401,
      );
      assert.equal(
        (await adminCall("GET", `/functions/${fnA.id}/runs`, shopBEnv.staffKey, undefined, shop.orgId)).status,
        401,
      );

      // Shop B's admin key querying Shop B's own org cannot see or mutate Shop A's function ID (404 / empty list).
      const bList = await adminCall("GET", "/functions", shopBEnv.agentKey, undefined, shopB.orgId);
      assert.equal(bList.status, 200);
      assert.deepEqual(bList.json.functions, []);
      assert.equal((await adminCall("GET", `/functions/${fnA.id}`, shopBEnv.agentKey, undefined, shopB.orgId)).status, 404);
      assert.equal(
        (await adminCall("POST", `/functions/${fnA.id}/enable`, shopBEnv.agentKey, { expectedVersion: 2 }, shopB.orgId)).status,
        404,
      );
      assert.equal(
        (await adminCall("GET", `/functions/${fnA.id}/runs`, shopBEnv.agentKey, undefined, shopB.orgId)).status,
        404,
      );

      // Shop A's cart receives the 20% discount.
      const cartA = await cartCreate({ lines: [{ merchandiseId: shop.A.gid, quantity: 1 }] }, storefrontToken);
      assert.deepEqual(cartA.cart.cost.subtotalAmount, { amount: "16.0", currencyCode: "CAD" });

      // Shop B's cart and checkout receive NO discount and record NO function runs.
      const cartB = await cartCreate({ lines: [{ merchandiseId: shopB.A.gid, quantity: 1 }] }, shopBEnv.storefrontToken);
      assert.deepEqual(cartB.cart.cost.subtotalAmount, { amount: "20.0", currencyCode: "CAD" });
      assert.deepEqual(cartB.cart.cost.totalAmount, { amount: "20.0", currencyCode: "CAD" });
      assert.deepEqual(cartB.cart.discountApplications, []);

      const startedB = await startCheckoutFromCart(cartB.cart.checkoutUrl, shopB);
      assert.equal(startedB.checkout.discountMinor, 0n);
      assert.equal(startedB.checkout.totalMinor, 2500n);
      const { order: orderB, discounts: discountsB } = await completeCheckout(startedB, shopB);
      assert.equal(orderB.financialStatus, "paid");
      assert.equal(orderB.discountMinor, 0n);
      assert.deepEqual(discountsB, []);

      const shopBRuns = await t.db.select().from(functionRuns).where(eq(functionRuns.orgId, shopB.orgId));
      assert.deepEqual(shopBRuns, []);

      await assertZeroInvariants();
    });
  });

  describe("6. Live DB tags, collection GIDs, and oversized fixedAmount fault isolation", () => {
    test("passes DB product tags and Storefront Collection GIDs into function GraphQL input and rejects oversized fixedAmount without failing checkout", async () => {
      const [prod] = await t.db.select({ id: products.id }).from(products).where(eq(products.orgId, shop.orgId));
      await t.db
        .update(products)
        .set({ tags: ["vip", "summer"] })
        .where(and(eq(products.orgId, shop.orgId), eq(products.id, prod.id)));
      const [col] = await t.db
        .insert(collections)
        .values({ orgId: shop.orgId, id: randomUUIDv7(), legacyId: 9001n, handle: "summer-col", title: "Summer" })
        .returning();
      await t.db.insert(collectionProducts).values({ orgId: shop.orgId, collectionId: col.id, productId: prod.id, position: 0 });

      const tagColQuery = `
        query RunInput {
          cart {
            lines {
              merchandise {
                ... on ProductVariant {
                  product {
                    hasAnyTag(tags: ["VIP"])
                    inCollection(id: "gid://shopify/Collection/9001")
                    wrongType: inCollection(id: "gid://shopify/Product/9001")
                  }
                }
              }
            }
          }
        }
      `;
      const hugeFixedWasm = staticOutputWasm(
        JSON.stringify({
          operations: [
            {
              orderDiscountsAdd: {
                selectionStrategy: "FIRST",
                candidates: [
                  {
                    targets: [{ orderSubtotal: { excludedCartLineIds: [] } }],
                    value: { fixedAmount: { amount: "99999999999999999999.00" } },
                  },
                ],
              },
            },
          ],
        }),
      );
      const fn = await installAndEnable({
        handle: "tags-col-and-huge-fixed",
        title: "Tags/Col + Oversized Fixed",
        discountClasses: ["ORDER"],
        inputQuery: tagColQuery,
        wasmBase64: Buffer.from(hugeFixedWasm).toString("base64"),
        wasmSha256: undefined,
      });

      const started = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
      assert.equal(started.checkout.discountMinor, 0n, "oversized fixedAmount is skipped cleanly");
      assert.equal(started.checkout.totalMinor, 2500n);

      const runs = (await adminCall("GET", `/functions/${fn.id}/runs`, staffKey)).json.runs;
      assert.ok(runs.length >= 1);
      assert.equal(runs[0].status, "failure");
      assert.equal(runs[0].errorCode, "INVALID_OUTPUT");
      assert.deepEqual(runs[0].inputJson.cart.lines[0].merchandise.product, {
        hasAnyTag: true,
        inCollection: true,
        wrongType: false,
      });

      await assertZeroInvariants();
    });
  });
});
