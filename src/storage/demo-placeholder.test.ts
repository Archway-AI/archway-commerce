import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import {
  classifyDemoArtwork,
  DEMO_ARTWORK_KINDS,
  DEMO_PLACEHOLDER_HEADERS,
  demoPlaceholderRoutes,
  escapeXml,
  isValidDemoPlaceholderParams,
  renderDemoPlaceholderSvg,
} from "./demo-placeholder.ts";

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
    assert.ok(svgOther.includes('data-artwork="tee"'));
    assert.ok(svgOther.includes("Classic Tee"));
  });

  test("renders distinct clean-room retail artwork per product category", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["soft-cotton-hoodie-in-clay.svg", "hoodie"],
      ["classic-tee-1.svg", "tee"],
      ["ribbed-beanie-olive.svg", "beanie"],
      ["studio-baseball-cap.svg", "cap"],
      ["minimal-slides-black.svg", "slides"],
      ["acetate-sunglasses.svg", "sunglasses"],
      ["fleece-sweatpants.svg", "sweatpants"],
      ["athletic-shorts-navy.svg", "shorts"],
      ["quilted-jacket-sage.svg", "jacket"],
      ["canvas-tote-natural.svg", "tote"],
      ["ceramic-mug-stone.svg", "vessel"],
    ];

    assert.equal(cases.length, DEMO_ARTWORK_KINDS.length);
    const artworkBodies = new Set<string>();
    for (const [slug, expectedKind] of cases) {
      assert.equal(classifyDemoArtwork(slug.replace(/\.svg$/, "")), expectedKind, slug);
      const svg = renderDemoPlaceholderSvg("products", slug);
      assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 800 800"/);
      assert.ok(svg.endsWith("</svg>"));
      assert.ok(svg.includes(`data-artwork="${expectedKind}"`), `${slug}: expected data-artwork="${expectedKind}"`);
      assert.equal(svg.match(/https?:\/\//gi)?.length, 1, `${slug}: zero external URLs`);
      assert.doesNotMatch(svg, /<script|javascript:|onload=|onerror=|xlink:href/i);
      // Extract the silhouette portion after the ground shadow ellipse and before the caption text.
      const shadowIdx = svg.indexOf('<ellipse cx="400" cy="566"');
      const captionIdx = svg.indexOf('<text x="400" y="640"');
      assert.ok(shadowIdx > 0 && captionIdx > shadowIdx, `${slug}: expected artwork + caption`);
      artworkBodies.add(svg.slice(shadowIdx, captionIdx));
    }
    assert.equal(artworkBodies.size, DEMO_ARTWORK_KINDS.length, "every retail category must render a distinct vector illustration");
  });

  test("escapes titles safely against XML/XSS injection and uses titles for artwork classification", () => {
    const hostile = `<script>alert("xss")</script> & 'Hoodie' > "\x00\x07"`;
    const svg = renderDemoPlaceholderSvg("catalog", "4c8f1a2b3d4e5f60.svg", { title: hostile });
    assert.ok(svg.includes('data-artwork="hoodie"'), "title should classify opaque hash slug into hoodie artwork");
    assert.doesNotMatch(svg, /<script/i, "raw <script tag must never appear in SVG");
    assert.doesNotMatch(svg, /[\u0000-\u001f\u007f]/, "control characters must be stripped");
    assert.ok(svg.includes("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp;"), "angle brackets, quotes, and ampersands must be XML-escaped");
    assert.equal(escapeXml(`A & B <C> "D" 'E'`), "A &amp; B &lt;C&gt; &quot;D&quot; &#39;E&#39;");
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
    const kinds = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const svg = renderDemoPlaceholderSvg("catalog", `item-${i}.svg`);
      assert.ok(svg.startsWith("<svg ") && svg.endsWith("</svg>"));
      assert.equal(svg.includes("undefined"), false);
      assert.equal(svg.includes("NaN"), false);
      const kindMatch = /data-artwork="([a-z]+)"/.exec(svg);
      assert.ok(kindMatch?.[1]);
      kinds.add(kindMatch[1]);
      rendered.add(svg);
    }
    assert.ok(rendered.size >= 30, `expected high visual diversity across 40 slugs, got ${rendered.size} unique SVGs`);
    assert.ok(kinds.size >= 8, `expected broad retail category spread across opaque slugs, got ${kinds.size}`);
  });

  test("returns deterministic strong ETag, 304 on If-None-Match, and br/gzip negotiation", async () => {
    const url = "http://127.0.0.1:4318/media/demo/catalog/etag-demo.svg";
    const plain = await app.request(url);
    assert.equal(plain.status, 200);
    const plainEtag = plain.headers.get("etag");
    assert.match(plainEtag ?? "", /^"[a-f0-9]{24}"$/);
    assert.match(plain.headers.get("vary") ?? "", /\bAccept-Encoding\b/i);
    const expectedSvg = await plain.text();

    // Conditional request with matching ETag returns 304 with empty body.
    const notMod = await app.request(url, { headers: { "if-none-match": plainEtag! } });
    assert.equal(notMod.status, 304);
    assert.equal(notMod.headers.get("etag"), plainEtag);
    assert.equal(await notMod.text(), "");

    // Same stem with another extension produces the exact same ETag.
    const asPng = await app.request("http://127.0.0.1:4318/media/demo/catalog/etag-demo.png");
    assert.equal(asPng.headers.get("etag"), plainEtag);

    // Brotli and gzip negotiation compress accurately and support conditional 304.
    const brRes = await app.request(url, { headers: { "accept-encoding": "gzip, br" } });
    assert.equal(brRes.status, 200);
    assert.equal(brRes.headers.get("content-encoding"), "br");
    const brEtag = brRes.headers.get("etag");
    assert.match(brEtag ?? "", /^"[a-f0-9]{24}-br"$/);
    const brBuf = Buffer.from(await brRes.arrayBuffer());
    assert.ok(brBuf.byteLength < Buffer.byteLength(expectedSvg));
    assert.equal(brotliDecompressSync(brBuf).toString("utf8"), expectedSvg);
    assert.equal((await app.request(url, { headers: { "accept-encoding": "br", "if-none-match": brEtag! } })).status, 304);

    const gzRes = await app.request(url, { headers: { "accept-encoding": "gzip, br;q=0" } });
    assert.equal(gzRes.status, 200);
    assert.equal(gzRes.headers.get("content-encoding"), "gzip");
    assert.equal(gunzipSync(Buffer.from(await gzRes.arrayBuffer())).toString("utf8"), expectedSvg);
  });
});
