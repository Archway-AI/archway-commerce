import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { seedShop } from "../checkout/test-support.ts";
import { mockShop } from "../content/test-support.ts";
import { readInputs } from "./files.ts";
import { runImport } from "./run.ts";

const email = "legacy+buyer@example.test";
const encoded = encodeURIComponent(email);
const csv = `Email,First Name\n${email},Buyer\n`;

test("customer import errors identify the source row without copying contact details", async () => {
  const bulk = JSON.stringify({ id: "gid://shopify/Customer/981", email });
  for (const inputs of [{ customers: [csv] }, { bulk: [bulk] }]) {
    const { drafts } = readInputs(inputs, "USD", (input) => input);
    const report = await runImport(drafts, {
      dryRun: true, by: "test",
      api: { call: async () => ({ status: 403, json: { error: `Cannot look up ${email}` } }) },
    });
    assert.equal(report.counts.customer?.error, 1);
    assert.ok(report.items[0].ref);
    const stored = JSON.stringify(report).toLowerCase();
    assert.equal(stored.includes(email), false);
    assert.equal(stored.includes(encoded.toLowerCase()), false);
  }
});

test("import job downloads and stored legacy diagnostics respect customer erasure", async (t) => {
  const shop = await mockShop("impreport");
  try {
    const job = await shop.ok("POST", "/import-jobs", { mode: "files", files: { customers: [csv] }, dryRun: false }, 201);
    const path = `/import-jobs/${job.id}/report`;
    for (let i = 0; i < 100 && (await shop.admin("GET", path)).status === 409; i++) await setTimeout(25);
    const fresh = await shop.ok("GET", path);
    assert.equal(fresh.json.counts.customer.create, 1);
    await t.test("a newly downloaded report uses a non-personal customer reference", () => {
      assert.equal(JSON.stringify(fresh).includes(email), false);
    });
    const product = { kind: "product", ref: "ceramic-cup", action: "create" };
    const similarCustomers = [`jo${email}`, `jo.${email}`, `jo=${email}`, `'${email}`, `${email}.shop`];
    const otherItems = similarCustomers.map((ref) => ({ kind: "customer", ref, action: "error", detail: "Keep this diagnostic" }));
    const otherErrors = similarCustomers.map((ref) => ({ ref: "customers.csv", message: `GET /customers?email=${encodeURIComponent(ref)}: 403` }));
    const subjectErrors = [
      `GET /customers?email=${encoded}: 403`,
      `GET https://shop.test/customers?scope=org&email=${encoded}&format=json`,
      `Unknown customer <${email}>.`,
      `Unknown customer '${email}'.`,
      `No customer matched ${email}.`,
    ].map((message) => ({ ref: "customers.csv line 2", message }));
    const legacy = { ...fresh.json, items: [
      { kind: "customer", ref: email.toUpperCase(), action: "error", detail: "Buyer has a bad phone number" },
      product,
      ...otherItems,
    ], errors: [...subjectErrors, ...otherErrors] };
    await shop.pool.query("update base.cm__import_jobs set report=$3 where org_id=$1 and id=$2", [shop.orgId, job.id, legacy]);
    const other = await seedShop(shop.db);
    await shop.pool.query("insert into base.cm__import_jobs(org_id,id,mode,dry_run,report) values ($1,$2,'files',false,$3)", [other.orgId, job.id, legacy]);
    const runId = randomUUID();
    const diagnostics = { errors: legacy.errors, warnings: [`${email}: incomplete address`, "unrelated warning"] };
    await shop.pool.query("insert into base.cm__import_runs(org_id,id,source,format,by,report) values ($1,$2,'shopify','csv','operator',$3)", [shop.orgId, runId, diagnostics]);
    const customer = (await shop.ok("GET", `/customers?email=${encoded}`)).customer;
    await shop.ok("POST", `/customers/${customer.id}/privacy/redact`, { by: "ops", force: true });
    const downloaded = await shop.ok("GET", path);
    const run = await shop.one("select report from base.cm__import_runs where org_id=$1 and id=$2", [shop.orgId, runId]);
    const stored = await shop.one("select report from base.cm__import_jobs where org_id=$1 and id=$2", [shop.orgId, job.id]);
    assert.deepEqual(stored.report, downloaded.json);
    assert.deepEqual(downloaded.json.items.slice(2), otherItems);
    assert.deepEqual(downloaded.json.errors.slice(subjectErrors.length), otherErrors);
    assert.deepEqual(run.report.errors.slice(subjectErrors.length), otherErrors);
    const after = JSON.stringify([
      downloaded.json.items[0], downloaded.json.errors.slice(0, subjectErrors.length),
      run.report.errors.slice(0, subjectErrors.length), run.report.warnings,
    ]).toLowerCase();
    assert.equal(after.includes(email), false);
    assert.equal(after.includes(encoded.toLowerCase()), false);
    assert.equal(after.includes("buyer has a bad phone number"), false);
    assert.deepEqual(downloaded.json.items[1], product);
    assert.ok(run.report.warnings.includes("unrelated warning"));
    const unchanged = await shop.one("select report from base.cm__import_jobs where org_id=$1 and id=$2", [other.orgId, job.id]);
    assert.deepEqual(unchanged.report, legacy);
  } finally {
    await shop.dropAll();
  }
});
