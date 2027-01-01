import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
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

function measureEagerModules(entryRelPath: string): string[] {
  const entryUrl = pathToFileURL(resolve(REPO_ROOT, entryRelPath)).href;
  const script = `
    import { registerHooks } from "node:module";
    const loaded = new Set();
    registerHooks({
      load(url, context, nextLoad) {
        const marker = "/src/";
        const idx = url.indexOf(marker);
        if (idx !== -1 && url.endsWith(".ts")) {
          loaded.add(url.slice(idx + marker.length));
        }
        return nextLoad(url, context);
      },
    });
    await import(${JSON.stringify(entryUrl)});
    process.stdout.write(JSON.stringify([...loaded].sort()));
  `;
  const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  return JSON.parse(stdout) as string[];
}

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
