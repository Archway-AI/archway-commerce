import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { CATEGORIES, buildCompatibilityMatrix } from "./generate-compatibility-matrix.ts";
import type { Matrix } from "./generate-compatibility-matrix.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("compatibility matrix", () => {
  let matrix: Matrix;
  before(async () => {
    matrix = await buildCompatibilityMatrix();
  });

  it("matches the committed document", () => {
    assert.equal(readFileSync(join(root, "docs/compatibility-matrix.md"), "utf8"), matrix.markdown);
  });

  it("is deterministic", async () => {
    assert.equal((await buildCompatibilityMatrix()).markdown, matrix.markdown);
  });

  it("passes --check on the committed document", () => {
    const run = spawnSync(process.execPath, ["scripts/generate-compatibility-matrix.ts", "--check"], { cwd: root, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
  });

  it("counts every SDL root field exactly once", () => {
    for (const [surface, total] of Object.entries(matrix.sdlCounts)) {
      const own = matrix.fields.filter((f) => f.surface === surface);
      assert.equal(own.length, total, surface);
      assert.equal(new Set(own.map((f) => `${f.kind}.${f.name}`)).size, total, `${surface} has a duplicated root field`);
      const summed = CATEGORIES.reduce((n, c) => n + matrix.counts[surface as keyof typeof matrix.counts][c], 0);
      assert.equal(summed, total, `${surface} category counts do not sum to the SDL total`);
    }
  });

  it("refuses every unresolved Storefront root and never reports one as implemented", () => {
    const refused = ["customerAccessTokenCreate", "shopPayPaymentRequestSessionCreate", "shopPayPaymentRequestSessionSubmit"];
    for (const name of [...refused, "cartPaymentRequestSessionCreate"]) {
      const field = matrix.fields.find((f) => f.surface === "Storefront" && f.name === name);
      if (!field && name === "cartPaymentRequestSessionCreate") continue;
      assert.equal(field?.category, "explicitly_refused", name);
    }
    const storefront = matrix.fields.filter((f) => f.surface === "Storefront");
    assert.ok(storefront.filter((f) => f.category === "explicitly_refused").length >= refused.length);
    assert.equal(storefront.filter((f) => f.category === "schema_only").length, 0);
    for (const f of storefront.filter((x) => x.detail.startsWith("UNSUPPORTED_OPERATION"))) assert.equal(f.category, "explicitly_refused", f.name);
  });

  it("classifies password sign-in roots as refused", () => {
    for (const name of ["customerAccessTokenCreate", "customerRecover", "customerReset", "customerActivate"]) {
      assert.equal(matrix.fields.find((f) => f.surface === "Storefront" && f.name === name)?.category, "explicitly_refused", name);
    }
  });

  it("marks fenced workflow roots as conditionally supported", () => {
    const category = (surface: string, name: string) => matrix.fields.find((f) => f.surface === surface && f.name === name)?.category;
    assert.equal(category("Admin GraphQL", "returnProcess"), "conditionally_supported");
    assert.equal(category("Admin GraphQL", "refundCreate"), "conditionally_supported");
    assert.equal(category("Storefront", "cartSubmitForCompletion"), "conditionally_supported");
    assert.equal(category("Customer Account", "orderRequestReturn"), "conditionally_supported");
  });

  it("classifies operations with argument-level rejections as conditionally_supported and names the rejected argument", () => {
    const fieldOf = (surface: string, name: string) => matrix.fields.find((f) => f.surface === surface && f.name === name);
    const hold = fieldOf("Admin GraphQL", "fulfillmentOrderHold");
    assert.equal(hold?.category, "conditionally_supported");
    assert.match(hold?.detail ?? "", /notifyMerchant/);

    const refund = fieldOf("Admin GraphQL", "refundCreate");
    assert.equal(refund?.category, "conditionally_supported");
    assert.match(refund?.detail ?? "", /processedAt/);
    assert.match(refund?.detail ?? "", /refundMethods/);

    const decline = fieldOf("Admin GraphQL", "returnDeclineRequest");
    assert.equal(decline?.category, "conditionally_supported");
    assert.match(decline?.detail ?? "", /notifyCustomer/);

    const productCreate = fieldOf("Admin GraphQL", "productCreate");
    assert.equal(productCreate?.category, "conditionally_supported");
    assert.match(productCreate?.detail ?? "", /giftCard/);

    const cartCreate = fieldOf("Storefront", "cartCreate");
    assert.equal(cartCreate?.category, "conditionally_supported");
    assert.match(cartCreate?.detail ?? "", /sourceName/);
  });

  it("lists the API version aliases", () => {
    for (const version of ["2026-01", "2026-04", "2026-07", "2026-10"]) {
      assert.match(matrix.markdown, new RegExp(`\\| \`${version}\` \\| \`2026-10\` \\|`));
    }
  });

  it("documents the operational limits", () => {
    for (const row of [
      "Exchanges refused",
      "Item refunds and returns refused after an edit",
      "Multi-payment return limit",
      "returnProcess exchange and shipping-refund limits",
      "Paid Storefront cart completion goes through checkout",
      "Customer passwords do not migrate",
      "Subscription payment token migration limits",
    ]) {
      assert.ok(matrix.markdown.includes(`| ${row} |`), row);
    }
  });

  it("carries no timestamps or revisions", () => {
    assert.doesNotMatch(matrix.markdown, /\b[0-9a-f]{40}\b|T\d\d:\d\d:\d\d/);
  });
});
