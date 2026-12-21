import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { eq } from "drizzle-orm";
import { testDatabase } from "../checkout/test-support.ts";
import { createDb } from "../db/client.ts";
import { govRequests, orgs } from "../db/schema.ts";
import { baseGovernance } from "./base.ts";
import { FakeBase } from "./fake-base.ts";
import type { Actor } from "./port.ts";
import { governed } from "./run.ts";
import type { GovRuntime } from "./run.ts";

test("an unrelated query gets a pool connection while 12 writes report to a slow Base", async (t) => {
  const fixture = await testDatabase("base_pool");
  const { db, pool } = createDb(fixture.url, 3);
  const fake = await new FakeBase().start();
  t.after(async () => {
    await fake.stop();
    await pool.end();
    await fixture.drop();
  });

  const orgId = randomUUID();
  const actor: Actor = { kind: "person", id: randomUUID(), role: "owner", display: "Owner", orgId };
  await db.insert(orgs).values({ id: orgId, name: "Test shop" });
  fake.setRule(orgId, "cm.product.create", { level: 2 });
  const threeReports = Promise.withResolvers<void>();
  const allReports = Promise.withResolvers<void>();
  let reached = 0;
  let inFlight = 0;
  fake.beforeReport = async () => {
    inFlight++;
    if (++reached === 3) threeReports.resolve();
    if (reached === 12) allReports.resolve();
    await delay(2_000);
    inFlight--;
  };
  const rt: GovRuntime = {
    db,
    gov: baseGovernance(db, { url: fake.url, key: fake.agentKey }),
    executors: { "cm.product.create": async () => ({ status: 201, body: { ok: true } }) },
  };
  const writes = Promise.all(Array.from({ length: 12 }, (_, index) => governed(rt, {
    action: "cm.product.create", actor, idempotencyKey: `write-${index}`, params: { title: `Product ${index}` },
  })));
  await Promise.race([threeReports.promise, writes]);
  await Promise.race([allReports.promise, delay(1_000, undefined, { ref: false })]);
  const concurrentReports = inFlight;
  const start = performance.now();
  const query = await pool.query<{ answer: number }>("select 1 as answer");
  const wait = performance.now() - start;
  assert.equal(query.rows[0].answer, 1);
  const results = await writes;
  assert.ok(concurrentReports >= 3, "measure with at least one in-flight report per pool slot");
  assert.ok(results.every((result) => result.kind === "executed"));
  assert.equal(new Set(fake.reports.map((report) => report.id)).size, 12);
  const rows = await db.select().from(govRequests).where(eq(govRequests.orgId, orgId));
  assert.deepEqual(rows.map((row) => row.status), Array(12).fill("executed"));
  t.diagnostic(`Unrelated query took ${wait.toFixed(1)} ms with 12 writes, pool size 3, and ${concurrentReports} reports in flight.`);
  assert.ok(wait < 100, `unrelated query took ${wait.toFixed(1)} ms`);
});
