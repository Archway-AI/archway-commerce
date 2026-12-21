import assert from "node:assert/strict";
import { test } from "node:test";
import { soak } from "../../scripts/verify/pgbouncer-tx-soak.ts";

test("restricted tenants share four PgBouncer transaction backends across SQL errors and timeouts",
  { skip: !process.env.PGBOUNCER_BIN }, async () => {
    const result = await soak();
    assert.equal(result.operations, 4000);
    assert.equal(result.leaks, 0);
    assert.equal(result.unexpectedErrors, 0);
    assert.equal(Number(result.stats.total_client_login_count), result.workers);
    assert.ok(result.timedXacts >= result.operations);
  });
