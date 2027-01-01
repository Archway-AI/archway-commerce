import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { graphql } from "graphql";
import { UserError, WriteError } from "../admin/input.ts";
import { ADMIN_TOKEN, mockShop, type MockShop } from "../content/test-support.ts";
import { govPolicy } from "../db/schema.ts";
import type { Json } from "../orders/test-support.ts";
import { adminGid } from "./gids.ts";
import { adminGraphqlSchema } from "./schema.ts";

const APP_UNINSTALL = `mutation {
  appUninstall {
    app { id }
    userErrors { code field message }
  }
}`;

const TAGS_ADD = `mutation($id: ID!, $tags: [String!]!) {
  tagsAdd(id: $id, tags: $tags) {
    node {
      ... on Product { id tags }
      ... on Customer { id tags }
    }
    userErrors { field message }
  }
}`;

const TAGS_REMOVE = `mutation($id: ID!, $tags: [String!]!) {
  tagsRemove(id: $id, tags: $tags) {
    node {
      ... on Product { id tags }
      ... on Customer { id tags }
    }
    userErrors { field message }
  }
}`;

describe("appUninstall error clamping and tagsAdd/tagsRemove concurrent-edit replay", () => {
  let s: MockShop;

  before(async () => {
    s = await mockShop("agql_parity_g", {
      events: { key: "test-webhook-key-not-a-secret", allowInsecure: false, inline: false },
    });
  });

  after(async () => {
    await s.dropAll();
  });

  async function gql(query: string, variables: Json = {}, opts: { token?: string; key?: string } = {}) {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-shopify-access-token": opts.token ?? ADMIN_TOKEN,
    };
    if (opts.key !== undefined) headers["idempotency-key"] = opts.key;
    const response = await s.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST",
      headers,
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(response.status, 200);
    return (await response.json()) as Json;
  }

  test("appUninstall clamps governance error codes to AppUninstallAppUninstallErrorCode without GraphQL enum errors", async () => {
    const made = await s.ok("POST", "/apps", { title: "Clamp Test App", kind: "custom", scopes: ["read_products"] }, 201);
    const appToken = (await s.ok("POST", `/apps/${made.app.id}/install`, {})).accessToken as string;

    // Pending approval: governance emits PENDING_APPROVAL, which must clamp to APP_UNINSTALL_ERROR.
    await s.db.insert(govPolicy).values({ orgId: s.orgId, rules: { "cm.app.uninstall": { level: 1, twoPeople: true } } });
    const pending = await gql(APP_UNINSTALL, {}, { token: appToken, key: randomUUID() });
    assert.equal(pending.errors, undefined, JSON.stringify(pending.errors));
    assert.equal(pending.data.appUninstall.app, null);
    assert.equal(pending.data.appUninstall.userErrors.length, 1);
    assert.equal(pending.data.appUninstall.userErrors[0].code, "APP_UNINSTALL_ERROR");
    assert.equal(pending.extensions?.governance?.[0]?.code, "PENDING_APPROVAL");

    // Policy denied (L0 observe): governance emits GOVERNANCE_DENIED, which must clamp to APP_UNINSTALL_ERROR.
    await s.db.update(govPolicy).set({ rules: { "cm.app.uninstall": { level: 0 } } }).where(eq(govPolicy.orgId, s.orgId));
    const denied = await gql(APP_UNINSTALL, {}, { token: appToken, key: randomUUID() });
    assert.equal(denied.errors, undefined, JSON.stringify(denied.errors));
    assert.equal(denied.data.appUninstall.app, null);
    assert.equal(denied.data.appUninstall.userErrors.length, 1);
    assert.equal(denied.data.appUninstall.userErrors[0].code, "APP_UNINSTALL_ERROR");

    await s.db.delete(govPolicy).where(eq(govPolicy.orgId, s.orgId));
  });

  test("appUninstall maps NOT_FOUND, NOT_INSTALLED, ACCESS_DENIED, and unknown codes onto AppUninstallAppUninstallErrorCode", async () => {
    const schema = await adminGraphqlSchema();
    const cases: { error: Error; expected: string }[] = [
      { error: new UserError(404, "App not found", { code: "NOT_FOUND" }), expected: "APP_NOT_FOUND" },
      { error: new UserError(409, "The app is not installed", { code: "NOT_INSTALLED" }), expected: "APP_NOT_INSTALLED" },
      { error: new WriteError(403, "Denied", [{ field: null, message: "Denied", code: "ACCESS_DENIED" }]), expected: "USER_PERMISSIONS_INSUFFICIENT" },
      { error: new UserError(400, "Already valid", { code: "APP_NOT_FOUND" }), expected: "APP_NOT_FOUND" },
      { error: new UserError(400, "Already valid", { code: "APP_NOT_INSTALLED" }), expected: "APP_NOT_INSTALLED" },
      { error: new UserError(400, "Already valid", { code: "USER_PERMISSIONS_INSUFFICIENT" }), expected: "USER_PERMISSIONS_INSUFFICIENT" },
      { error: new UserError(400, "Unexpected", { code: "INVALID" }), expected: "APP_UNINSTALL_ERROR" },
    ];

    const appId = randomUUID();
    const installationId = randomUUID();
    for (const { error, expected } of cases) {
      const fakeCtx = {
        db: {
          select: () => ({
            from: () => ({
              where: async () => [],
            }),
          }),
        },
        orgId: s.orgId,
        credential: {
          actor: { id: `app:${installationId}`, kind: "agent", display: "App", orgId: s.orgId },
          sharedToken: false,
          scopes: [],
          app: {
            orgId: s.orgId,
            appId,
            installationId,
            title: "Test",
            clientId: "cid",
            scopes: new Set<string>(),
            granted: [],
            tokenKind: "offline",
            installedByKey: null,
          },
        },
        canReadPii: false,
        runtime: {
          db: s.db,
          gov: {
            mode: "standalone",
            submit: async () => {
              throw error;
            },
          },
          executors: {
            "cm.app.uninstall": async () => ({ status: 200, body: {} }),
          },
        },
        hono: {
          req: { header: () => undefined },
          header: () => {},
          get: (name: string) => (name === "credential" ? fakeCtx.credential : undefined),
          set: () => {},
        },
        memo: new Map(),
        governanceEvents: [],
      };
      const out = await graphql({ schema, source: APP_UNINSTALL, contextValue: fakeCtx });
      assert.equal(out.errors, undefined, `expected clean enum serialization for ${expected}, got ${JSON.stringify(out.errors)}`);
      const payload = (out.data as Json).appUninstall;
      assert.equal(payload.app, null);
      assert.equal(payload.userErrors[0].code, expected);
    }
  });

  test("Product tagsAdd and tagsRemove replay safely with the same Idempotency-Key after concurrent tag edits", async () => {
    const product = await s.ok("POST", "/products", {
      handle: "tag-replay-prod",
      title: "Tag Replay Product",
      tags: ["initial"],
      variants: [{ options: [{ name: "Size", value: "M" }], priceMinor: 1000 }],
    }, 201);
    const productGid = adminGid("Product", product.legacyId);

    // 1. tagsAdd with K1
    const addKey = randomUUID();
    const added = await gql(TAGS_ADD, { id: productGid, tags: ["alpha"] }, { key: addKey });
    assert.equal(added.errors, undefined, JSON.stringify(added.errors));
    assert.deepEqual(added.data.tagsAdd.userErrors, []);
    assert.deepEqual(added.data.tagsAdd.node.tags, ["initial", "alpha"]);

    // Verify graphqlDigest was stored in governed params
    const govRow = await s.one(
      "select params->>'graphqlDigest' as digest from base.cm__gov_requests where org_id = $1 and idempotency_key = $2",
      [s.orgId, addKey],
    );
    assert.equal(typeof govRow.digest, "string");
    assert.ok(govRow.digest.length > 0);

    // 2. Concurrent edit mutates tags and version on the product
    const concurrent = await gql(TAGS_ADD, { id: productGid, tags: ["beta"] }, { key: randomUUID() });
    assert.deepEqual(concurrent.data.tagsAdd.userErrors, []);
    const concurrentDrop = await gql(TAGS_REMOVE, { id: productGid, tags: ["alpha"] }, { key: randomUUID() });
    assert.deepEqual(concurrentDrop.data.tagsRemove.userErrors, []);
    assert.deepEqual(concurrentDrop.data.tagsRemove.node.tags, ["initial", "beta"]);

    // 3. Replaying original tagsAdd with K1 must succeed and preserve the concurrent tag state
    const replayedAdd = await gql(TAGS_ADD, { id: productGid, tags: ["alpha"] }, { key: addKey });
    assert.equal(replayedAdd.errors, undefined, JSON.stringify(replayedAdd.errors));
    assert.deepEqual(replayedAdd.data.tagsAdd.userErrors, []);
    assert.deepEqual(replayedAdd.data.tagsAdd.node.tags, ["initial", "beta"]);

    // 4. Reusing K1 with different tags or opposite mode must still be rejected as an idempotency conflict
    const conflictTags = await gql(TAGS_ADD, { id: productGid, tags: ["different"] }, { key: addKey });
    assert.equal(conflictTags.data.tagsAdd.node, null);
    assert.ok(conflictTags.data.tagsAdd.userErrors.length > 0, "mismatched tags on same key must fail");

    const conflictMode = await gql(TAGS_REMOVE, { id: productGid, tags: ["alpha"] }, { key: addKey });
    assert.equal(conflictMode.data.tagsRemove.node, null);
    assert.ok(conflictMode.data.tagsRemove.userErrors.length > 0, "mismatched mode on same key must fail");

    // 5. Same concurrent-edit replay proof for tagsRemove
    const removeKey = randomUUID();
    const removed = await gql(TAGS_REMOVE, { id: productGid, tags: ["beta"] }, { key: removeKey });
    assert.deepEqual(removed.data.tagsRemove.userErrors, []);
    assert.deepEqual(removed.data.tagsRemove.node.tags, ["initial"]);

    const concurrentAfterRemove = await gql(TAGS_ADD, { id: productGid, tags: ["gamma"] }, { key: randomUUID() });
    assert.deepEqual(concurrentAfterRemove.data.tagsAdd.node.tags, ["initial", "gamma"]);

    const replayedRemove = await gql(TAGS_REMOVE, { id: productGid, tags: ["beta"] }, { key: removeKey });
    assert.equal(replayedRemove.errors, undefined, JSON.stringify(replayedRemove.errors));
    assert.deepEqual(replayedRemove.data.tagsRemove.userErrors, []);
    assert.deepEqual(replayedRemove.data.tagsRemove.node.tags, ["initial", "gamma"]);
  });

  test("Customer tagsAdd and tagsRemove replay safely with the same Idempotency-Key after concurrent tag edits", async () => {
    const created = await s.ok("POST", "/customers", {
      email: "tag-replay@example.com",
      firstName: "Tag",
      lastName: "Replay",
      tags: ["vip"],
    }, 201);
    const customer = created.customer ?? created;
    const customerGid = adminGid("Customer", customer.legacyId);

    // 1. tagsAdd with K1
    const addKey = randomUUID();
    const added = await gql(TAGS_ADD, { id: customerGid, tags: ["early"] }, { key: addKey });
    assert.equal(added.errors, undefined, JSON.stringify(added.errors));
    assert.deepEqual(added.data.tagsAdd.userErrors, []);
    assert.deepEqual(added.data.tagsAdd.node.tags, ["vip", "early"]);

    // 2. Concurrent edit changes tags and version
    const concurrent = await gql(TAGS_ADD, { id: customerGid, tags: ["loyalty"] }, { key: randomUUID() });
    assert.deepEqual(concurrent.data.tagsAdd.userErrors, []);
    const concurrentDrop = await gql(TAGS_REMOVE, { id: customerGid, tags: ["early"] }, { key: randomUUID() });
    assert.deepEqual(concurrentDrop.data.tagsRemove.userErrors, []);
    assert.deepEqual(concurrentDrop.data.tagsRemove.node.tags, ["vip", "loyalty"]);

    // 3. Replaying original tagsAdd with K1 succeeds without clobbering concurrent edits
    const replayedAdd = await gql(TAGS_ADD, { id: customerGid, tags: ["early"] }, { key: addKey });
    assert.equal(replayedAdd.errors, undefined, JSON.stringify(replayedAdd.errors));
    assert.deepEqual(replayedAdd.data.tagsAdd.userErrors, []);
    assert.deepEqual(replayedAdd.data.tagsAdd.node.tags, ["vip", "loyalty"]);

    // 4. Reusing K1 with different tags or opposite mode fails with idempotency conflict
    const conflictTags = await gql(TAGS_ADD, { id: customerGid, tags: ["other"] }, { key: addKey });
    assert.equal(conflictTags.data.tagsAdd.node, null);
    assert.ok(conflictTags.data.tagsAdd.userErrors.length > 0);

    const conflictMode = await gql(TAGS_REMOVE, { id: customerGid, tags: ["early"] }, { key: addKey });
    assert.equal(conflictMode.data.tagsRemove.node, null);
    assert.ok(conflictMode.data.tagsRemove.userErrors.length > 0);

    // 5. Same concurrent-edit replay proof for Customer tagsRemove
    const removeKey = randomUUID();
    const removed = await gql(TAGS_REMOVE, { id: customerGid, tags: ["loyalty"] }, { key: removeKey });
    assert.deepEqual(removed.data.tagsRemove.userErrors, []);
    assert.deepEqual(removed.data.tagsRemove.node.tags, ["vip"]);

    const concurrentAfterRemove = await gql(TAGS_ADD, { id: customerGid, tags: ["wholesale"] }, { key: randomUUID() });
    assert.deepEqual(concurrentAfterRemove.data.tagsAdd.node.tags, ["vip", "wholesale"]);

    const replayedRemove = await gql(TAGS_REMOVE, { id: customerGid, tags: ["loyalty"] }, { key: removeKey });
    assert.equal(replayedRemove.errors, undefined, JSON.stringify(replayedRemove.errors));
    assert.deepEqual(replayedRemove.data.tagsRemove.userErrors, []);
    assert.deepEqual(replayedRemove.data.tagsRemove.node.tags, ["vip", "wholesale"]);
  });
});
