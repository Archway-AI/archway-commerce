import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { createApp as createShopApp, installApp } from "../apps/store.ts";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { bulkOperations } from "../db/schema.ts";
import { gid } from "../format.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { createKey } from "../governance/keys.ts";
import { createApp } from "../server.ts";
import { newTokenDigest } from "./store.ts";

describe("Admin bulkOperations connection", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Awaited<ReturnType<typeof createApp>>;
  let owner: string, agent: string, reader: string;
  const id = (n: number) => gid("BulkOperation", n);
  const list = `query($q: String, $first: Int, $last: Int, $after: String, $before: String, $reverse: Boolean, $sort: BulkOperationsSortKeys) {
    bulkOperations(first: $first, last: $last, after: $after, before: $before, query: $q, sortKey: $sort, reverse: $reverse) {
      nodes { id status type query url partialDataUrl }
      edges { cursor node { id } }
      pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
    }
  }`;
  async function request(token: string, variables: Record<string, unknown>) {
    const res = await app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token },
      body: JSON.stringify({ query: list, variables }),
    });
    assert.equal(res.status, 200);
    return await res.json() as { data: { bulkOperations: { nodes: { id: string; status: string; query: string; url: string | null; partialDataUrl: string | null }[];
      edges: { cursor: string; node: { id: string } }[]; pageInfo: { hasNextPage: boolean; hasPreviousPage: boolean; startCursor: string; endCursor: string } } };
      errors?: { message: string; extensions?: { code: string } }[] };
  }
  async function page(token: string, variables: Record<string, unknown> = {}) {
    const body = await request(token, variables);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    const result = body.data.bulkOperations;
    return { ...result, ids: result.nodes.map(op => op.id) };
  }

  before(async () => {
    t = await testDatabase("bulkops_list");
    const { orgId } = await seedShop(t.db);
    const other = await seedShop(t.db);
    const key = await createKey(t.db, { orgId, kind: "person", role: "owner", display: "Owner" });
    owner = key.key;
    agent = (await createKey(t.db, { orgId, kind: "agent", display: "Bot", onBehalfOf: key.id })).key;
    const appId = await withTx(t.db, async tx => {
      const scopes = ["read_products"];
      const made = await createShopApp(tx, orgId, { title: "Export app", kind: "custom", scopes }, "test");
      const { token } = await installApp(tx, orgId, made.id, scopes, { display: "Owner", keyId: key.id }, { merge: false });
      reader = token!.token;
      return made.id;
    });
    const createdAt = new Date("2026-10-02T10:00:00Z");
    const completedAt = new Date("2026-10-02T11:00:00Z");
    const base = { orgId, actor: { id: key.id }, type: "query" as const, query: "customer export", canReadPii: true, createdAt, completedAt };
    const file = { downloadTokenSha256: newTokenDigest(), urlExpiresAt: new Date(Date.now() + 3600_000) };
    await t.db.insert(bulkOperations).values([
      { ...base, ...file, id: randomUUIDv7(), legacyId: 1n, status: "completed", resultFallback: "private content" },
      { ...base, ...file, id: randomUUIDv7(), legacyId: 2n, type: "mutation", status: "failed", partialFallback: "private partial" },
      { ...base, ...file, id: randomUUIDv7(), legacyId: 3n, status: "completed", urlExpiresAt: new Date(0), storageKey: "expired",
        createdAt: new Date("2026-10-01T10:00:00Z"), completedAt: new Date("2026-10-02T12:00:00Z") },
      { ...base, id: randomUUIDv7(), legacyId: 4n, status: "running", completedAt: null },
      { ...base, id: randomUUIDv7(), legacyId: 5n, status: "completed", appId },
      { ...base, id: randomUUIDv7(), legacyId: 6n, status: "completed", appId: randomUUIDv7() },
      { ...base, id: randomUUIDv7(), legacyId: 7n, status: "completed", orgId: other.orgId },
    ]);
    app = await createApp(t.db, undefined, {
      email: emailDepsFromEnv({}), outbox: outboxDepsFromEnv({}),
      admin: { ...adminDepsFromEnv({}), digital: { secret: "bulk-list-test-signing-only", publicUrl: "http://archway.test" } },
    });
  });
  after(async () => { await t?.drop(); });

  test("tenant and app scope covers both cursor anchors and returned rows", async () => {
    const staff = await page(owner, { first: 2 });
    assert.deepEqual(staff.ids, [id(4), id(2)]);
    assert.equal(staff.pageInfo.endCursor, staff.edges[1].cursor);
    assert.equal(staff.pageInfo.hasNextPage, true);
    assert.deepEqual((await page(reader, { after: staff.pageInfo.endCursor })).ids, [id(5)]);
    const rest = await page(owner, { after: staff.pageInfo.endCursor, first: 2 });
    assert.deepEqual(rest.ids, [id(1), id(3)]);
    assert.equal(rest.pageInfo.hasPreviousPage, true);
    assert.equal(rest.pageInfo.hasNextPage, false);
    assert.deepEqual((await page(owner, { before: rest.pageInfo.startCursor, last: 1 })).ids, [id(2)]);
  });

  test("completion time handles nulls and ties in both directions", async () => {
    const sort = "COMPLETED_AT";
    const first = await page(owner, { sort, first: 2 });
    assert.deepEqual(first.ids, [id(3), id(2)]);
    assert.deepEqual((await page(owner, { sort, after: first.pageInfo.endCursor })).ids, [id(1), id(4)]);
    const newest = await page(owner, { sort, reverse: true, first: 1 });
    assert.deepEqual(newest.ids, [id(4)]);
    assert.deepEqual((await page(owner, { sort, reverse: true, after: newest.pageInfo.endCursor })).ids, [id(1), id(2), id(3)]);
  });

  test("filters match visible status, operation type, date, and exact numeric ID range", async () => {
    assert.deepEqual((await page(owner, { q: "status:completed" })).ids, [id(1)]);
    assert.deepEqual((await page(owner, { q: "operation_type:mutation OR (created_at:>=2026-10-02 status:running)" })).ids, [id(4), id(2)]);
    assert.deepEqual((await page(owner, { q: "id:>=2 id:<=3" })).ids, [id(2), id(3)]);
    assert.deepEqual((await page(owner, { q: "created_at:2026-10-01" })).ids, [id(3)]);
    for (const variables of [{ q: "query:private" }, { q: "operation_type:export" }, { q: "status:>failed" }, { q: "private" }, { after: "bad" }]) {
      assert.equal((await request(owner, variables)).errors?.[0].extensions?.code, "BAD_USER_INPUT");
    }
  });

  test("result and partial links follow the same expiry and customer data permissions as bulkOperation", async () => {
    const { nodes } = await page(owner);
    assert.match(nodes[1].partialDataUrl!, /^http:\/\/archway\.test\/bulk-operations\//);
    assert.match(nodes[2].url!, /^http:\/\/archway\.test\/bulk-operations\//);
    assert.equal(nodes[3].status, "EXPIRED");
    assert.equal(nodes[3].url, null);
    const restricted = await page(agent);
    assert.deepEqual(restricted.ids, nodes.map(n => n.id));
    for (const node of restricted.nodes) assert.deepEqual([node.query, node.url, node.partialDataUrl], ["", null, null]);
  });
});
