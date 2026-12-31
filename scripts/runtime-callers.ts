import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { createDb, withTx } from "../src/db/client.ts";
import { setMarketCatalog } from "../src/markets/catalog.ts";

// The seed uses the fixed demo org and writes append-only rows. Only call on a disposable bootstrap.
export async function runtimeCallers(url: string) {
  const snapshot = fileURLToPath(new URL("./lib/runtime-mockshop.json", import.meta.url));
  execFileSync(process.execPath, [fileURLToPath(new URL("./seed-mockshop.ts", import.meta.url))], {
    env: { ...process.env, DATABASE_URL: url, MOCKSHOP_SNAPSHOT: snapshot },
    timeout: 30000,
  });
  const orgId = "00000000-0000-4000-8000-000000000001";
  const { db, pool } = createDb(url, 2);
  try {
    await withTx(db, async (tx) => {
      const [product] = (await tx.execute<{ id: string }>(sql`
        SELECT id FROM base.cm__products WHERE org_id = ${orgId} AND handle = 'demo-product'`)).rows;
      assert.ok(product);
      const marketId = randomUUID();
      await tx.execute(sql`INSERT INTO base.cm__markets (org_id, id, legacy_id, handle, name, currency)
        VALUES (${orgId}, ${marketId}, 1, 'demo', 'Demo', 'USD')`);
      const excluded = await setMarketCatalog(tx, orgId, marketId, { excludeProductIds: [product.id], includeProductIds: [] });
      assert.deepEqual(excluded.excludedProductIds, [product.id]);
      const included = await setMarketCatalog(tx, orgId, marketId, { excludeProductIds: [], includeProductIds: [product.id] });
      assert.deepEqual(included.excludedProductIds, []);
    }, { orgId });

    const { adminRoutes } = await import("../src/admin/routes.ts");
    const token = randomUUID();
    const app = adminRoutes(db, { token, tokenOrgId: orgId });
    const response = await app.request(`/admin/v1/orgs/${orgId}/payments/acceptance`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { rows: [], nextOffset: null });
  } finally {
    await pool.end();
  }
}
