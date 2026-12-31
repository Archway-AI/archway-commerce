// Shopify 2026-10 bulk operations end to end (db/0894): bulkOperationRunQuery paged over products and their variants into Shopify's flat JSONL, staged uploads
// feeding bulkOperationRunMutation, cooperative cancellation with partial data, one active operation per app and type, own-to-app isolation, and the
// creator's scope and personal-data snapshot. Real app (createApp), Admin GraphQL, governance and PG18; the in-memory private storage.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { after, before, describe, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { createApp as createShopApp, installApp } from "../apps/store.ts";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { bulkOperations, customers, govRequests, products, variants } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { createKey } from "../governance/keys.ts";
import { runtimeFor } from "../governance/runtime.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { memoryStorage } from "../storage/memory.ts";
import type { MediaStoragePort } from "../storage/port.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { bulkResultUrl } from "./store.ts";
import { runBulkOperationsBatch } from "./worker.ts";

type Json = Record<string, any>;
const SIGNING = { secret: "bulk-operations-test-secret-not-a-real-one", publicUrl: "http://archway.test" };
const CRON = "bulk-operations-cron-secret-for-tests-0123";
const ERRORS = "userErrors { field message code }";
const OP_FIELDS = "id status errorCode type query objectCount rootObjectCount fileSize url partialDataUrl createdAt completedAt";
const RUN_QUERY = `mutation($q: String!) { bulkOperationRunQuery(query: $q, groupObjects: false) { bulkOperation { ${OP_FIELDS} } ${ERRORS} } }`;
const RUN_MUTATION = `mutation($m: String!, $p: String!) { bulkOperationRunMutation(mutation: $m, stagedUploadPath: $p) { bulkOperation { ${OP_FIELDS} } ${ERRORS} } }`;
const CANCEL = `mutation($id: ID!) { bulkOperationCancel(id: $id) { bulkOperation { ${OP_FIELDS} } userErrors { field message } } }`;
const OP = `query($id: ID!) { bulkOperation(id: $id) { ${OP_FIELDS} } }`;
const STAGE = `mutation($input: [StagedUploadInput!]!) { stagedUploadsCreate(input: $input) { stagedTargets { url resourceUrl parameters { name value } } userErrors { field message } } }`;
const PRODUCTS_AND_VARIANTS = "{ products { edges { node { id title variants { edges { node { id title } } } } } } }";
const CUSTOMERS = "{ customers { edges { node { id email firstName lastName } } } }";
const CREATE_PRODUCT = "mutation call($product: ProductCreateInput) { productCreate(product: $product) { product { title } userErrors { field message } } }";

describe("bulk operations", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Awaited<ReturnType<typeof createApp>>;
  let restoreLog: () => void;
  const storage = memoryStorage();
  const tokens: Record<"owner" | "agent" | "reader" | "writer" | "noCustomers" | "leaver", string> = {} as never;
  const installations: Record<string, string> = {};
  let agentKeyId: string;
  let runtime: ReturnType<typeof runtimeFor>;
  let legacy = 300;

  const gqlBody = async (token: string, query: string, variables: Json = {}) => {
    const res = await app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token }, body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    return (await res.json()) as { data?: Json; errors?: Json[] };
  };
  const gql = async (token: string, query: string, variables: Json = {}) => {
    const body = await gqlBody(token, query, variables);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data!;
  };
  const runQuery = async (token: string, q: string) => (await gql(token, RUN_QUERY, { q })).bulkOperationRunQuery;
  const submit = async (token: string, q: string) => {
    const out = await runQuery(token, q);
    assert.deepEqual(out.userErrors, []);
    return out.bulkOperation as Json;
  };
  const opOf = async (token: string, id: string) => (await gql(token, OP, { id })).bulkOperation as Json | null;
  const work = (over: Partial<Parameters<typeof runBulkOperationsBatch>[1]> = {}) =>
    runBulkOperationsBatch(t.db, { runtime, storage, orgId: shop.orgId, pageSize: 2, ...over });
  const fetchUrl = (url: string) => { const u = new URL(url); return app.request(u.pathname + u.search); };
  const linesOf = async (url: string) => {
    const res = await fetchUrl(url);
    assert.equal(res.status, 200);
    const text = await res.text();
    return { res, text, lines: text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Json) };
  };
  const finishEvents = async () => (await t.pool.query("select payload, audience_installation_id from base.cm__outbox where org_id = $1 and topic = 'bulk_operations/finish' order by created_at, id", [shop.orgId])).rows as { payload: Json; audience_installation_id: string | null }[];
  const rowOf = async (gid: string) => (await t.db.select().from(bulkOperations).where(and(eq(bulkOperations.orgId, shop.orgId), eq(bulkOperations.legacyId, BigInt(gid.split("/").at(-1)!)))))[0];
  const install = async (title: string, scopes: string[], ownerKeyId: string) => withTx(t.db, async (tx) => {
    const made = await createShopApp(tx, shop.orgId, { title, kind: "custom", scopes }, "test");
    const { token, installation } = await installApp(tx, shop.orgId, made.id, scopes, { display: "Owner", keyId: ownerKeyId }, { merge: false });
    installations[title] = installation.id;
    return token!.token;
  });
  const addProduct = async (title: string, variantTitles: string[]) => {
    const productId = randomUUIDv7();
    await t.db.insert(products).values({ orgId: shop.orgId, id: productId, legacyId: BigInt(++legacy), handle: `bulk-${legacy}`, title });
    for (const [i, v] of variantTitles.entries()) {
      await t.db.insert(variants).values({ orgId: shop.orgId, id: randomUUIDv7(), legacyId: BigInt(++legacy), productId, title: v, position: i + 1, priceMinor: 1000n, currency: "CAD" });
    }
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("bulkops");
    shop = await seedShop(t.db);
    const owner = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Owner" });
    tokens.owner = owner.key;
    const agent = await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Export bot", onBehalfOf: owner.id });
    tokens.agent = agent.key;
    agentKeyId = agent.id;
    tokens.reader = await install("Reader", ["read_products", "read_customers"], owner.id);
    tokens.writer = await install("Writer", ["write_products"], owner.id);
    tokens.noCustomers = await install("Catalog only", ["read_products"], owner.id);
    tokens.leaver = await install("Leaver", ["read_products"], owner.id);
    // Tee (Small, Large) is seeded; four more products make three pages of two, and Mug's three variants a second page of its own.
    await addProduct("Mug", ["Red", "Green", "Blue"]);
    await addProduct("Cap", ["One size"]);
    await addProduct("Sock", ["Pair"]);
    await addProduct("Poster", []);
    await t.db.insert(customers).values({ orgId: shop.orgId, id: randomUUIDv7(), legacyId: 9001n, email: "ada@example.com", firstName: "Ada", lastName: "Lovelace" });
    app = await createApp(t.db, fakeDeps(new FakeStripe()), {
      admin: { ...adminDepsFromEnv({}), digital: SIGNING, mediaStorage: storage }, outbox: outboxDepsFromEnv({ CRON_SECRET: CRON }), email: emailDepsFromEnv({}),
    });
    runtime = runtimeFor(t.db, standaloneGovernance(t.db), {});
  });
  after(async () => {
    restoreLog();
    await t?.drop();
  });

  test("a query pages products and their variants into Shopify's flat JSONL, children after their parent with __parentId, and the signed url serves it", async () => {
    const created = await submit(tokens.reader, PRODUCTS_AND_VARIANTS);
    assert.match(created.id, /^gid:\/\/shopify\/BulkOperation\/\d+$/);
    assert.deepEqual([created.status, created.type, created.query, created.objectCount, created.url], ["CREATED", "QUERY", PRODUCTS_AND_VARIANTS, "0", null]);
    // The app sees its own current operation.
    assert.equal((await gql(tokens.reader, "{ currentBulkOperation { id status } }")).currentBulkOperation.id, created.id);

    assert.deepEqual(await work(), { processed: 1, completed: 1, canceled: 0, failed: 0 });
    const done = (await opOf(tokens.reader, created.id))!;
    assert.deepEqual([done.status, done.errorCode, done.objectCount, done.rootObjectCount, done.partialDataUrl], ["COMPLETED", null, "12", "5", null]);
    assert.ok(done.completedAt);

    const { res, text, lines } = await linesOf(done.url);
    assert.equal(res.headers.get("content-type"), "application/jsonl");
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.equal(done.fileSize, String(Buffer.byteLength(text)));
    const ids = Object.fromEntries((await t.pool.query("select title, 'gid://shopify/' || kind || '/' || legacy_id as gid from (select title, 'Product' as kind, legacy_id from base.cm__products where org_id = $1 union all select title, 'ProductVariant', legacy_id from base.cm__variants where org_id = $1) x", [shop.orgId])).rows.map((r) => [r.title, r.gid]));
    const product = (title: string) => ({ id: ids[title], title });
    const variant = (title: string, parent: string) => ({ id: ids[title], title, __parentId: ids[parent] });
    assert.deepEqual(lines, [
      product("Tee"), variant("Small", "Tee"), variant("Large", "Tee"),
      product("Mug"), variant("Red", "Mug"), variant("Green", "Mug"), variant("Blue", "Mug"),
      product("Cap"), variant("One size", "Cap"),
      product("Sock"), variant("Pair", "Sock"),
      product("Poster"),
    ]);
    assert.ok(text.endsWith("}\n"));

    // One finish webhook, in Shopify's shape, to the app that ran it.
    const [finish] = await finishEvents();
    assert.deepEqual(finish, {
      payload: { admin_graphql_api_id: created.id, completed_at: done.completedAt, created_at: created.createdAt, error_code: null, status: "completed", type: "query" },
      audience_installation_id: installations.Reader,
    });

    // A changed signature, a changed expiry and another operation's path are forged (403); a genuine link past its expiry is gone (410).
    const url = new URL(done.url);
    const tampered = (edit: (u: URL) => void) => { const u = new URL(url); edit(u); return u.toString(); };
    assert.equal((await fetchUrl(tampered((u) => u.searchParams.set("sig", `${u.searchParams.get("sig")!.slice(0, -2)}AA`)))).status, 403);
    assert.equal((await fetchUrl(tampered((u) => u.searchParams.set("exp", String(Number(u.searchParams.get("exp")) + 60))))).status, 403);
    assert.equal((await fetchUrl(tampered((u) => u.searchParams.set("partial", "1")))).status, 403);
    const row = await rowOf(created.id);
    assert.equal((await fetchUrl(bulkResultUrl(SIGNING, { ...row, urlExpiresAt: new Date(Date.now() - 1000) }, false)!)).status, 410);
    // Past its seven days the operation reports EXPIRED and no longer gives a link.
    await t.db.update(bulkOperations).set({ urlExpiresAt: new Date(Date.now() - 1000) }).where(and(eq(bulkOperations.orgId, shop.orgId), eq(bulkOperations.id, row.id)));
    const expired = (await opOf(tokens.reader, created.id))!;
    assert.deepEqual([expired.status, expired.url], ["EXPIRED", null]);
  });

  test("staged upload, then a bulk mutation: each line runs the mutation through governance and answers { data, errors, __lineNumber }; a re-claim writes nothing twice", async () => {
    const staged = (await gql(tokens.writer, STAGE, { input: [{ resource: "BULK_MUTATION_VARIABLES", filename: "products.jsonl", mimeType: "text/jsonl", httpMethod: "POST" }] })).stagedUploadsCreate;
    assert.deepEqual(staged.userErrors, []);
    const [target] = staged.stagedTargets;
    const path = target.parameters.find((p: Json) => p.name === "key").value as string;
    assert.match(path, new RegExp(`^tmp/${shop.orgId}/bulk/[0-9a-f-]{36}/products\\.jsonl$`));
    const jsonl = [{ product: { title: "Bulk A" } }, { product: { title: "Bulk B" } }, { product: { title: 5 } }].map((l) => JSON.stringify(l)).join("\n") + "\n";
    const upload = (url: string) => {
      const form = new FormData();
      for (const p of target.parameters) form.append(p.name, p.value);
      form.append("file", new Blob([jsonl], { type: "text/jsonl" }), "products.jsonl");
      const u = new URL(url);
      return app.request(u.pathname + u.search, { method: "POST", body: form });
    };
    const forged = new URL(target.url);
    forged.searchParams.set("sig", "A".repeat(43));
    assert.equal((await upload(forged.toString())).status, 403);
    const uploaded = await upload(target.url);
    assert.equal(uploaded.status, 201);
    assert.deepEqual(await uploaded.json(), { stagedUploadPath: path });
    assert.equal((await upload(target.url)).status, 409, "a staged target takes one file");

    // Another caller cannot run the writer's file.
    const stolen = (await gql(tokens.owner, RUN_MUTATION, { m: CREATE_PRODUCT, p: path })).bulkOperationRunMutation;
    assert.deepEqual(stolen.userErrors.map((e: Json) => e.code), ["NO_SUCH_FILE"]);
    const queryAsMutation = (await gql(tokens.writer, RUN_MUTATION, { m: PRODUCTS_AND_VARIANTS, p: path })).bulkOperationRunMutation;
    assert.deepEqual(queryAsMutation.userErrors.map((e: Json) => e.code), ["INVALID_MUTATION"]);

    const run = (await gql(tokens.writer, RUN_MUTATION, { m: CREATE_PRODUCT, p: path })).bulkOperationRunMutation;
    assert.deepEqual(run.userErrors, []);
    assert.deepEqual([run.bulkOperation.status, run.bulkOperation.type], ["CREATED", "MUTATION"]);
    assert.equal((await gql(tokens.writer, "{ currentBulkOperation(type: MUTATION) { id } }")).currentBulkOperation.id, run.bulkOperation.id);
    assert.deepEqual(await work(), { processed: 1, completed: 1, canceled: 0, failed: 0 });
    const done = (await opOf(tokens.writer, run.bulkOperation.id))!;
    assert.deepEqual([done.status, done.objectCount, done.rootObjectCount], ["COMPLETED", "3", "3"]);
    const { lines } = await linesOf(done.url);
    assert.deepEqual(lines.slice(0, 2), [
      { data: { productCreate: { product: { title: "Bulk A" }, userErrors: [] } }, __lineNumber: 0 },
      { data: { productCreate: { product: { title: "Bulk B" }, userErrors: [] } }, __lineNumber: 1 },
    ]);
    assert.equal(lines[2].__lineNumber, 2);
    assert.equal(lines[2].data, null);
    assert.match(lines[2].errors[0].message, /String cannot represent a non string value: 5/);

    const made = async () => (await t.db.select({ title: products.title }).from(products).where(and(eq(products.orgId, shop.orgId), sql`${products.title} like 'Bulk %'`))).map((r) => r.title).sort();
    assert.deepEqual(await made(), ["Bulk A", "Bulk B"]);
    const row = await rowOf(run.bulkOperation.id);
    const keys = (await t.db.select({ key: govRequests.idempotencyKey }).from(govRequests).where(and(eq(govRequests.orgId, shop.orgId), eq(govRequests.action, "cm.product.create")))).map((r) => r.key).sort();
    assert.deepEqual(keys, [`bulk:${row.id}:0`, `bulk:${row.id}:1`]);

    // A worker that died before it finished leaves the op running; the next claim runs every line again and governance answers each from its first run.
    await t.db.update(bulkOperations).set({ status: "running", leaseUntil: new Date(Date.now() - 1000), completedAt: null }).where(and(eq(bulkOperations.orgId, shop.orgId), eq(bulkOperations.id, row.id)));
    assert.deepEqual(await work(), { processed: 1, completed: 1, canceled: 0, failed: 0 });
    assert.deepEqual(await made(), ["Bulk A", "Bulk B"]);
    assert.deepEqual((await linesOf((await opOf(tokens.writer, run.bulkOperation.id))!.url)).lines.slice(0, 2), lines.slice(0, 2));
  });

  test("one active operation per app and type: a second query of the same app is refused, another app runs its own, and neither app can read or cancel the other's", async () => {
    const first = await submit(tokens.reader, "{ products { edges { node { id } } } }");
    const again = await runQuery(tokens.reader, "{ products { edges { node { title } } } }");
    assert.equal(again.bulkOperation, null);
    assert.deepEqual(again.userErrors.map((e: Json) => e.code), ["OPERATION_IN_PROGRESS"]);
    assert.match(again.userErrors[0].message, new RegExp(first.id));

    const other = await submit(tokens.noCustomers, "{ products { edges { node { id } } } }");
    assert.equal((await gql(tokens.noCustomers, "{ currentBulkOperation { id } }")).currentBulkOperation.id, other.id);
    assert.equal(await opOf(tokens.noCustomers, first.id), null);
    assert.equal((await gql(tokens.noCustomers, `query($id: ID!) { node(id: $id) { id } }`, { id: first.id })).node, null);
    const crossCancel = (await gql(tokens.noCustomers, CANCEL, { id: first.id })).bulkOperationCancel;
    assert.equal(crossCancel.bulkOperation, null);
    assert.equal(crossCancel.userErrors.length, 1);
    assert.equal((await opOf(tokens.reader, first.id))!.status, "CREATED");
    // A shop-level key sees neither app's operation through Admin GraphQL.
    assert.equal(await opOf(tokens.owner, first.id), null);

    // Canceling an operation that never started ends it at once, with its finish webhook.
    const before = (await finishEvents()).length;
    const canceled = (await gql(tokens.reader, CANCEL, { id: first.id })).bulkOperationCancel;
    assert.deepEqual([canceled.userErrors, canceled.bulkOperation.status], [[], "CANCELED"]);
    const events = await finishEvents();
    assert.equal(events.length, before + 1);
    assert.deepEqual([events.at(-1)!.payload.status, events.at(-1)!.payload.admin_graphql_api_id], ["canceled", first.id]);
    // A finished operation cannot be canceled again.
    assert.equal((await gql(tokens.reader, CANCEL, { id: first.id })).bulkOperationCancel.userErrors.length, 1);
    // The freed slot takes a new query.
    const next = await submit(tokens.reader, "{ products { edges { node { id } } } }");
    assert.equal((await gql(tokens.reader, CANCEL, { id: next.id })).bulkOperationCancel.bulkOperation.status, "CANCELED");
    assert.equal((await gql(tokens.noCustomers, CANCEL, { id: other.id })).bulkOperationCancel.bulkOperation.status, "CANCELED");
  });

  test("the same Idempotency-Key replays the first answer: one operation, one governance request", async () => {
    const send = () => app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": tokens.reader, "idempotency-key": "bulk-replay-1" },
      body: JSON.stringify({ query: RUN_QUERY, variables: { q: "{ products { edges { node { handle } } } }" } }),
    });
    const a = (await (await send()).json()) as Json;
    const b = (await (await send()).json()) as Json;
    assert.deepEqual(a.data.bulkOperationRunQuery.userErrors, []);
    assert.equal(b.data.bulkOperationRunQuery.bulkOperation.id, a.data.bulkOperationRunQuery.bulkOperation.id);
    const requests = await t.db.select().from(govRequests).where(and(eq(govRequests.orgId, shop.orgId), eq(govRequests.action, "cm.bulk_operation.run_query"), eq(govRequests.idempotencyKey, "bulk-replay-1")));
    assert.equal(requests.length, 1);
    await gql(tokens.reader, CANCEL, { id: a.data.bulkOperationRunQuery.bulkOperation.id });
  });

  test("an inner query is checked before it is stored: mutations, subscriptions, deep or wide connections and a missing scope are refused", async () => {
    const refused = async (token: string, q: string) => {
      const out = await runQuery(token, q);
      assert.equal(out.bulkOperation, null, q);
      return out.userErrors as Json[];
    };
    assert.match((await refused(tokens.reader, `mutation { tagsAdd(id: "gid://shopify/Product/1", tags: ["x"]) { node { id } } }`))[0].message, /mutation/i);
    assert.equal((await refused(tokens.reader, "subscription { products { edges { node { id } } } }")).length, 1);
    assert.match((await refused(tokens.reader, "{ shop { name } }"))[0].message, /connection/i);
    assert.match((await refused(tokens.reader, "{ products { edges { node { id } } } collections { edges { node { id } } } }"))[0].message, /one top-level/i);
    assert.match((await refused(tokens.reader, "{ products { edges { node { collections { edges { node { products { edges { node { id } } } } } } } } } }"))[0].message, /nesting/i);
    const wide = "{ products { edges { node { a: variants { edges { node { id } } } b: variants { edges { node { id } } } c: variants { edges { node { id } } } d: variants { edges { node { id } } } e: variants { edges { node { id } } } } } } }";
    assert.match((await refused(tokens.reader, wide))[0].message, /5 connections/);
    assert.equal((await refused(tokens.reader, "{ products { edges { node { nope } } } }"))[0].code, "INVALID");
    // An app without read_customers is refused at submission, with Shopify's ACCESS_DENIED wording; nothing is stored.
    const denied = await refused(tokens.noCustomers, CUSTOMERS);
    assert.deepEqual(denied.map((e) => e.code), ["INVALID"]);
    assert.match(denied[0].message, /Access denied for customers field\. Required access: `read_customers` access scope\./);
    const stored = await t.db.select().from(bulkOperations).where(and(eq(bulkOperations.orgId, shop.orgId), eq(bulkOperations.query, CUSTOMERS)));
    assert.deepEqual(stored, []);
  });

  test("the worker reads under the creator's snapshot: an agent without customer_pii gets redacted JSONL even after its key gains the scope", async () => {
    const op = await submit(tokens.agent, CUSTOMERS);
    // A scope granted after submission does not reach the running operation.
    await t.pool.query("update base.cm__gov_keys set scopes = array['customer_pii'] where id = $1", [agentKeyId]);
    await work();
    const done = (await opOf(tokens.agent, op.id))!;
    assert.equal(done.status, "COMPLETED");
    const { text, lines } = await linesOf(done.url);
    assert.equal(lines.length, 1);
    assert.match(lines[0].id, /^gid:\/\/shopify\/Customer\/9001$/);
    assert.doesNotMatch(text, /ada@example\.com|Ada|Lovelace/);
    await t.pool.query("update base.cm__gov_keys set scopes = '{}' where id = $1", [agentKeyId]);

    // The owner (a person) reads the same data whole: the redaction above was the agent's.
    const ownerOp = await submit(tokens.owner, CUSTOMERS);
    await work();
    const whole = await linesOf((await opOf(tokens.owner, ownerOp.id))!.url);
    assert.deepEqual(whole.lines, [{ id: "gid://shopify/Customer/9001", email: "ada@example.com", firstName: "Ada", lastName: "Lovelace" }]);
  });

  test("an app uninstalled before its operation is claimed fails with ACCESS_DENIED and gives no data", async () => {
    const op = await submit(tokens.leaver, "{ products { edges { node { id } } } }");
    await t.pool.query("update base.cm__app_installations set uninstalled_at = now() where org_id = $1 and id = $2", [shop.orgId, installations.Leaver]);
    assert.deepEqual(await work(), { processed: 1, completed: 0, canceled: 0, failed: 1 });
    const row = await rowOf(op.id);
    assert.deepEqual([row.status, row.errorCode, row.storageKey, row.resultFallback], ["failed", "ACCESS_DENIED", null, null]);
    assert.equal((await finishEvents()).at(-1)!.payload.error_code, "ACCESS_DENIED");
  });

  test("a storage adapter that cannot keep files private keeps the result in the database, and the signed url still serves it", async () => {
    const op = await submit(tokens.reader, "{ products { edges { node { title } } } }");
    const publicOnly: MediaStoragePort = { kind: "cloudinary", put: storage.put };
    await work({ storage: publicOnly, pageSize: 250 });
    const row = await rowOf(op.id);
    assert.deepEqual([row.status, row.storageKey], ["completed", null]);
    assert.ok(row.resultFallback?.includes('{"title":"Tee"}'));
    const { lines } = await linesOf((await opOf(tokens.reader, op.id))!.url);
    assert.equal(lines.length, 7);
  });

  test("Admin REST lists the shop's operations newest first without links, hides query text from an agent without customer_pii, and cancels through governance", async () => {
    const op = await submit(tokens.reader, "{ products { edges { node { vendor } } } }");
    const admin = async (token: string, method: string, path: string) => {
      const res = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: method === "GET" ? undefined : "{}" });
      return { status: res.status, json: (await res.json()) as Json };
    };
    const listed = await admin(tokens.owner, "GET", "/bulk-operations?limit=50");
    assert.equal(listed.status, 200);
    const [newest] = listed.json.bulkOperations;
    const row = await rowOf(op.id);
    const [installed] = (await t.pool.query("select app_id from base.cm__app_installations where id = $1", [installations.Reader])).rows;
    assert.deepEqual(newest, {
      id: row.id, gid: op.id, type: "query", status: "created", errorCode: null, query: "{ products { edges { node { vendor } } } }", objectCount: 0, rootObjectCount: 0,
      fileSize: null, appId: installed.app_id, createdAt: row.createdAt.toISOString(), startedAt: null, completedAt: null,
    });
    const times = listed.json.bulkOperations.map((o: Json) => o.createdAt);
    assert.deepEqual(times, [...times].sort().reverse());
    assert.ok(listed.json.bulkOperations.every((o: Json) => !("url" in o) && !("partialDataUrl" in o)));
    const bot = await admin(tokens.agent, "GET", "/bulk-operations");
    assert.equal(bot.status, 200);
    assert.ok(bot.json.bulkOperations.length > 0);
    assert.ok(bot.json.bulkOperations.every((o: Json) => o.query === ""));

    const canceled = await admin(tokens.owner, "POST", `/bulk-operations/${row.id}/cancel`);
    assert.equal(canceled.status, 200, JSON.stringify(canceled.json));
    assert.equal((await rowOf(op.id)).status, "canceled");
    assert.equal((await admin(tokens.owner, "POST", `/bulk-operations/${row.id}/cancel`)).status, 409);
  });

  test("an agent key runs the flow over Admin REST: the same query checks, upload links, and result links for the key that ran it only", async () => {
    const rest = async (token: string, method: string, path: string, body?: Json) => {
      const res = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
        method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Json };
    };
    const deep = await rest(tokens.agent, "POST", "/bulk-operations/queries", { query: "mutation { productCreate(product: { title: \"x\" }) { product { id } } }" });
    assert.equal(deep.status, 400, JSON.stringify(deep.json));
    assert.match(JSON.stringify(deep.json), /mutation/i);

    const ran = await rest(tokens.agent, "POST", "/bulk-operations/queries", { query: "{ products { edges { node { title } } } }" });
    assert.equal(ran.status, 201, JSON.stringify(ran.json));
    const opId = ran.json.bulkOperation.id as string;
    const before = await rest(tokens.agent, "GET", `/bulk-operations/${opId}`);
    assert.deepEqual([before.status, before.json.bulkOperation.status, before.json.bulkOperation.url], [200, "created", null]);
    await work({ pageSize: 250 });
    const done = (await rest(tokens.agent, "GET", `/bulk-operations/${opId}`)).json.bulkOperation;
    assert.equal(done.status, "completed");
    assert.equal((await linesOf(done.url)).lines.length, 7);
    const byOwner = (await rest(tokens.owner, "GET", `/bulk-operations/${opId}`)).json.bulkOperation;
    assert.deepEqual([byOwner.status, byOwner.url, byOwner.query], ["completed", null, "{ products { edges { node { title } } } }"], "only the key that ran it gets a link");
    assert.equal((await rest(tokens.agent, "GET", `/bulk-operations/${randomUUIDv7()}`)).status, 404);

    const staged = await rest(tokens.agent, "POST", "/bulk-operations/staged-uploads", { uploads: [{ filename: "lines.jsonl", mimeType: "text/jsonl" }] });
    assert.equal(staged.status, 201, JSON.stringify(staged.json));
    const [target] = staged.json.stagedUploads;
    assert.match(target.stagedUploadPath, new RegExp(`^tmp/${shop.orgId}/bulk/${target.id}/lines\\.jsonl$`));
    const form = new FormData();
    form.append("file", new Blob([`${JSON.stringify({ product: { title: "Rest A" } })}\n`], { type: "text/jsonl" }), "lines.jsonl");
    const u = new URL(target.url);
    assert.equal((await app.request(u.pathname + u.search, { method: "POST", body: form })).status, 201);
    const asQuery = await rest(tokens.agent, "POST", "/bulk-operations/mutations", { mutation: PRODUCTS_AND_VARIANTS, stagedUploadPath: target.stagedUploadPath });
    assert.equal(asQuery.status, 400);
    const mutation = await rest(tokens.agent, "POST", "/bulk-operations/mutations", { mutation: CREATE_PRODUCT, stagedUploadPath: target.stagedUploadPath });
    assert.equal(mutation.status, 201, JSON.stringify(mutation.json));
    const canceled = await rest(tokens.agent, "POST", `/bulk-operations/${mutation.json.bulkOperation.id}/cancel`, {});
    assert.deepEqual([canceled.status, canceled.json.bulkOperation.status], [200, "canceled"]);
  });

  test("the scheduler route runs the worker behind the cron secret", async () => {
    const op = await submit(tokens.reader, "{ products { edges { node { id } } } }");
    assert.equal((await app.request("/internal/cron/bulk-operations")).status, 401);
    const res = await app.request("/internal/cron/bulk-operations", { headers: { authorization: `Bearer ${CRON}` } });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { processed: 1, completed: 1, canceled: 0, failed: 0 });
    assert.equal((await opOf(tokens.reader, op.id))!.status, "COMPLETED");
  });

  /** Private storage that runs `onPut` once, as the worker stores its file (after its last checkpoint, before it ends the operation). */
  const hookedStorage = (onPut: () => Promise<void>): MediaStoragePort => {
    let fired = false;
    return {
      ...storage,
      putPrivate: async (input) => {
        if (!fired) { fired = true; await onPut(); }
        return storage.putPrivate!(input);
      },
    };
  };
  const finishesOf = async (gid: string) => (await finishEvents()).filter((e) => e.payload.admin_graphql_api_id === gid);

  test("a worker whose lease ran out and was re-claimed by another ends nothing: the new holder's result, status and one finish webhook stand", async () => {
    const op = await submit(tokens.reader, "{ products { edges { node { id title } } } }");
    let second: Awaited<ReturnType<typeof work>> | null = null;
    // Worker A stalls past its lease while storing its file; worker B claims the operation and runs it to the end.
    const stalled = hookedStorage(async () => {
      await t.db.update(bulkOperations).set({ leaseUntil: new Date(Date.now() - 1000) }).where(and(eq(bulkOperations.orgId, shop.orgId), eq(bulkOperations.legacyId, BigInt(op.id.split("/").at(-1)!))));
      second = await work();
    });
    const first = await work({ storage: stalled });
    assert.deepEqual(second, { processed: 1, completed: 1, canceled: 0, failed: 0 });
    assert.deepEqual([first.completed, first.canceled, first.failed], [0, 0, 0], "the worker that lost its lease ends nothing");
    assert.equal((await finishesOf(op.id)).length, 1, "one finish webhook for one operation");
    const done = (await opOf(tokens.reader, op.id))!;
    assert.equal(done.status, "COMPLETED");
    assert.equal((await linesOf(done.url)).lines.length, Number(done.objectCount));
  });

  test("submissions that race past the active check meet the active index and answer OPERATION_IN_PROGRESS, never an error", async () => {
    await work();
    const answers = await Promise.all(Array.from({ length: 8 }, () => gqlBody(tokens.noCustomers, RUN_QUERY, { q: "{ products { edges { node { handle } } } }" })));
    assert.deepEqual(answers.filter((a) => a.errors), [], JSON.stringify(answers.find((a) => a.errors)));
    const made = answers.filter((a) => a.data!.bulkOperationRunQuery.bulkOperation);
    assert.equal(made.length, 1);
    for (const a of answers.filter((x) => !x.data!.bulkOperationRunQuery.bulkOperation)) {
      assert.deepEqual(a.data!.bulkOperationRunQuery.userErrors.map((e: Json) => e.code), ["OPERATION_IN_PROGRESS"]);
    }
    await work();
  });

  test("a cancel that arrives after the last page is not overwritten: the operation ends CANCELED with its data as partialDataUrl", async () => {
    const op = await submit(tokens.reader, "{ products { edges { node { id } } } }");
    const canceling = hookedStorage(async () => {
      const asked = (await gql(tokens.reader, CANCEL, { id: op.id })).bulkOperationCancel;
      assert.deepEqual([asked.userErrors, asked.bulkOperation.status], [[], "CANCELING"]);
    });
    assert.deepEqual(await work({ storage: canceling }), { processed: 1, completed: 0, canceled: 1, failed: 0 });
    const done = (await opOf(tokens.reader, op.id))!;
    assert.deepEqual([done.status, done.url], ["CANCELED", null]);
    assert.ok(done.partialDataUrl);
    assert.deepEqual((await finishesOf(op.id)).map((e) => e.payload.status), ["canceled"]);
  });

  test("scopes narrowed after submission reach the worker: an app that lost read_customers reads no customer, and an agent that lost customer_pii reads redacted data", async () => {
    const op = await submit(tokens.reader, CUSTOMERS);
    await t.pool.query("update base.cm__app_installations set granted_scopes = array['read_products'] where org_id = $1 and id = $2", [shop.orgId, installations.Reader]);
    try {
      await work();
    } finally {
      await t.pool.query("update base.cm__app_installations set granted_scopes = array['read_products', 'read_customers'] where org_id = $1 and id = $2", [shop.orgId, installations.Reader]);
    }
    const row = await rowOf(op.id);
    assert.deepEqual([row.status, row.errorCode, row.storageKey, row.partialStorageKey], ["failed", "ACCESS_DENIED", null, null]);

    await t.pool.query("update base.cm__gov_keys set scopes = array['customer_pii'] where id = $1", [agentKeyId]);
    const agentOp = await submit(tokens.agent, CUSTOMERS);
    await t.pool.query("update base.cm__gov_keys set scopes = '{}' where id = $1", [agentKeyId]);
    await work();
    const agentRow = await rowOf(agentOp.id);
    assert.equal(agentRow.status, "completed");
    const signed = bulkResultUrl(SIGNING, agentRow, false)!;
    const { text } = await linesOf(signed);
    assert.doesNotMatch(text, /ada@example\.com|Ada|Lovelace/);
  });

  test("canceling a running operation stops it between pages, ends it CANCELED and keeps what it read as partialDataUrl", async () => {
    for (let i = 0; i < 300; i++) await addProduct(`Bulk filler ${i}`, []);
    const op = await submit(tokens.reader, "{ products { edges { node { id } } } }");
    const running = work({ pageSize: 1 });
    let seen: Json | null = null;
    while (!seen) {
      const now = (await opOf(tokens.reader, op.id))!;
      if (now.status === "RUNNING" && Number(now.objectCount) > 0) seen = now;
      else await new Promise((r) => setImmediate(r));
    }
    const canceling = (await gql(tokens.reader, CANCEL, { id: op.id })).bulkOperationCancel;
    assert.deepEqual([canceling.userErrors, canceling.bulkOperation.status], [[], "CANCELING"]);
    assert.deepEqual(await running, { processed: 1, completed: 0, canceled: 1, failed: 0 });
    const done = (await opOf(tokens.reader, op.id))!;
    assert.deepEqual([done.status, done.url], ["CANCELED", null]);
    assert.ok(done.partialDataUrl);
    const { lines } = await linesOf(done.partialDataUrl);
    assert.equal(String(lines.length), done.objectCount);
    assert.ok(lines.length > 0 && lines.length < 305, `${lines.length} lines`);
    assert.equal((await finishEvents()).at(-1)!.payload.status, "canceled");
  });

  test("streaming JSONL output writes multi-page results accurately and cleans up temp directories on success and storage failure", async () => {
    const bulkTempDirs = () => new Set(readdirSync(tmpdir()).filter((name) => name.startsWith("archway-bulk-")));
    const beforeDirs = bulkTempDirs();

    // Run a query over all 300+ products with multiple fields so output spans multiple stream chunks.
    const op = await submit(tokens.reader, "{ products { edges { node { id title handle status vendor } } } }");
    assert.deepEqual(await work({ pageSize: 50 }), { processed: 1, completed: 1, canceled: 0, failed: 0 });
    const done = (await opOf(tokens.reader, op.id))!;
    assert.equal(done.status, "COMPLETED");
    const { text, lines } = await linesOf(done.url);
    assert.equal(String(lines.length), done.objectCount);
    assert.equal(String(lines.length), done.rootObjectCount);
    assert.equal(String(Buffer.byteLength(text, "utf8")), done.fileSize);
    assert.ok(lines.length >= 305, `expected >= 305 lines, got ${lines.length}`);
    assert.deepEqual([...bulkTempDirs()].filter((d) => !beforeDirs.has(d)), [], "temp dir must be cleaned up after completion");

    // Storage failure still cleans up its temp directory and marks the operation failed cleanly.
    const failOp = await submit(tokens.reader, "{ products { edges { node { id title } } } }");
    const brokenStorage: MediaStoragePort = {
      ...storage,
      putPrivate: async () => { throw new Error("simulated storage outage"); },
    };
    assert.deepEqual(await work({ storage: brokenStorage, pageSize: 100 }), { processed: 1, completed: 0, canceled: 0, failed: 1 });
    const failed = (await opOf(tokens.reader, failOp.id))!;
    assert.deepEqual([failed.status, failed.errorCode], ["FAILED", "INTERNAL_SERVER_ERROR"]);
    assert.deepEqual([...bulkTempDirs()].filter((d) => !beforeDirs.has(d)), [], "temp dir must be cleaned up after storage failure");
  });

  test("a bulk query that aliases a field to __proto__ is refused", async () => {
    const res = (await gql(tokens.reader, RUN_QUERY, { q: "{ products { edges { node { __proto__: title } } } }" })).bulkOperationRunQuery;
    assert.equal(res.bulkOperation, null);
    assert.deepEqual(res.userErrors.map((e: Json) => e.code), ["INVALID"]);

    const { buildSchema } = await import("graphql");
    const { planBulkQuery } = await import("./inner.ts");
    const unionSchema = buildSchema(`
      type Query { products: ProductConnection! }
      type ProductConnection { edges: [ProductEdge!]! }
      type ProductEdge { node: Product! }
      type Product { id: ID! media: Media }
      union Media = Book
      type Book { title: String! }
    `);
    const unionRes = planBulkQuery(unionSchema, "{ products { edges { node { id media { ... on Book { __proto__: title } } } } } }");
    assert.equal(unionRes.ok, false);
    if (!unionRes.ok) {
      assert.equal(unionRes.refusal.code, "INVALID");
      assert.match(unionRes.refusal.message, /__proto__/);
    }
  });

  test("output byte cap stops oversized bulk queries cleanly, saves partial output within the cap, and cleans up temp dirs", async () => {
    const bulkTempDirs = () => new Set(readdirSync(tmpdir()).filter((name) => name.startsWith("archway-bulk-")));
    const beforeDirs = bulkTempDirs();

    const op = await submit(tokens.reader, "{ products { edges { node { id title handle } } } }");
    assert.deepEqual(await work({ pageSize: 50, maxOutputBytes: 256 }), { processed: 1, completed: 0, canceled: 0, failed: 1 });
    const done = (await opOf(tokens.reader, op.id))!;
    assert.deepEqual([done.status, done.errorCode, done.url], ["FAILED", "INTERNAL_SERVER_ERROR", null]);
    assert.ok(done.partialDataUrl);
    const { text, lines } = await linesOf(done.partialDataUrl);
    assert.ok(lines.length > 0);
    assert.ok(Buffer.byteLength(text, "utf8") <= 256);
    assert.deepEqual([...bulkTempDirs()].filter((d) => !beforeDirs.has(d)), []);
  });

  test("mid-run deadline halts multi-page query and multi-line mutation with TIMEOUT and preserves partial output", async () => {
    const queryOp = await submit(tokens.reader, "{ products { edges { node { id title } } } }");
    let queryCalls = 0;
    const baseTime = Date.now();
    const queryNow = () => {
      queryCalls++;
      return queryCalls >= 3 ? baseTime + 60_000 : baseTime;
    };
    assert.deepEqual(await work({ pageSize: 2, deadline: baseTime + 50_000, now: queryNow }), { processed: 1, completed: 0, canceled: 0, failed: 1 });
    const timedOutQuery = (await opOf(tokens.reader, queryOp.id))!;
    assert.deepEqual([timedOutQuery.status, timedOutQuery.errorCode, timedOutQuery.url], ["FAILED", "TIMEOUT", null]);
    assert.ok(timedOutQuery.partialDataUrl);
    assert.equal((await linesOf(timedOutQuery.partialDataUrl)).lines.length, 2);
    assert.equal((await finishEvents()).at(-1)!.payload.error_code, "TIMEOUT");

    const staged = (await gql(tokens.writer, STAGE, { input: [{ resource: "BULK_MUTATION_VARIABLES", filename: "timeout.jsonl", mimeType: "text/jsonl", httpMethod: "POST" }] })).stagedUploadsCreate;
    const [target] = staged.stagedTargets;
    const path = target.parameters.find((p: Json) => p.name === "key").value as string;
    const jsonl = [{ product: { title: "Timeout Mut 0" } }, { product: { title: "Timeout Mut 1" } }].map((l) => JSON.stringify(l)).join("\n") + "\n";
    const form = new FormData();
    for (const p of target.parameters) form.append(p.name, p.value);
    form.append("file", new Blob([jsonl], { type: "text/jsonl" }), "timeout.jsonl");
    const uploadUrl = new URL(target.url);
    assert.equal((await app.request(uploadUrl.pathname + uploadUrl.search, { method: "POST", body: form })).status, 201);

    const mutOp = (await gql(tokens.writer, RUN_MUTATION, { m: CREATE_PRODUCT, p: path })).bulkOperationRunMutation.bulkOperation as Json;
    let mutCalls = 0;
    const mutNow = () => {
      mutCalls++;
      return mutCalls >= 3 ? baseTime + 60_000 : baseTime;
    };
    assert.deepEqual(await work({ deadline: baseTime + 50_000, now: mutNow }), { processed: 1, completed: 0, canceled: 0, failed: 1 });
    const timedOutMut = (await opOf(tokens.writer, mutOp.id))!;
    assert.deepEqual([timedOutMut.status, timedOutMut.errorCode, timedOutMut.url], ["FAILED", "TIMEOUT", null]);
    assert.ok(timedOutMut.partialDataUrl);
    const partialMut = await linesOf(timedOutMut.partialDataUrl);
    assert.equal(partialMut.lines.length, 1);
    assert.equal(partialMut.lines[0].__lineNumber, 0);
    const made = (await t.db.select({ title: products.title }).from(products).where(and(eq(products.orgId, shop.orgId), sql`${products.title} like 'Timeout Mut %'`))).map((r) => r.title);
    assert.deepEqual(made, ["Timeout Mut 0"]);
  });
});
