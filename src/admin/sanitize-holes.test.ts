import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parse } from "parse5";
import { sanitizeHtml } from "./sanitize.ts";

const ALLOWED = new Set([
  "p", "br", "hr", "strong", "b", "em", "i", "u", "s", "del", "code", "pre", "blockquote", "ul", "ol", "li",
  "h1", "h2", "h3", "h4", "h5", "h6", "a", "span", "div",
]);
const KEPT_TAG = /^<(?:\/?(?:p|br|hr|strong|b|em|i|u|s|del|code|pre|blockquote|ul|ol|li|h[1-6]|span|div|a)|a href="[^"<>]*"(?: target="_blank")? rel="noopener noreferrer")>/;

type Node = { nodeName: string; tagName?: string; attrs?: { name: string; value: string }[]; childNodes?: Node[]; value?: string };

/** A relative href a browser follows to another origin; one it cannot parse goes nowhere. */
const offSite = (href: string) => (URL.parse(href, "https://shop.invalid/")?.origin ?? "https://shop.invalid") !== "https://shop.invalid";

/** What a browser builds from the sanitized HTML placed inside a storefront wrapper, as the reviewer did; one line per problem. */
function problems(out: string): string[] {
  const doc = parse(`<div class="desc">${out}</div><p>footer</p>`) as unknown as Node;
  const found: string[] = [];
  const body = doc.childNodes?.find((n) => n.nodeName === "html")?.childNodes?.find((n) => n.nodeName === "body");
  const [wrapper, footer, ...extra] = body?.childNodes ?? [];
  const text = (n: Node): string => n.value ?? (n.childNodes ?? []).map(text).join("");
  if (footer?.tagName !== "p" || text(footer) !== "footer" || extra.length) found.push("the footer after the wrapper is not intact");
  const visit = (n: Node) => {
    if (n.nodeName === "#comment") found.push("comment");
    if (n.tagName && !ALLOWED.has(n.tagName)) found.push(`element <${n.tagName}>`);
    for (const { name, value } of n !== wrapper ? n.attrs ?? [] : []) {
      if (!["href", "target", "rel"].includes(name) || n.tagName !== "a") found.push(`attribute ${name} on <${n.tagName}>`);
      if (name === "href" && !/^(?:https?:|mailto:)/i.test(value.trim()) && offSite(value)) found.push(`href ${value}`);
    }
    for (const c of n.childNodes ?? []) visit(c);
  };
  for (const n of body?.childNodes ?? []) visit(n);
  return found;
}

/** Every `<` left in the output starts a tag the sanitizer rebuilds. */
const strayLt = (out: string) => [...out.matchAll(/</g)].map((m) => out.slice(m.index)).filter((rest) => !KEPT_TAG.test(rest));

const assertSafe = (input: string) => {
  const out = sanitizeHtml(input);
  assert.deepEqual(problems(out), [], `${JSON.stringify(input)} -> ${JSON.stringify(out)}`);
  assert.deepEqual(strayLt(out), [], `${JSON.stringify(input)} -> ${JSON.stringify(out)}`);
  assert.equal(sanitizeHtml(out), out, `not idempotent: ${JSON.stringify(input)}`);
};

describe("sanitizeHtml with an unterminated or malformed `<`", () => {
  const HOLES = [
    `<p>hi</p><img src=x onerror=alert(1) `,
    `<p>hi</p><a href="https://ok.test" onmouseover="alert(1)"`,
    `<p>hi</p><!--`,
    `<p>hi</p><!-- <p>still text`,
    `<p>a</p><img src=x onerror=alert(1) <p>b</p>`,
    `<p>x</p><b`,
    `<p>x</p><`,
    `<p>x</p></`,
    `<p>x</p></p`,
    `<!DOCTYPE html`,
    `<!doctype html><p>x</p>`,
    `<?xml version="1.0"?><p>x</p>`,
    `<?php echo 1`,
    `<![CDATA[<img src=x onerror=alert(1)>]]>`,
    `<![CDATA[`,
    `<script>alert(1)`,
    `<script`,
    `<style>p{}`,
    `<style`,
    `<scr\0ipt>alert(1)</script>`,
    `<img\0 src=x onerror=alert(1)`,
    `<img\nsrc=x onerror=alert(1)`,
    `<a\nhref="javascript:alert(1)">x</a>`,
    `<p\0 onclick=alert(1)>x</p>`,
    `<svg/onload=alert(1)`,
    `<<img src=x onerror=alert(1)>`,
    `<p <img src=x onerror=alert(1)>x</p>`,
    `<!-- --!><img src=x onerror=alert(1)>`,
    `<!--><img src=x onerror=alert(1)>`,
    `<a href="https://ok.test">x</a><a href="javascript:alert(1)" `,
  ];

  for (const input of HOLES) test(`safe after wrapping: ${JSON.stringify(input)}`, () => { assertSafe(input); });

  test("a lone `<` in text survives as escaped text", () => {
    assert.equal(sanitizeHtml("a < b"), "a &lt; b");
    assert.equal(sanitizeHtml("<p>1 < 2 and 3 <4</p>"), "<p>1 &lt; 2 and 3 &lt;4</p>");
    assert.equal(sanitizeHtml("x <"), "x &lt;");
  });

  test("an unterminated tag at the end becomes visible text, not markup", () => {
    assert.equal(sanitizeHtml(`<p>hi</p><img src=x onerror=alert(1) `), "<p>hi</p>&lt;img src=x onerror=alert(1) ");
    assert.equal(sanitizeHtml(`<p>x</p><b`), "<p>x</p>&lt;b");
  });

  test("an unterminated comment is text: its content is sanitized and shown, not hidden", () => {
    assert.equal(sanitizeHtml(`<p>hi</p><!-- <b>note</b><img src=x onerror=alert(1)>`), "<p>hi</p>&lt;!-- <b>note</b>");
  });

  test("complete comments and dangerous elements are still removed", () => {
    assert.equal(sanitizeHtml(`<p>a<!-- hidden --></p><script>alert(1)</script><p>b</p>`), "<p>a</p><p>b</p>");
  });
});

describe("sanitizeHtml relative hrefs that a browser resolves off-site", () => {
  const link = (href: string) => `<p><a href="${href}">x</a></p>`;
  const hrefOf = (html: string) => /<a href="([^"]*)"/.exec(html)?.[1] ?? null;

  const REFUSED = [
    "/\\evil.com", "/\\/evil.com", "/\t/evil.com", "/\n/evil.com", "/\r/evil.com", "/&Tab;/evil.com", "/&NewLine;/evil.com",
    "/&#92;evil.com", "/&#x5C;evil.com", "//evil.com", "/&sol;evil.com", "&sol;/evil.com", " //evil.com", "\\\\evil.com", "/&#9;/evil.com",
    // A path that resolves to `//…`, which a server or router that normalises paths may redirect off-site.
    "/.//evil.com", "/..//evil.com", "/%2e%2e/%2e%2e//evil.com", "/a/.%2e//evil.com", "/./&sol;evil.com", "/%2F/evil.com", "/%5c/evil.com",
    // A backslash in the path, even when a query or fragment follows.
    "/a\\b?q=1", "/\\evil.com#x", "/search\\?q=a",
  ];
  for (const href of REFUSED) {
    test(`refused: ${JSON.stringify(href)}`, () => {
      const out = sanitizeHtml(link(href));
      assert.equal(hrefOf(out), null, out);
      assert.ok(!/evil/.test(out.replace(/>x</, "")), out);
    });
  }

  const KEPT: [string, string][] = [
    ["/ok/path?a=1&b=2", "/ok/path?a=1&amp;b=2"],
    ["/ok/path?a=1&amp;b=2", "/ok/path?a=1&amp;b=2"],
    ["#top", "#top"],
    ["?page=2", "?page=2"],
    ["/kids'-guide", "/kids&#39;-guide"],
    ["/pages/about", "/pages/about"],
    ["https://shop.test/a", "https://shop.test/a"],
    ["mailto:hi@shop.test", "mailto:hi@shop.test"],
    // A backslash in the query or fragment is kept as browsers keep it: literally, and the path is unchanged.
    ["/search?q=a\\b", "/search?q=a\\b"],
    ["#size\\guide", "#size\\guide"],
    ["?q=a\\b#c\\d", "?q=a\\b#c\\d"],
    ["/search?q=a&#92;b", "/search?q=a\\b"],
    ["/a/./b//c", "/a/./b//c"],
  ];
  for (const [href, expected] of KEPT) {
    test(`kept: ${JSON.stringify(href)}`, () => {
      const out = sanitizeHtml(link(href));
      assert.equal(hrefOf(out), expected);
      assert.equal(sanitizeHtml(out), out);
    });
  }
});

describe("sanitizeHtml on random token soup", () => {
  const TOKENS = ["<", ">", "</", "/", '<a href="', '"', "'", "onerror=", "<!--", "-->", "&#106;", "&lt;", "\n", "\t", "\0", " ", "=",
    "a", "b", "p", "x", "img", "script", "style", "javascript:", "alert(1)", "<p>", "</p>", "<b>", "<!", "<?", "]]>", "\\", "//evil.com", "https://ok.test/"];
  const HREF_TOKENS = ["/", "/", "\\", "\t", "\n", "\r", " ", "&Tab;", "&NewLine;", "&#9;", "&#92;", "&#x5C;", "&sol;", "&#47;", "evil.com", "ok", "#", "?",
    "&amp;", "&", "'", ":", "javascript:", "&#106;", "http:", "https:", "@", "%2F", "%5C", "."];

  test("5,000 strings: every `<` begins a kept tag, the wrapped page is clean, and a second pass changes nothing", () => {
    let seed = 0x5a17_2e; // fixed seed so a failure replays
    const next = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32;
    const soup = (tokens: string[], max: number) => Array.from({ length: 1 + Math.floor(next() * max) }, () => tokens[Math.floor(next() * tokens.length)]).join("");
    for (let i = 0; i < 5000; i++) {
      assertSafe(i % 2 ? soup(TOKENS, 24) : `<p><a href="${soup(HREF_TOKENS, 8)}">x</a></p>`);
    }
  });
});
