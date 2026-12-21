// sanitizeHtml is a linear scan that gives the same output as the regex sanitizer it replaced, then balances the tags.
// `referenceSanitize` below is that sanitizer copied from origin/m1/v1 (2dd125c6), with its href rule passed in, so it can check
// the scanner against both the old href rule and the current one. `referenceBalance` is the oracle's extension for the tag stack
// (SANITIZE4): written from the rules in sanitize.ts's `rebuildTags` comment, on the old output's tags, without sharing its code.
// Accepted differences from the unextended oracle, each named in the tests below:
//   1. unbalanced input: stray closing tags dropped, open elements closed at the end, closes inserted where a closing tag
//      matches an element below the top of the stack;
//   2. nesting past MAX_NESTING_DEPTH: the deeper opening tags dropped;
//   3. input that nests as HTML does not allow, where a browser closes an element by itself: a block in an open p, `<li>` in an
//      open li reached through a div, a heading opened directly in a heading, a link in a link, a table in a table outside a
//      cell, anything but `<col>` in a colgroup: the close is written where the browser would make it;
//   4. table parts outside their parent (a `<tr>` in a div, a `<td>` outside a tr): the tag is dropped, as a browser ignores it.
// For balanced input that nests as HTML allows, the output equals the unextended oracle's (the "balanced trees" test).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { escapeHtml } from "../http/html.ts";
import { MAX_NESTING_DEPTH, safeHref, sanitizeHtml } from "./sanitize.ts";
import type { RichTextProfile } from "./sanitize.ts";

// ---- the oracle: sanitizeHtml as of origin/m1/v1 -------------------------------------------------------------------------

const ALLOWED_TAGS = new Set([
  "p", "br", "hr", "strong", "b", "em", "i", "u", "s", "del",
  "code", "pre", "blockquote", "ul", "ol", "li",
  "h1", "h2", "h3", "h4", "h5", "h6", "a", "span", "div",
]);
const VOID_TAGS = new Set(["br", "hr"]);
const STRIP_WITH_CONTENT = /<(script|style|iframe|object|embed|svg|math|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi;
const STRIP_SELF_CLOSING_DANGEROUS = /<(script|style|iframe|object|embed|svg|math|noscript|template)\b[^>]*\/?>/gi;
const COMMENT_RE = /<!--[\s\S]*?-->/g;
const LT_RE = /<(?:\/?([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>)?/g;
const HREF_RE = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
const TARGET_BLANK_RE = /\btarget\s*=\s*(?:"_blank"|'_blank'|_blank)/i;
const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", colon: ":", sol: "/", num: "#", Tab: "\t", NewLine: "\n", nbsp: " " };

function decodeEntities(value: string): string {
  return value.replace(/&(?:#[xX]([0-9a-fA-F]{1,8})|#(\d{1,10})|([A-Za-z][A-Za-z0-9]{1,8}));?/g, (m, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
    if (name !== undefined) return Object.hasOwn(NAMED_ENTITIES, name) && m.endsWith(";") ? NAMED_ENTITIES[name] : m;
    const code = hex !== undefined ? parseInt(hex, 16) : Number(dec);
    return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? "" : String.fromCodePoint(code);
  });
}

const SAME_ORIGIN = "https://shop.invalid";

function referenceSafeHref(raw: string): string | null {
  const trimmed = decodeEntities(raw).trim();
  if (!trimmed) return null;
  try {
    if (/^[/#?]/.test(trimmed)) {
      return !/[\t\n\r\\]/.test(trimmed) && new URL(trimmed, `${SAME_ORIGIN}/`).origin === SAME_ORIGIN ? trimmed : null;
    }
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:" || parsed.protocol === "mailto:") {
      return parsed.href;
    }
  } catch {
    return null;
  }
  return null;
}

function referenceSanitize(raw: string, hrefRule: (raw: string) => string | null = referenceSafeHref): string {
  if (!raw) return "";
  const cleaned = raw
    .replace(COMMENT_RE, "")
    .replace(STRIP_WITH_CONTENT, "")
    .replace(STRIP_SELF_CLOSING_DANGEROUS, "");

  return cleaned.replace(LT_RE, (match, rawTag: string | undefined, rawAttrs: string) => {
    if (rawTag === undefined) return escapeHtml("<");
    const tag = rawTag.toLowerCase();
    if (!ALLOWED_TAGS.has(tag)) return "";
    const isClosing = match.startsWith("</");
    if (isClosing) return VOID_TAGS.has(tag) ? "" : `</${tag}>`;
    if (VOID_TAGS.has(tag)) return `<${tag}>`;
    if (tag === "a") {
      const hrefMatch = HREF_RE.exec(rawAttrs);
      const hrefVal = hrefMatch ? (hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? "") : "";
      const href = hrefRule(hrefVal);
      if (!href) return "<a>";
      const blank = TARGET_BLANK_RE.test(rawAttrs);
      return blank
        ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">`
        : `<a href="${escapeHtml(href)}" rel="noopener noreferrer">`;
    }
    return `<${tag}>`;
  });
}

// ---- the oracle's extension: balance the old output's tags ----------------------------------------------------------------

const VOID = new Set(["br", "hr", "img", "col"]);
const HEADING = /^h[1-6]$/;
const STOPS = /^(?:blockquote|caption|colgroup|dd|dl|dt|h[1-6]|li|ol|pre|table|tbody|td|tfoot|th|thead|tr|ul)$/;
const CLOSES_P = /^(?:blockquote|div|dl|ol|p|ul|h[1-6]|pre|li|dd|dt|table|hr)$/;
const CELL = /^(?:td|th|caption)$/;

/** Balances the tags of `html`, in which every `<` starts a rebuilt tag (the old sanitizer's output, so no table parts). */
function referenceBalance(html: string): string {
  const open: string[] = [];
  const closeTo = (i: number) => open.splice(i).reverse().map((t) => `</${t}>`).join("");
  /** The open element a browser closes when `name` opens, or -1. */
  const closedBy = (name: string): number => {
    if (name === "li" || name === "dd" || name === "dt") {
      const same = name === "li" ? ["li"] : ["dd", "dt"];
      for (let i = open.length - 1; i >= 0 && (same.includes(open[i]) || !STOPS.test(open[i])); i--) if (same.includes(open[i])) return i;
    }
    const p = open.lastIndexOf("p");
    if (CLOSES_P.test(name) && p !== -1 && !open.slice(p).some((t) => /^(?:table|td|th|caption)$/.test(t))) return p;
    if (HEADING.test(name) && HEADING.test(open.at(-1) ?? "")) return open.length - 1;
    const a = open.lastIndexOf("a");
    if (name === "a" && a !== -1 && !open.slice(a).some((t) => CELL.test(t))) return a;
    return -1;
  };
  const out = html.replace(/<(\/?)([a-z0-9]+)([^>]*)>/g, (tag, slash: string, name: string) => {
    if (slash) {
      const i = VOID.has(name) ? -1 : open.lastIndexOf(name);
      return i === -1 ? "" : closeTo(i);
    }
    let before = "";
    for (let i = closedBy(name); i !== -1; i = closedBy(name)) before += closeTo(i);
    if (VOID.has(name)) return before + tag;
    if (open.length >= MAX_NESTING_DEPTH) return before;
    open.push(name);
    return before + tag;
  });
  return out + closeTo(0);
}

const extendedReference = (raw: string, hrefRule?: (raw: string) => string | null) => referenceBalance(referenceSanitize(raw, hrefRule));

// ---- differential fuzz ---------------------------------------------------------------------------------------------------

const BRIEF_TOKENS = ["<", ">", '<a href="', '"', "'", "onerror=", "<!--", "-->", "<script", "</script>", "<style", "&#106;", "\n",
  "a", "b", "x", "p", "<p>", "</p>", "<div>", "<br/>", "<![CDATA["];
// More of what the scanner reads: tag-name edges (`_`, digits, case), every dangerous name, closing tags, attribute syntax, hrefs.
const WIDE_TOKENS = [...BRIEF_TOKENS, "</", "/", "=", " ", "\t", "\0", "_", "1", "A", "<A HREF=", "<SCRIPT>", "</SCRIPT>", "</script >",
  "<style>", "</style>", "</STYLE>", "<iframe", "</iframe>", "<svg/", "</svg>", "<math>", "</math>", "<noscript>", "</noscript>", "<template",
  "</template>", "<object", "<embed", "<scripts>", "<script-x>", "<p_", "<h1>", "</h1>", "<img ", "<b ", "</b>", "<hr/>", "</br>", "target=_blank",
  "href=", "javascript:", "https://ok.test/", "/", "\\", "?", "#", ".", "//evil.com", "&sol;", "&#92;", "&amp;x", "-->", "<!---->", "<!-->", "é"];

function soup(tokens: string[], count: number, seed: number) {
  const next = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32;
  const out: string[] = [];
  for (let i = 0; i < count; i++) out.push(Array.from({ length: 1 + Math.floor(next() * 60) }, () => tokens[Math.floor(next() * tokens.length)]).join(""));
  return out;
}

describe("sanitizeHtml against the regex sanitizer it replaced", () => {
  test("20,000 random strings from the brief's tokens: output identical to origin/m1/v1", () => {
    const inputs = soup(BRIEF_TOKENS, 20_000, 0x5a_17_2e).filter((s) => s.length < 2000);
    assert.equal(inputs.length, 20_000);
    const differ = inputs.filter((s) => sanitizeHtml(s) !== extendedReference(s));
    assert.deepEqual(differ.slice(0, 5).map((s) => ({ input: s, now: sanitizeHtml(s), before: extendedReference(s) })), []);
  });

  test("20,000 random strings from a wider token list: identical but for the href rule, and every href difference is one safeHref now decides differently", () => {
    const inputs = soup(WIDE_TOKENS, 20_000, 0x3c_0f_fe).filter((s) => s.length < 2000);
    assert.equal(inputs.length, 20_000);
    const differ = inputs.filter((s) => sanitizeHtml(s) !== extendedReference(s, safeHref));
    assert.deepEqual(differ.slice(0, 5).map((s) => ({ input: s, now: sanitizeHtml(s), before: extendedReference(s, safeHref) })), []);
  });

  test("hand-picked edges of each pass", () => {
    const CASES = [
      "<!---->x", "<!-->x-->y", "<!-- a --><!-- b", "<!--<!-- -->-->", "<script>a</script >b</script>c", "<SCRIPT>a</sCrIpT>b",
      "<script <b>x</script>", "<scripts>x</scripts>", "<script-x>y</script>", "<style>a</style><style>b", "<svg/onload=x>", "<svg",
      "<template>a<template>b</template>c</template>", "<p_>x", "<p1>x</p1>", "<h1 class=x>t</h1>", "</ p>", "</>", "<>", "<a\0href=/x>y</a>",
      "<pé>x", "<b onclick=x>y</b>", "<a href=/a target=_blank>x</a>", "<a href='/a' href=\"/b\">x</a>", "x>y<z", "<<p>>", "<p<p<p>",
      "<script>", "<script>x</style></script>", "<noscript><p>x</noscript></p>", "<iframe src=x></iframe><p>ok</p>",
    ];
    for (const input of CASES) assert.equal(sanitizeHtml(input), extendedReference(input), JSON.stringify(input));
  });

  test("20,000 random balanced trees that nest as HTML allows: output identical to the unextended origin/m1/v1 oracle", () => {
    let seed = 0x0b_a1_a2;
    const next = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32;
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)];
    const TEXT = ["x", "a < b", " ", "&amp;", "é", "<br>", "<img src=x onerror=alert(1)>", "<script>alert(1)</script>", "<!-- c -->"];
    const INLINE = ["strong", "b", "em", "i", "u", "s", "del", "code", "span"];
    const BLOCK = ["p", "div", "blockquote", "pre", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol"];
    const ATTRS = ["", " class=x", " onclick=alert(1)", " id=faq", " style='color:red'"];
    const A_ATTRS = ["", ' href="/pages/a"', " href=https://ok.test/x target=_blank", ' href="javascript:alert(1)"', " href=mailto:a@b.test"];
    // Content that a browser keeps where it is written: inline elements and text inside headings and inline elements, list items
    // only directly in lists, any block inside div, blockquote and li, no link inside a link. Depth stays well under the cap.
    const tree = (parent: string, depth: number, inLink = parent === "a"): string => {
      if (depth > 12) return pick(TEXT);
      const children = Array.from({ length: Math.floor(next() * 4) }, () => {
        if (parent === "ul" || parent === "ol") return `<li${pick(ATTRS)}>${tree("li", depth + 1, inLink)}</li>`;
        const inlineOnly = depth > 8 || /^(?:h[1-6]|p|pre|a|strong|b|em|i|u|s|del|code|span)$/.test(parent);
        const r = next();
        if (r < 0.3) return pick(TEXT);
        if (r < 0.45 && !inLink) return `<a${pick(A_ATTRS)}>${tree("a", depth + 1, true)}</a>`;
        const name = inlineOnly || r < 0.7 ? pick(INLINE) : pick(BLOCK);
        return `<${name}${pick(ATTRS)}>${tree(name, depth + 1, inLink)}</${name}>`;
      });
      return children.join("");
    };
    const inputs = Array.from({ length: 20_000 }, () => tree("div", 0));
    const differ = inputs.filter((s) => sanitizeHtml(s) !== referenceSanitize(s));
    assert.deepEqual(differ.slice(0, 5).map((s) => ({ input: s, now: sanitizeHtml(s), before: referenceSanitize(s) })), []);
  });

  test("each accepted class of difference on unbalanced or misnested input", () => {
    const CASES: [string, string][] = [
      ['<a href="https://evil.test">click', '<a href="https://evil.test/" rel="noopener noreferrer">click</a>'],
      ["</div><p>x</p>", "<p>x</p>"],
      ["<p>a</div>b</p>", "<p>ab</p>"],
      ["<div><b>x</div>y", "<div><b>x</b></div>y"],
      ["<ul><li>a<div><li>b</li></div></li></ul>", "<ul><li>a<div></div></li><li>b</li></ul>"],
      ["<h1>a<h2>b</h2></h1>", "<h1>a</h1><h2>b</h2>"],
      ["<p>a<div>b</div>c</p>", "<p>a</p><div>b</div>c"],
      ["<p>a<hr>b</p>", "<p>a</p><hr>b"],
      ['<a href="/a">x<span><a href="/b">y</a></span></a>', '<a href="/a" rel="noopener noreferrer">x<span></span></a><a href="/b" rel="noopener noreferrer">y</a>'],
      ["<div>".repeat(70) + "x" + "</div>".repeat(70), "<div>".repeat(MAX_NESTING_DEPTH) + "x" + "</div>".repeat(MAX_NESTING_DEPTH)],
      ["<br></br><hr></hr>", "<br><hr>"],
    ];
    for (const [input, expected] of CASES) {
      assert.equal(sanitizeHtml(input), expected, input);
      assert.equal(sanitizeHtml(expected), expected, `fixed point: ${input}`);
    }
  });
});

// ---- linear time ---------------------------------------------------------------------------------------------------------

describe("sanitizeHtml runs in linear time", () => {
  const PATTERNS = ["<p", "<a ", "<script", '<a href="', "<!--", "<script>", "<style", "<a href='", "<svg/", "</", "<p>x</p>", "<!--x-->",
    "<div>", "</div>", '<a href="/x">', "<a>", "<li>", "<h1>", "<div><span>", '<img src="/a.png" alt=x>'];

  function timeSample(input: string, profile: RichTextProfile) {
    const start = process.threadCpuUsage();
    let runs = 0, ms = 0;
    do {
      sanitizeHtml(input, profile);
      runs++;
      const used = process.threadCpuUsage(start);
      ms = (used.user + used.system) / 1000;
    } while (ms < 30);
    return ms / runs;
  }

  function assertLinear(profile: RichTextProfile, buildInput: (multiple: number) => string) {
    const inputs = [1, 2, 4].map(buildInput);
    for (const input of inputs) sanitizeHtml(input, profile);

    // Rotate which size goes first so the same size does not always follow a large allocation.
    const best = inputs.map(() => Infinity);
    for (let sample = 0; sample < 6; sample++) {
      for (let offset = 0; offset < inputs.length; offset++) {
        const i = (sample + offset) % inputs.length;
        best[i] = Math.min(best[i], timeSample(inputs[i], profile));
      }
    }

    const [one, two, four] = best;
    const timings = best.map((ms) => ms.toFixed(2)).join(", ");
    assert.ok(four < 5_000, `sanitizing the largest input took ${four.toFixed(2)} ms of thread CPU time`);
    // Linear work grows by 2x and 4x. Quadratic work grows by 4x and 16x.
    assert.ok(two < 4 * one && four < 8 * one,
      `expected near-linear growth at 1x, 2x, and 4x, measured ${timings} ms of thread CPU time`);
  }

  for (const profile of ["description", "page"] as const) for (const pattern of PATTERNS) {
    test(`${profile}: ${JSON.stringify(pattern)} repeated grows linearly`, () => {
      assertLinear(profile, (multiple) => pattern.repeat(Math.ceil(100_000 / pattern.length) * multiple));
    });
  }

  test("one `<a` tag full of href attributes stays linear", () => {
    assertLinear("description", (multiple) => `<a ${"href='x href=\"y ".repeat(5_000 * multiple)}>z</a>`);
  });

  test("one `<img` tag full of attributes stays linear in the page profile", () => {
    assertLinear("page", (multiple) => `<img ${"src='/x alt=\"y ".repeat(5_000 * multiple)}>`);
  });
});
