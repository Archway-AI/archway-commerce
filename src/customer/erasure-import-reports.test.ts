// A stored import report can be about a person without naming their address: its entry is keyed by an id, by an address they were merged from or had before,
// or says the address in one text and more about them in another.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { test } from "node:test";
import { gid } from "../format.ts";
import { emptyDrafts } from "../importer/model.ts";
import { readProductsCsv } from "../importer/shopify-csv.ts";
import { orderWorld } from "../orders/test-support.ts";
import { erase, idOf } from "./erasure-test-support.ts";

test("erasure takes every entry about the person out of the import reports, and leaves the others", async () => {
  const w = await orderWorld("erasureimports");
  try {
    const email = "now@zqr-reports.test", oldEmail = "before@zqr-reports.test", mergedEmail = "second@zqr-reports.test";
    const make = async (address: string, extra: Record<string, unknown> = {}) => idOf(await w.ok("POST", "/customers", { email: address, ...extra }, 201));
    const id = await make(oldEmail, { shopifyId: "7700001" });
    const { version } = (await w.admin("GET", `/customers/${id}`)).json;
    await w.ok("PATCH", `/customers/${id}`, { email, expectedVersion: version });
    const mergedId = await make(mergedEmail);
    const otherId = await make("other@zqr-reports.test");
    const legacy = async (customerId: string) => String((await w.t.pool.query("select legacy_id from base.cm__customers where org_id = $1 and id = $2", [w.shop.orgId, customerId])).rows[0].legacy_id);
    const mine = await legacy(id), merged = await legacy(mergedId), theirs = await legacy(otherId);
    await w.ok("POST", "/customers/merge", { customerOneId: id, customerTwoId: mergedId, overrideFields: { customerIdOfEmailToKeep: id } });

    const entry = (ref: string, detail: string, kind = "customer") => ({ kind, ref, action: "error", detail });
    const byId = [mine, gid("Customer", mine), "7700001", merged];
    const byAddress = [mergedEmail, oldEmail];
    const line = { ...entry("customers.csv line 2", `Cannot look up ${email}`), warnings: ["PIIWORDS in another text"] };
    const others = [entry(mine, "kept: a product", "product"), entry(theirs, "kept: another customer"), entry("customers.csv line 3", "kept: another row"), entry(`x${email}`, "kept: a look-alike")];
    const report = {
      items: [...byId, ...byAddress].map((ref) => entry(ref, "PIIWORDS")).concat(line, others),
      errors: [{ ref: "7700001", message: "PIIWORDS" }, { ref: "customers.csv line 3", message: "kept: another row" }],
    };
    // A report with no address in it at all.
    const idOnly = { items: [entry("7700001", "PIIWORDS")], errors: [] };
    const jobs = [report, idOnly].map((stored) => ({ id: randomUUIDv7(), stored }));
    for (const job of jobs) {
      await w.t.pool.query("insert into base.cm__import_jobs (org_id, id, mode, dry_run, report) values ($1, $2, 'files', false, $3)", [w.shop.orgId, job.id, job.stored]);
    }

    await erase(w, id);

    const read = async (jobId: string) => (await w.t.pool.query("select report from base.cm__import_jobs where org_id = $1 and id = $2", [w.shop.orgId, jobId])).rows[0].report;
    const gone = { kind: "customer", ref: "[redacted]", action: "error" };
    assert.deepEqual(await read(jobs[0].id), {
      items: [...byId, ...byAddress].map(() => gone).concat({ kind: "customer", ref: "customers.csv line 2", action: "error" } as typeof gone, others),
      errors: [{ ref: "[redacted]", message: "Customer redacted" }, { ref: "customers.csv line 3", message: "kept: another row" }],
    });
    assert.deepEqual(await read(jobs[1].id), { items: [gone], errors: [] });
  } finally { await w.done(); }
});

// A product's handle can be the same number as a customer's id. An error names the person by id only when it is a customer's error:
// the import records each error's kind, as it does each item's. An error stored before errors had a kind is still taken as a customer's.
test("erasure keeps a product's import error whose handle is the customer's id, and takes the customer's errors by id and by address", async () => {
  const w = await orderWorld("erasureimportkinds");
  try {
    const email = "kinds@zqr-reports.test";
    const id = idOf(await w.ok("POST", "/customers", { email }, 201));
    const legacyId = String((await w.t.pool.query("select legacy_id from base.cm__customers where org_id = $1 and id = $2", [w.shop.orgId, id])).rows[0].legacy_id);
    // The real Shopify product CSV reader, given a product whose handle is that number and whose variants use different option names.
    const drafts = emptyDrafts();
    readProductsCsv(`Handle,Title,Option1 Name,Option1 Value,Price\n${legacyId},Product,Color,Blue,5\n${legacyId},,Size,Large,5`, "CAD", drafts);
    assert.equal(drafts.errors.length, 1);
    const productError = drafts.errors[0];
    const productItem = { kind: "product", ref: legacyId, action: "error", detail: productError.message };
    const report = {
      items: [productItem],
      errors: [
        productError,
        { kind: "customer", ref: legacyId, message: "Customer request failed (HTTP 500)" },
        { kind: "customer", ref: "customers.csv line 2", message: `No customer matched ${email}.` },
        { ref: legacyId, message: "PIIWORDS stored before errors had a kind" },
      ],
    };
    const jobId = randomUUIDv7(), runId = randomUUIDv7();
    await w.t.pool.query("insert into base.cm__import_jobs (org_id, id, mode, dry_run, report) values ($1, $2, 'files', false, $3)", [w.shop.orgId, jobId, report]);
    await w.t.pool.query("insert into base.cm__import_runs (org_id, id, source, format, by, report) values ($1, $2, 'shopify', 'csv', 'operator', $3)", [w.shop.orgId, runId, report]);

    await erase(w, id);

    const expected = {
      items: [productItem],
      errors: [
        productError,
        { kind: "customer", ref: "[redacted]", message: "Customer redacted" },
        { kind: "customer", ref: "customers.csv line 2", message: "Customer redacted" },
        { ref: "[redacted]", message: "Customer redacted" },
      ],
    };
    for (const table of ["cm__import_jobs", "cm__import_runs"]) {
      const [{ report: stored }] = (await w.t.pool.query(`select report from base.${table} where org_id = $1`, [w.shop.orgId])).rows;
      assert.deepEqual(stored, expected, table);
    }
    assert.deepEqual(productError, { kind: "product", ref: legacyId, message: "the variants do not all use the same option names" }, "the reader says what the error is about");
  } finally { await w.done(); }
});
