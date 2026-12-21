import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import { adminRoutes } from "../admin/routes.ts";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { createKey } from "../governance/keys.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { emptyDrafts } from "./model.ts";
import { readProductsCsv } from "./shopify-csv.ts";

const OWNER = testKey("import-job-owner");
const SOURCE_DOMAIN = "fixture.myshopify.com";
const CSV = "Handle,Title,Variant SKU,Variant Price,Status\njob-mug,Job mug,JOB-MUG,12.00,active\n";

async function until<T>(read: () => Promise<T>, found: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 100; ++i) {
    const value = await read();
    if (found(value)) return value;
    await setTimeout(20);
  }
  assert.fail("import job did not reach the expected state");
}

test("an authorized Shopify import runs in the background, reports progress and can be replayed", async () => {
  const t = await testDatabase("jobs");
  const releaseSource = Promise.withResolvers<void>();
  let finish: (() => Promise<unknown>) | undefined;
  try {
    const shop = await seedShop(t.db);
    const other = await seedShop(t.db);
    await seedKey(t.db, shop.orgId, OWNER);
    const otherOwner = testKey("import-job-other-owner");
    await seedKey(t.db, other.orgId, otherOwner);
    const staff = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Import staff" });
    const agent = await createKey(t.db, { orgId: shop.orgId, kind: "agent", onBehalfOf: staff.id, display: "Import agent" });
    let sourceReads = 0;
    const app = adminRoutes(t.db, {
      loadShopifyImport: async (domain, accessToken, currency, phase) => {
        assert.equal(domain, SOURCE_DOMAIN);
        sourceReads++;
        if (typeof accessToken !== "string") {
          assert.deepEqual(accessToken, { clientId: "fixture-app", clientSecret: "fixture-app-secret" });
          throw new Error(accessToken.clientSecret);
        }
        if (accessToken === "fixture-failed-token") throw new Error(accessToken);
        await phase("products");
        await releaseSource.promise;
        const drafts = emptyDrafts();
        readProductsCsv(CSV, currency, drafts);
        return drafts;
      },
    });
    const request = async (path: string, body?: unknown, { orgId = shop.orgId, key = OWNER, requestId = "test-import" } = {}) => {
      const result = await app.request(`/admin/v1/orgs/${orgId}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "idempotency-key": requestId },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: result.status, body: await result.json().catch(() => ({})) as any };
    };
    const accessToken = "fixture-access-token";
    const source = { mode: "shopify", shopDomain: SOURCE_DOMAIN, accessToken, dryRun: false };
    assert.equal((await request("/import-jobs", source, { key: agent.key })).status, 403);
    assert.equal((await request("/import-jobs", { ...source, shopDomain: "not-shopify.test" })).status, 400);
    const queued = await request("/import-jobs", source);
    assert.equal(queued.status, 201);
    const path = `/import-jobs/${queued.body.id}`;
    finish = () => until(() => request(path), (result) => ["completed", "failed"].includes(result.body.status));
    const running = await until(() => request(path), (result) => result.body.stage === "products");
    assert.equal(running.body.status, "running");
    assert.equal((await request(path, undefined, { orgId: other.orgId, key: otherOwner })).status, 404);
    assert.equal((await request(`${path}/report`, undefined, { key: agent.key })).status, 403);
    assert.equal((await request("/import-jobs", source)).body.id, queued.body.id);
    releaseSource.resolve();
    const complete = await until(() => request(path), (result) => ["completed", "failed"].includes(result.body.status));
    assert.equal(complete.body.status, "completed", JSON.stringify(complete.body));
    assert.equal(complete.body.completed, complete.body.total);
    const report = await request(`${path}/report`);
    assert.equal(report.body.json.counts.product.create, 1);
    assert.match(report.body.text, /job-mug/);
    assert.equal(report.body.json.checklist.length, 4);
    assert.match(report.body.text, /Stripe Tax/);
    assert.equal((await request("/products?handle=job-mug")).body.product.title, "Job mug");
    assert.equal((await request("/import-jobs", source)).body.id, queued.body.id);
    assert.equal(sourceReads, 1);
    const { rows: [state] } = await t.pool.query<{ secrets: boolean; action_count: number; topic_count: number }>(`select
      exists(select 1 from base.cm__gov_requests where org_id = $1 and params::text like '%' || $2 || '%') as secrets,
      (select count(*)::int from base.cm__gov_requests where org_id = $1 and action = 'cm.import.start') as action_count,
      (select count(*)::int from base.cm__outbox where org_id = $1 and topic in ('imports/queue', 'imports/complete')) as topic_count`, [shop.orgId, accessToken]);
    assert.deepEqual(state, { secrets: false, action_count: 1, topic_count: 2 });
    const files = { mode: "files", dryRun: true, files: { products: [CSV.replaceAll("job-mug", "preview-mug").replaceAll("JOB-MUG", "PREVIEW-MUG")] } };
    const csvJob = await request("/import-jobs", files, { requestId: "test-preview" });
    assert.equal(csvJob.status, 201);
    const csvPath = `/import-jobs/${csvJob.body.id}`;
    const preview = await until(() => request(csvPath), (result) => ["completed", "failed"].includes(result.body.status));
    assert.equal(preview.body.status, "completed", JSON.stringify(preview.body));
    assert.equal((await request(`${csvPath}/report`)).body.json.counts.product.create, 1);
    assert.equal((await request("/products?handle=preview-mug")).body.product, null);

    const broken = await request("/import-jobs", { ...source, accessToken: "fixture-failed-token" }, { requestId: "test-failed-source" });
    assert.equal(broken.status, 201);
    const brokenPath = `/import-jobs/${broken.body.id}`;
    await until(() => request(brokenPath), (result) => result.body.status === "failed");
    const brokenReport = await request(`${brokenPath}/report`);
    assert.equal(brokenReport.body.json.counts.source.error, 1);
    assert.equal(JSON.stringify(brokenReport.body).includes("fixture-failed-token"), false);

    const appSource = { mode: "shopify", shopDomain: SOURCE_DOMAIN, clientId: "fixture-app", clientSecret: "fixture-app-secret", dryRun: true };
    for (const invalid of [{ ...appSource, clientId: "" }, { ...appSource, clientSecret: undefined }, { ...appSource, accessToken }]) {
      assert.equal((await request("/import-jobs", invalid, { requestId: "invalid-grant" })).status, 400);
    }
    const job = await request("/import-jobs", appSource, { requestId: "test-client-credentials" });
    assert.equal(job.status, 201);
    const jobPath = `/import-jobs/${job.body.id}`;
    await until(() => request(jobPath), (result) => result.body.status === "failed");
    assert.equal(sourceReads, 3);
    assert.equal(JSON.stringify((await request(jobPath + "/report")).body).includes(appSource.clientSecret), false);
    const { rows: [saved] } = await t.pool.query(`select
      exists(select 1 from base.cm__gov_requests where org_id = $1 and params::text like '%' || $2 || '%') or
      exists(select 1 from base.cm__import_jobs where org_id = $1 and report::text like '%' || $2 || '%') or
      exists(select 1 from base.cm__outbox where org_id = $1 and payload::text like '%' || $2 || '%') as leaked`, [shop.orgId, appSource.clientSecret]);
    assert.deepEqual(saved, { leaked: false });
  } finally {
    releaseSource.resolve();
    await finish?.().catch(() => undefined);
    await t.drop();
  }
});
