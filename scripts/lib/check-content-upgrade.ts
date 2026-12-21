import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { seedShop } from "../../src/checkout/test-support.ts";
import { createDb } from "../../src/db/client.ts";
import { announceScheduledPublishing } from "../../src/ops/publish-job.ts";
import { loadMigrations, migrate } from "./migrate.ts";
import { databaseAt } from "./test-templates.ts";

export async function checkContentUpgrade(databaseUrl: string) {
  const url = new URL(databaseUrl);
  const lane = url.pathname.match(/^\/(commerce_t_contentfresh\d+_)\w+$/)?.[1];
  assert(url.host === "127.0.0.1:5432" && lane);
  const name = `${lane}upgrade_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: databaseAt(databaseUrl, "postgres") });
  await admin.connect();
  try {
    const identifier = admin.escapeIdentifier(name);
    await admin.query(`create database ${identifier}`);
    const connectionString = databaseAt(databaseUrl, name);
    const loader = new pg.Client({ connectionString });
    const { db, pool } = createDb(connectionString);
    try {
      await loader.connect();
      const migrations = loadMigrations(new URL("../../db/", import.meta.url));
      await migrate(loader, migrations.filter(({ name }) => name < "0625"));
      const { orgId } = await seedShop(db);
      await loader.query("select set_config('test.fixture_org', $1, false)", [orgId]);
      await loader.query(readFileSync(new URL("../fixtures/content-upgrade-m1-v1.sql", import.meta.url), "utf8"));

      await migrate(loader, migrations);
      const run = () => announceScheduledPublishing(db, new Date(), orgId);
      assert.deepEqual(await run(), { announced: 0, failed: 0 }, "already-live m1/v1 rows");
      for (const [table, handle] of [["blogs", "scheduled-blog"], ["articles", "scheduled-article"], ["pages", "scheduled-page"]]) {
        await loader.query(`update base.cm__${table} set published_at = published_at - interval '1 hour' where org_id = $1 and handle = $2`, [orgId, handle]);
      }
      assert.deepEqual(await run(), { announced: 3, failed: 0 }, "m1/v1 schedules due after upgrade");
      assert.deepEqual(await run(), { announced: 0, failed: 0 }, "each schedule announced once");
      const { rows } = await loader.query("select topic, payload->>'handle' as handle from base.cm__outbox order by topic");
      assert.deepEqual(rows, [
        { topic: "articles/update", handle: "scheduled-article" },
        { topic: "blogs/update", handle: "scheduled-blog" },
        { topic: "pages/update", handle: "scheduled-page" },
      ]);
    } finally {
      await loader.end();
      await pool.end();
      await admin.query(`drop database ${identifier}`);
    }
  } finally {
    await admin.end();
  }
}
