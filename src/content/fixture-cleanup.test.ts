import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("a failed catalog seed leaves no fixture database and no half-built template", () => {
  const noNetwork = "--import=data:text/javascript,globalThis.fetch%3Dasync()%3D%3E%7Bthrow%20new%20Error('unexpected%20network')%7D";
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import pg from "pg";
    import { mockShop } from "./src/content/test-support.ts";
    import { templateName } from "./scripts/lib/test-templates.ts";
    const adminUrl = new URL(process.env.DATABASE_URL);
    const name = adminUrl.pathname.slice(1) + "_seedfailure_" + process.pid;
    const building = templateName(adminUrl.toString(), "seeded") + "_building"; // this snapshot path gives the template a name no other test shares
    adminUrl.pathname = "/postgres";
    const admin = new pg.Client({ connectionString: adminUrl.toString() });
    await admin.connect();
    try {
      await assert.rejects(mockShop("seedfailure"), /seed-mockshop/);
      const { rowCount } = await admin.query("select 1 from pg_database where datname = any ($1)", [[name, building, building.replace("_building", "")]]);
      assert.equal(rowCount, 0);
    } finally {
      await admin.end();
    }
  `], {
    env: { ...process.env, MOCKSHOP_SNAPSHOT: "/tmp/nonexistent-commerce-fixture-snapshot.json", NODE_OPTIONS: noNetwork },
    encoding: "utf8", timeout: 60_000, stdio: "pipe",
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});
