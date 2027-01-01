import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { measureEagerModules } from "../ops/module-graph-test-support.ts";

const ALLOWED_EAGER_ADMIN_GRAPHQL = new Set([
  "admin-graphql/context.ts",
  "admin-graphql/cost.ts",
  "admin-graphql/gids.ts",
  "admin-graphql/paging.ts",
  "admin-graphql/routes.ts",
  "admin-graphql/search.ts",
  "admin-graphql/shop-rest.ts",
  "admin-graphql/webhooks-rest.ts",
]);

describe("startup module graph hygiene", () => {
  test("importing src/server.ts loads zero Admin GraphQL schema/resolver modules, zero bulk worker, and zero Shopify samples", () => {
    const loaded = measureEagerModules("src/server.ts");
    const loadedSet = new Set(loaded);

    assert.equal(loadedSet.has("admin-graphql/schema.ts"), false, "src/admin-graphql/schema.ts must not load eagerly at server startup");
    assert.equal(loadedSet.has("admin-graphql/mutations.ts"), false, "src/admin-graphql/mutations.ts must not load eagerly at server startup");
    assert.equal(loadedSet.has("admin-graphql/queries.ts"), false, "src/admin-graphql/queries.ts must not load eagerly at server startup");
    assert.equal(loadedSet.has("admin-graphql/apps.ts"), false, "src/admin-graphql/apps.ts must not load eagerly at server startup");
    assert.equal(loadedSet.has("admin-graphql/bulk-operations.ts"), false, "src/admin-graphql/bulk-operations.ts must not load eagerly at server startup");
    assert.equal(loadedSet.has("bulk-operations/worker.ts"), false, "src/bulk-operations/worker.ts must not load eagerly at server startup");
    assert.equal(loadedSet.has("events/shopify/samples.ts"), false, "src/events/shopify/samples.ts must not load eagerly at server startup");

    const unexpectedAdminGraphql = loaded.filter(
      (mod) => mod.startsWith("admin-graphql/") && !ALLOWED_EAGER_ADMIN_GRAPHQL.has(mod),
    );
    assert.deepEqual(
      unexpectedAdminGraphql,
      [],
      `unexpected eager admin-graphql modules loaded by src/server.ts: ${unexpectedAdminGraphql.join(", ")}`,
    );
  });

  test("importing src/bulk-operations/worker.ts does not eagerly load src/admin-graphql/schema.ts", () => {
    const loaded = measureEagerModules("src/bulk-operations/worker.ts");
    assert.equal(loaded.includes("admin-graphql/schema.ts"), false, "bulk-operations/worker.ts must lazy-load admin-graphql/schema.ts");
  });
});
