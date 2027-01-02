import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { scanEnvClassification } from "../src/shop/env-classification.ts";
import { scanRepoSrc, scanSourceText } from "./check-repo-guardrails.ts";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

describe("check-repo-guardrails", () => {
  test("passes on the current src/ tree", () => {
    assert.deepEqual(scanRepoSrc(REPO_ROOT), []);
  });

  test("flags the cache switch before deployment classification", () => {
    const path = "src/checkout/example.ts";
    const findings = scanEnvClassification([{ path, text: "// cache\nprocess.env.ARCHWAY_STOREFRONT_CACHE" }], [], {});
    assert.deepEqual(findings.map(f => [f.file, f.line, f.rule]), [[path, 2, "unclassified-env"]]);
    assert.match(findings[0]!.message, /ARCHWAY_STOREFRONT_CACHE.*src\/shop\/settings\.ts.*SHOP_ENV.*DEPLOYMENT_ENV/);
  });

  test("permits ARCHWAY_SHOP_ORG_ID only inside src/shop/resolve.ts", () => {
    assert.deepEqual(scanEnvClassification([{ path: "src/shop/resolve.ts", text: "process.env.ARCHWAY_SHOP_ORG_ID" }], [], {}), []);
    const findings = scanEnvClassification([{ path: "src/checkout/example.ts", text: "process.env.ARCHWAY_SHOP_ORG_ID" }], [], {});
    assert.deepEqual(findings.map(f => [f.file, f.rule]), [["src/checkout/example.ts", "unclassified-env"]]);
  });

  test("routes direct shop reads through shopSettings", () => {
    const path = "src/checkout/example.ts";
    const findings = scanEnvClassification([{ path, text: "process.env.BRAINTREE_THREE_D_SECURE" }], ["BRAINTREE_THREE_D_SECURE"], {});
    assert.deepEqual(findings.map(f => f.rule), ["shop-env-bypass"]);
    assert.match(findings[0]!.message, /shopSettings\(orgId\)/);
  });

  test("counts tooling reads but ignores comments, tests and database aliases", () => {
    const findings = scanEnvClassification([
      { path: "scripts/bench/example.ts", text: 'env["SHOP_KEY"]' },
      { path: "src/example.ts", text: "// process.env.CACHE" },
      { path: "src/example.test.ts", text: "process.env.CACHE" },
    ], ["SHOP_KEY"], { CACHE: "shared", DATABASE_REPLICA: "alias" });
    assert.deepEqual(findings.map(f => f.rule), ["unused-env"]);
    assert.match(findings[0]!.message, /CACHE/);
  });

  test("test files must share support modules instead of registering another suite", () => {
    const source = [
      'import { fixture } from "./checkout-page.test.ts";',
      'import "./side-effect.test.ts";',
      'export { render } from "./another.test.ts";',
      'export * from "./suite.test.ts";',
      'const load = () => import("./lazy.test.ts");',
      'const helper = require("./helper.test.ts");',
      'import { data } from "./checkout-page-test-support.ts";',
      '// import "./in-a-comment.test.ts";',
      'const example = \'import "./in-a-string.test.ts";\';',
    ].join("\n");
    const findings = scanSourceText("src/checkout/brand-logo.test.ts", source);
    assert.deepEqual(findings.map(f => f.line), [1, 2, 3, 4, 5, 6]);
    assert.ok(findings.every(f => f.rule === "test-import"));
  });

  test("catches test imports through nested generic require calls", () => {
    for (const source of [
      'const mod = require<Record<string, unknown>>("./a.test.ts");',
      'const mod = require<\n  Map<string, Record<string, unknown>>\n>("./a.test.ts");',
      'const mod = \\u0072equire<Record<string, unknown>>("./a.test.ts");',
    ]) {
      const findings = scanSourceText("src/checkout/generic-require.test.ts", source);
      assert.deepEqual(findings.map(f => [f.line, f.rule]), [[1, "test-import"]], source);
    }
    assert.deepEqual(
      scanSourceText("src/checkout/generic-require.test.ts", 'const mod = require<Record<string, unknown>>("./helper.ts");'),
      [],
    );
  });

  test("fails on real past mistakes: raw new URL(req.url).origin in checkout and server handlers", () => {
    const blockSubmitMistake = `
      if (c.req.header("Origin") !== new URL(c.req.url).origin) return deny();
      return c.json({ checkoutUrl: checkoutLink(new URL(c.req.url).origin, token, key) });
    `;
    const checkoutFindings = scanSourceText("src/checkout/new-route.ts", blockSubmitMistake, {
      todayIso: "2026-12-16",
      ceiling: {},
    });
    assert.equal(checkoutFindings.length, 2);
    assert.match(checkoutFindings[0]!.message, /requestPublicOrigin/);
    assert.match(checkoutFindings[0]!.message, /checkoutOrigin/);

    const serverMistake = `return mcpUnauthorized(new URL(req.url).origin, sent);`;
    const serverFindings = scanSourceText("src/server.ts", serverMistake, {
      todayIso: "2026-12-16",
      ceiling: {},
    });
    assert.equal(serverFindings.length, 1);
    assert.equal(serverFindings[0]!.rule, "raw-request-origin");
  });

  test("honors an unexpired inline exception and rejects expired ones", () => {
    const allowed = `
      // guardrail-allow(raw-request-origin): local dev loopback only expires=2027-06-01 approved=mike
      const o = new URL(req.url).origin;
    `;
    assert.deepEqual(scanSourceText("src/dev.ts", allowed, { todayIso: "2026-12-16", ceiling: {} }), []);

    const expired = allowed.replace("expires=2027-06-01", "expires=2026-01-01");
    const findings = scanSourceText("src/dev.ts", expired, { todayIso: "2026-12-16", ceiling: {} });
    assert.ok(findings.some((f) => f.rule === "exception-format"));
    assert.ok(findings.some((f) => f.rule === "raw-request-origin"));
  });
});
