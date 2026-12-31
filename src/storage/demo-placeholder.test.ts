import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DEMO_PLACEHOLDER_HEADERS, demoPlaceholderRoutes, isValidDemoPlaceholderParams, renderDemoPlaceholderSvg } from "./demo-placeholder.ts";

describe("demoPlaceholderRoutes", () => {
  const app = demoPlaceholderRoutes();

  test("serves a deterministic, well-formed SVG with strict security and caching headers", async () => {
    const first = await app.request("http://127.0.0.1:4318/media/demo/catalog/4c8f1a2b3d4e5f60.svg");
    const second = await app.request("http://127.0.0.1:4318/media/demo/catalog/4c8f1a2b3d4e5f60.svg");
    const asJpg = await app.request("http://127.0.0.1:4318/media/demo/catalog/4c8f1a2b3d4e5f60.jpg");
    const other = await app.request("http://127.0.0.1:4318/media/demo/products/classic-tee-1.png");
    const webp = await app.request("http://127.0.0.1:4318/media/demo/content/hero_banner.webp");

    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(asJpg.status, 200);
    assert.equal(other.status, 200);
    assert.equal(webp.status, 200);

    for (const [header, expected] of Object.entries(DEMO_PLACEHOLDER_HEADERS)) {
      assert.equal(first.headers.get(header), expected, `expected ${header} header`);
    }

    const svg1 = await first.text();
    const svg2 = await second.text();
    const svgJpg = await asJpg.text();
    const svgOther = await other.text();

    assert.match(svg1, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 800 800"/);
    assert.ok(svg1.endsWith("</svg>"));
    assert.doesNotMatch(svg1, /<script|javascript:|onload=|onerror=|xlink:href|url\(https?:/i);
    assert.equal(svg1.match(/https?:\/\//gi)?.length, 1, "only the SVG XML namespace URL may appear");
    assert.equal(svg1, svg2, "same folder and slug must render identically");
    assert.equal(svg1, svgJpg, "same stem with different allowed extension renders identically");
    assert.notEqual(svg1, svgOther, "distinct slugs produce distinct SVGs");
  });

  test("supports HEAD requests without a body", async () => {
    const res = await app.request("http://127.0.0.1:4318/media/demo/products/hoodie-1.svg", { method: "HEAD" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/svg+xml; charset=utf-8");
    assert.equal(res.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal(await res.text(), "");
  });

  test("rejects invalid folders, extensions, uppercase characters, oversize segments, and traversal attempts", async () => {
    const invalidPaths = [
      "/media/demo/Catalog/tee-1.svg",
      "/media/demo/catalog/Tee-1.svg",
      "/media/demo/catalog/tee-1.html",
      "/media/demo/catalog/tee-1.gif",
      "/media/demo/catalog/tee-1",
      "/media/demo/catalog/.svg",
      "/media/demo/catalog/a.b.svg",
      "/media/demo/catalog/%2e%2e.svg",
      "/media/demo/%2e%2e/tee-1.svg",
      "/media/demo/catalog/..%2Fsecret.svg",
      `/media/demo/${"a".repeat(81)}/tee-1.svg`,
      `/media/demo/catalog/${"a".repeat(77)}.svg`,
      "/media/demo/bad%20folder/tee-1.svg",
      "/media/demo/catalog/tee%3Cscript%3E.svg",
    ];

    for (const path of invalidPaths) {
      const res = await app.request(`http://127.0.0.1:4318${path}`);
      assert.ok(res.status === 400 || res.status === 404, `${path}: expected 400 or 404, got ${res.status}`);
      if (res.status === 400) {
        assert.equal(res.headers.get("cache-control"), "no-store");
        assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      }
    }

    // Extra nested path segments do not match the route at all.
    const nested = await app.request("http://127.0.0.1:4318/media/demo/catalog/sub/tee-1.svg");
    assert.equal(nested.status, 404);
  });

  test("validates parameter boundaries directly", () => {
    assert.equal(isValidDemoPlaceholderParams("a".repeat(80), `${"b".repeat(76)}.svg`), true);
    assert.equal(isValidDemoPlaceholderParams("a".repeat(81), "ok.svg"), false);
    assert.equal(isValidDemoPlaceholderParams("catalog", `${"b".repeat(77)}.svg`), false);
    assert.equal(isValidDemoPlaceholderParams("../etc", "passwd.svg"), false);
    assert.equal(isValidDemoPlaceholderParams("catalog", "../passwd.svg"), false);
    assert.throws(() => renderDemoPlaceholderSvg("bad/folder", "ok.svg"), /Invalid demo placeholder parameters/);
  });

  test("generates distinct, valid SVGs across many catalog slugs", () => {
    const rendered = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const svg = renderDemoPlaceholderSvg("catalog", `item-${i}.svg`);
      assert.ok(svg.startsWith("<svg ") && svg.endsWith("</svg>"));
      assert.equal(svg.includes("undefined"), false);
      assert.equal(svg.includes("NaN"), false);
      rendered.add(svg);
    }
    assert.ok(rendered.size >= 30, `expected high visual diversity across 40 slugs, got ${rendered.size} unique SVGs`);
  });
});
