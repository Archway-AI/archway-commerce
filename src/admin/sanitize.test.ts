import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { sanitizeHtml } from "./sanitize.ts";

const link = (href: string, quote = '"') => `<p><a href=${quote}${href}${quote}>x</a></p>`;
const hrefOf = (html: string) => /<a href="([^"]*)"/.exec(html)?.[1] ?? null;

describe("sanitizeHtml link hrefs", () => {
  test("an apostrophe in an href survives a second save", () => {
    const once = sanitizeHtml(link("/pages/kids'-guide"));
    assert.equal(hrefOf(once), "/pages/kids&#39;-guide");
    assert.equal(sanitizeHtml(once), once);
  });

  test("an encoded ampersand in an href is not encoded again on the first save", () => {
    assert.equal(hrefOf(sanitizeHtml(link("https://shop.test/search?a=1&amp;b=2"))), "https://shop.test/search?a=1&amp;b=2");
    assert.equal(hrefOf(sanitizeHtml(link("https://shop.test/search?a=1&b=2"))), "https://shop.test/search?a=1&amp;b=2");
  });

  test("encoded javascript: URLs stay refused", () => {
    for (const href of ["javascript:alert(1)", "javascript&#58;alert(1)", "javascript&colon;alert(1)", "&#106;avascript:alert(1)", "&#x6A;avascript:alert(1)", "jav&#x09;ascript:alert(1)", "jav&#9;ascript:alert(1)", " JavaScript:alert(1)", "data:text/html,<b>"]) {
      const out = sanitizeHtml(link(href));
      assert.equal(hrefOf(out), null, href);
      assert.ok(!/javascript/i.test(out), href);
    }
  });

  const CASES = [
    "/pages/kids'-guide",
    "/pages/kids&#39;-guide",
    "/pages/kids&apos;-guide",
    "/pages/kids&amp;#39;-guide",
    "/a&b",
    "/a&amp;b",
    "/a&amp;amp;b",
    "/a&quot;b",
    "/a&lt;b&gt;",
    "/a&unknownentity;b",
    "/a&#0;b",
    "#top's",
    "https://shop.test/search?a=1&b=2",
    "https://shop.test/search?a=1&amp;b=2",
    "https://shop.test/it's?q=\"x\"",
    "https://shop.test/q?x=&#34;y&#34;",
    "https://shop.test/a%27b",
    "mailto:o'brien@shop.test?subject=Hi&amp;body=There",
    "http://shop.test/&#x26;",
    "javascript:alert('x')",
    "javascript&#58;alert(1)",
  ];

  test("sanitizing is idempotent for every href case", () => {
    for (const href of CASES) {
      for (const quote of ['"', "'"]) {
        if (href.includes(quote)) continue;
        const once = sanitizeHtml(link(href, quote));
        assert.equal(sanitizeHtml(once), once, `${quote}${href}${quote}`);
      }
    }
  });
});
