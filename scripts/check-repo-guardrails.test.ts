import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { scanRepoSrc, scanSourceText } from "./check-repo-guardrails.ts";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

describe("check-repo-guardrails", () => {
  test("passes on the current src/ tree", () => {
    assert.deepEqual(scanRepoSrc(REPO_ROOT), []);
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
