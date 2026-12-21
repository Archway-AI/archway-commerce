// Error hygiene and structured logs against a real Postgres and the real app (createApp): what a client may see of a
// failure, what the log must hold, and what it must never hold.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, beforeEach, afterEach, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { GraphQLError, buildSchema, graphql } from "graphql";
import { FakeStripe, beginCheckout, deliver, fakeDeps, newCart, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { customers, outbox, shops } from "../db/schema.ts";
import { createApp } from "../server.ts";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { deliverOutbox, outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { requestIdFrom, safeGraphqlResult } from "./http.ts";
import { logger, maskEmail, setLogSink } from "./log.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { seedKey, testKey } from "../governance/test-support.ts";

const ADMIN_TOKEN = testKey("hygiene-admin-token-for-tests");
const STOREFRONT_TOKEN = "hygiene-storefront-token";
const SHOPPER = "Shopper@Example.com";
type Json = Record<string, any>;

describe("error hygiene and structured logs", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: Awaited<ReturnType<typeof createApp>>;
  let lines: Json[];
  let restore: () => void;

  const post = (query: string, variables: Json = {}, headers: Record<string, string> = {}) =>
    app.request("/api/2026-10/graphql.json", { method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": STOREFRONT_TOKEN, ...headers }, body: JSON.stringify({ query, variables }) });
  const admin = (path: string, headers: Record<string, string> = { authorization: `Bearer ${ADMIN_TOKEN}` }) => app.request(`/admin/v1/orgs/${shop.orgId}${path}`, { headers });
  const logged = (event: string) => lines.filter((l) => l.event === event);
  /** Renames a table so any query against it fails inside Postgres, runs `run`, and puts it back. */
  const withoutTable = async <T>(table: string, run: () => Promise<T> | T) => {
    await t.pool.query(`alter table base.${table} rename to ${table}_gone`);
    try { return await run(); } finally { await t.pool.query(`alter table base.${table}_gone rename to ${table}`); }
  };

  before(async () => {
    t = await testDatabase("hyg");
    shop = await seedShop(t.db);
    await seedKey(t.db, shop.orgId, ADMIN_TOKEN);
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(STOREFRONT_TOKEN).digest("hex") }).where(eq(shops.orgId, shop.orgId));
    stripe = new FakeStripe();
    app = await createApp(t.db, fakeDeps(stripe), { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}) });
  });
  after(async () => { await t.drop(); });
  beforeEach(() => { lines = []; restore = setLogSink((line) => lines.push(JSON.parse(line))); });
  afterEach(() => restore());

  describe("request ids", () => {
    test("every response carries x-request-id: the caller's when it is plain, a new one otherwise", async () => {
      const kept = await app.request("/health", { headers: { "x-request-id": "trace-123.abc" } });
      assert.equal(kept.headers.get("x-request-id"), "trace-123.abc");
      const made = await app.request("/health");
      assert.match(made.headers.get("x-request-id")!, /^[0-9a-f-]{36}$/);
      for (const hostile of ["bad id with spaces", "x".repeat(200), 'a"}\n{"level":"error"']) {
        assert.match(requestIdFrom(hostile), /^[0-9a-f-]{36}$/, "a caller's id that could shape a log line is replaced");
      }
      const refused = await admin("/orders", {});
      assert.equal(refused.status, 401);
      assert.ok(refused.headers.get("x-request-id"));
      assert.equal(logged("http.request").at(-1)!.requestId, refused.headers.get("x-request-id"));
    });

    test("recovery request and error logs redact the session reference", async () => {
      const session = "cs_test_logOnlyReference";
      const route = (ref: string) => `/admin/v1/orgs/${shop.orgId}/checkouts/${ref}/recover`;
      const request = (ref: string) => app.request(route(ref), { method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
      assert.equal((await request(session)).status, 404);
      await withoutTable("cm__checkouts", async () => {
        assert.equal((await request("%63s_test_logOnlyReference")).status, 500);
      });
      const records = [...logged("http.request"), ...logged("http.error")];
      assert.equal(records.length, 3);
      for (const record of records) assert.equal(record.path, route("[redacted]"));
    });

    test("a provider read failure logs the recovery error without disclosing its session", async (t) => {
      const checkout = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      t.mock.method(stripe, "retrieveSession", async (id: string) => { throw new Error(`unavailable session ${id}`); });
      lines = [];
      const response = await app.request(`/admin/v1/orgs/${shop.orgId}/checkouts/${checkout.sessionId}/recover`,
        { method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
      assert.equal(response.status, 502);
      assert.match(logged("recover.stripe_read_failed")[0].error.message, /unavailable session/);
      assert.equal(JSON.stringify(lines).includes(checkout.sessionId), false);
    });

    test("an HTTP route's JSON error body is {error, requestId, userErrors}", async () => {
      const refused = await admin("/orders", {});
      assert.deepEqual(Object.keys(await refused.json()).sort(), ["error", "requestId", "userErrors"]);
      const missing = await admin("/orders/9999");
      const body = await missing.json() as Json;
      assert.equal(missing.status, 404);
      assert.equal(body.requestId, missing.headers.get("x-request-id"));
      assert.equal(body.userErrors[0].code, "NOT_FOUND");
    });
  });

  describe("a forced database error", () => {
    test("an HTTP route answers {error, requestId} with no database text, and the log holds the real message and stack", async () => {
      const res = await withoutTable("cm__orders", () => admin("/orders"));
      assert.equal(res.status, 500);
      const text = await res.text();
      const body = JSON.parse(text) as Json;
      assert.deepEqual(Object.keys(body).sort(), ["error", "requestId"]);
      assert.equal(body.error, "Internal error");
      assert.doesNotMatch(text, /relation|cm__orders|select|from|does not exist|base\.|sql|postgres|at \S+ \(/i);
      assert.equal(res.headers.get("x-request-id"), body.requestId);

      const [error] = logged("http.error");
      assert.equal(error.requestId, body.requestId);
      assert.equal(error.orgId, shop.orgId);
      assert.match(error.error.cause.message, /relation "base\.cm__orders" does not exist/);
      assert.equal(error.error.cause.code, "42P01");
      assert.match(error.error.stack, /\n\s+at /);
      assert.equal(error.level, "error");
      const [request] = logged("http.request");
      assert.deepEqual([request.status, request.requestId], [500, body.requestId]);
    });

    test("a GraphQL resolver failure becomes a generic message, a stable code and the request id; the log holds the cause", async () => {
      const res = await withoutTable("cm__products", () => post("{ products(first: 1) { nodes { id } } }"));
      const text = await res.text();
      const body = JSON.parse(text) as Json;
      assert.equal(body.errors.length, 1);
      assert.deepEqual(body.errors[0].extensions, { code: "INTERNAL_SERVER_ERROR", requestId: res.headers.get("x-request-id") });
      assert.equal(body.errors[0].message, "Internal error");
      assert.deepEqual(body.errors[0].path, ["products"]);
      assert.doesNotMatch(text, /relation|cm__products|select|does not exist|Failed query|params/i);
      const [error] = logged("graphql.error");
      assert.match(error.error.cause.message, /relation "base\.cm__products" does not exist/);
      assert.match(error.error.message, /params: \[omitted\]$/, "driver parameters are left out of the message");
      assert.equal(error.requestId, res.headers.get("x-request-id"));
      assert.equal(error.orgId, shop.orgId, "the org is known once the storefront token is read");
    });

    test("a failure before any handler runs (the token lookup) is also a generic body", async () => {
      const res = await withoutTable("cm__shops", () => post("{ shop { name } }"));
      const text = await res.text();
      assert.equal(res.status, 500);
      assert.deepEqual(JSON.parse(text).errors[0].extensions.code, "INTERNAL_SERVER_ERROR");
      assert.doesNotMatch(text, /relation|cm__shops|does not exist/i);
    });

    test("a browser sees a plain page with the reference, not JSON or a stack", async () => {
      const res = await withoutTable("cm__carts", () => app.request(`/checkout/abc?key=secretkey`, { headers: { accept: "text/html" } }));
      assert.equal(res.status, 500);
      const text = await res.text();
      assert.match(res.headers.get("content-type")!, /text\/html/);
      assert.ok(text.includes(res.headers.get("x-request-id")!));
      assert.doesNotMatch(text, /relation|cm__|does not exist|secretkey/i);
    });
  });

  describe("GraphQL error codes", () => {
    test("syntax and validation errors keep their message and gain a code; userErrors stay in the data", async () => {
      const syntax = await (await post("{ products(")).json() as Json;
      assert.equal(syntax.errors[0].extensions.code, "GRAPHQL_PARSE_FAILED");
      const invalid = await (await post("{ noSuchField }")).json() as Json;
      // An unknown field is worded and coded as Shopify does it (captured: conformance/events fixture 109); the other rules keep graphql-js's wording.
      assert.equal(invalid.errors[0].extensions.code, "undefinedField");
      assert.match(invalid.errors[0].message, /noSuchField/);
      const other = await (await post("{ shop @nope { name } }")).json() as Json;
      assert.equal(other.errors[0].extensions.code, "GRAPHQL_VALIDATION_FAILED");

      // A missing or mistyped variable answers in Shopify's words, with the value and the problems, not as an internal error (fixtures 110 and 111).
      const missing = await (await post("query($handle: String!) { product(handle: $handle) { id } }")).json() as Json;
      assert.equal(missing.errors[0].message, "Variable $handle of type String! was provided invalid value");
      assert.deepEqual(missing.errors[0].extensions, { value: null, problems: [{ path: [], explanation: "Expected value to not be null" }] });
      const typed = await (await post("query($first: Int!) { products(first: $first) { nodes { id } } }", { first: "many" })).json() as Json;
      assert.deepEqual(typed.errors[0].extensions, { value: "many", problems: [{ path: [], explanation: 'Could not coerce value "many" to Int' }] });

      const cart = await (await post(`mutation { cartCreate(input: { lines: [{ merchandiseId: "gid://shopify/ProductVariant/999999", quantity: 1 }] }) { cart { id } userErrors { field message code } } }`)).json() as Json;
      assert.equal(cart.errors, undefined);
      assert.ok(cart.data.cartCreate.userErrors.length > 0, "Shopify-style userErrors are kept");
    });

    test("an error a resolver throws on purpose keeps its message and gets a code", async () => {
      const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
      const body = await (await post(`query($id: ID!) { cart(id: $id) { lines(after: "bm9uZQ") { nodes { id } } } }`, { id: `gid://shopify/Cart/${cart.token}?key=${cart.key}` })).json() as Json;
      assert.equal(body.errors?.[0]?.message ?? JSON.stringify(body), "Invalid cart line cursor.");
      assert.equal(body.errors[0].extensions.code, "BAD_REQUEST");
    });

    test("safeGraphqlResult keeps a resolver's code, and hides anything that is not a GraphQLError with one", () => {
      const made = (original: Error) => new GraphQLError(original.message, { originalError: original, path: ["a"] });
      const { errors } = safeGraphqlResult({ errors: [made(new GraphQLError("Too many", { extensions: { code: "TOO_MANY" } })), made(new RangeError("Negative cart line price"))] });
      assert.deepEqual(errors!.map((e) => [e.message, e.extensions.code]), [["Too many", "TOO_MANY"], ["Internal error", "INTERNAL_SERVER_ERROR"]]);
    });

    test("a value graphql-js cannot serialize is not echoed to the client, and the server log has it", async () => {
      const schema = buildSchema("type Query { count: Int }");
      const result = await graphql({ schema, source: "{ count }", rootValue: { count: "stored-secret-value" } });
      assert.match(result.errors![0].message, /stored-secret-value/, "graphql-js itself would echo it");
      const body = JSON.stringify(safeGraphqlResult(result));
      assert.doesNotMatch(body, /stored-secret-value/);
      assert.match(body, /INTERNAL_SERVER_ERROR/);
      assert.match(JSON.stringify(logged("graphql.error")), /stored-secret-value/);
    });

    test("an unknown route answers {error, requestId} too", async () => {
      for (const path of ["/nope", `/admin/v1/orgs/${shop.orgId}/nope`]) {
        const res = await app.request(path, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
        assert.equal(res.status, 404);
        assert.deepEqual(await res.json(), {
          error: "not found", requestId: res.headers.get("x-request-id"),
          ...(path.startsWith("/admin/") ? { userErrors: [{ field: null, message: "not found", code: "NOT_FOUND" }] } : {}),
        });
      }
    });
  });

  describe("logs", () => {
    test("one line per request holds method, path without the query string, status, duration, request id and, when known, the org", async () => {
      const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
      const res = await app.request(`/checkout/${cart.token}?key=${cart.key}`, { headers: { authorization: "Bearer SHOPPER-SECRET", cookie: "session=abc" } });
      assert.equal(res.status, 200);
      const [line] = logged("http.request");
      assert.equal(line.method, "GET");
      assert.equal(line.path, `/checkout/${cart.token}`);
      assert.equal(line.status, 200);
      assert.equal(typeof line.durationMs, "number");
      assert.equal(line.requestId, res.headers.get("x-request-id"));
      assert.equal(lines.length, 1);

      await admin("/orders");
      assert.equal(logged("http.request").at(-1)!.orgId, shop.orgId);
      await post("{ shop { name } }");
      assert.equal(logged("http.request").at(-1)!.orgId, shop.orgId, "the GraphQL route learns the org from the storefront token");
    });

    test("a request, a webhook, an outbox delivery and an error leave no Authorization header, cart key, client secret, token or full email in the log", async () => {
      const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], [], SHOPPER);
      const secrets = ["Bearer SHOPPER-SECRET", cart.key, "pi_123_secret_ABCDEF", "SHOPPER-SECRET", ADMIN_TOKEN, STOREFRONT_TOKEN];
      await app.request(`/checkout/${cart.token}?key=${cart.key}&client_secret=pi_123_secret_ABCDEF`, { headers: { authorization: "Bearer SHOPPER-SECRET", cookie: "session=abc" } });
      await admin("/orders?limit=5");
      await admin("/orders", { authorization: `Bearer ${ADMIN_TOKEN}x` });
      await post("{ shop { name } }");
      await app.request("/admin/sign-in", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `token=${ADMIN_TOKEN}&next=/admin/orders` });

      // A webhook for a real checkout, with a shopper's email in the event.
      const c = await beginCheckout(app as never, shop, stripe, [{ variant: shop.B, quantity: 1 }], [], SHOPPER);
      const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), email: SHOPPER }));
      assert.equal((await deliver(app as never, shop.orgId, event)).status, 200);
      const webhook = logged("webhook.stripe");
      assert.deepEqual(webhook.map((l) => [l.eventId, l.type, l.outcome, l.orgId]), [[event.id, "checkout.session.completed", "processed", shop.orgId]]);

      // An outbox delivery: one failed attempt whose receiver echoed secrets, then one that works.
      await t.db.insert(outbox).values({ orgId: shop.orgId, id: "0192f8b6-0000-7000-8000-0000000000aa", topic: "products/update", payload: { id: 1 } });
      const config = { url: "https://store.test/hook", secret: "outbox-secret", shopDomain: "x.test" };
      const echo = async () => new Response(`bad request for ${SHOPPER} with Bearer SHOPPER-SECRET key=${cart.key}`, { status: 400 });
      assert.deepEqual(await deliverOutbox(t.db, config, { fetch: echo as typeof fetch, now: new Date(Date.now() + 1000) }), { claimed: 1, delivered: 0, failed: 1 });
      const ok = async () => new Response("ok");
      assert.equal((await deliverOutbox(t.db, config, { fetch: ok as typeof fetch, now: new Date(Date.now() + 7_200_000) })).delivered, 1);
      assert.deepEqual(logged("outbox.delivery").map((l) => [l.topic, l.outcome, l.attempt]), [["products/update", "failed", 1], ["products/update", "delivered", 2]]);
      assert.equal(logged("outbox.delivery")[0].error, "HTTP 400", "the receiver's response body stays out of logs");

      // An error whose own message carries the customer's email and the query parameters (Drizzle does this).
      await assert.rejects(t.db.insert(customers).values({ orgId: shop.orgId, id: "0192f8b6-0000-7000-8000-0000000000bb", legacyId: 1n, email: SHOPPER.toLowerCase() }).catch((e) => { logger.error("test.duplicate", e); throw e; }));
      const duplicate = logged("test.duplicate")[0];
      assert.match(duplicate.error.cause.message, /duplicate key value violates unique constraint/, "the real message is kept");
      assert.equal(duplicate.error.cause.code, "23505");

      const everything = lines.map((l) => JSON.stringify(l)).join("\n");
      for (const secret of secrets) assert.equal(everything.includes(secret), false, `the log holds ${secret}: ${lines.filter((l) => JSON.stringify(l).includes(secret)).map((l) => JSON.stringify(l)).join("|")}`);
      assert.doesNotMatch(everything, /shopper@example\.com/i, "no full email");
      assert.doesNotMatch(everything, /authorization/i, "no Authorization header");
      assert.doesNotMatch(everything, /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i, "no contactable email address appears in logs");
      assert.ok(lines.length > 8, "and the log is not simply empty");
    });

    test("fields named like secrets are replaced, and emails, tokens and card numbers inside text are cut out", () => {
      logger.info("sample", {
        authorization: "Bearer abc", headers: { Cookie: "a=b", "x-api-key": "k" }, cartKey: "ck", clientSecret: "cs", note: "mail ada@example.com and sk_test_abc123 now",
        card: "4242 4242 4242 4242", detail: "card 4242424242424242 paid; order 1000000000000001 ok", id: 1000000000000001n,
      });
      const [line] = lines;
      assert.equal(line.authorization, "[redacted]");
      assert.deepEqual(line.headers, { Cookie: "[redacted]", "x-api-key": "[redacted]" });
      assert.equal(line.cartKey, "[redacted]");
      assert.equal(line.clientSecret, "[redacted]");
      assert.equal(line.note, "mail a***@e***.com and [redacted] now");
      assert.equal(line.card, "[redacted]");
      assert.equal(line.detail, "card [redacted] paid; order 1000000000000001 ok");
      assert.equal(line.id, "1000000000000001");
      assert.equal(maskEmail("Shopper@Example.com"), "S***@E***.com");
    });
  });
});
