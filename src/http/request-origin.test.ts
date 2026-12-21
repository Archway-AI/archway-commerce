import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isAllowedBrowserOrigin, requestPublicOrigin } from "./request-origin.ts";

describe("requestPublicOrigin", () => {
  test("normalizes the HTTPS default port while preserving other ports", () => {
    for (const [port, origin] of [["443", "https://shop.example"], ["8443", "https://shop.example:8443"]]) {
      const req = new Request(`http://shop.example:${port}/checkouts/blocks`, {
        headers: { origin, "x-forwarded-proto": "https, http" },
      });
      assert.equal(requestPublicOrigin(req), origin);
      assert.equal(isAllowedBrowserOrigin(req), true);
      req.headers.set("origin", "https://shop.example:443");
      assert.equal(isAllowedBrowserOrigin(req), false);
      req.headers.set("origin", "https://other.example");
      assert.equal(isAllowedBrowserOrigin(req), false);
    }
  });

  test("upgrades http to https when X-Forwarded-Proto is https", () => {
    const req = new Request("http://api.shop.example/customer/api/mcp", {
      headers: { "x-forwarded-proto": "https, http" },
    });
    assert.equal(requestPublicOrigin(req), "https://api.shop.example");
  });

  test("never downgrades https to http and ignores X-Forwarded-Host", () => {
    const req = new Request("https://api.shop.example/customer/api/mcp", {
      headers: { "x-forwarded-proto": "http", "x-forwarded-host": "evil.example" },
    });
    assert.equal(requestPublicOrigin(req), "https://api.shop.example");
  });

  test("preserves direct local http origin when no TLS proxy header is set", () => {
    const req = new Request("http://127.0.0.1:4318/customer/api/mcp");
    assert.equal(requestPublicOrigin(req), "http://127.0.0.1:4318");
  });
});

describe("isAllowedBrowserOrigin", () => {
  test("accepts https browser origin behind a TLS-terminating proxy", () => {
    const req = new Request("http://shop.example/checkouts/blocks", {
      method: "POST",
      headers: { origin: "https://shop.example" },
    });
    assert.equal(isAllowedBrowserOrigin(req), true);
  });

  test("accepts storefront-proxied canonical shop origin", () => {
    const req = new Request("http://127.0.0.1:4300/checkouts/blocks", {
      method: "POST",
      headers: { origin: "https://storefront.example" },
    });
    assert.equal(isAllowedBrowserOrigin(req, ["https://storefront.example"]), true);
  });

  test("rejects missing, null, cross-site, and http downgrade origins", () => {
    const missing = new Request("https://shop.example/checkouts/blocks", { method: "POST" });
    assert.equal(isAllowedBrowserOrigin(missing), false);

    const nullOrigin = new Request("https://shop.example/checkouts/blocks", {
      method: "POST",
      headers: { origin: "null" },
    });
    assert.equal(isAllowedBrowserOrigin(nullOrigin), false);

    const evil = new Request("http://shop.example/checkouts/blocks", {
      method: "POST",
      headers: { origin: "https://evil.example" },
    });
    assert.equal(isAllowedBrowserOrigin(evil, ["https://storefront.example"]), false);

    const downgrade = new Request("https://shop.example/checkouts/blocks", {
      method: "POST",
      headers: { origin: "http://shop.example" },
    });
    assert.equal(isAllowedBrowserOrigin(downgrade), false);
  });
});
