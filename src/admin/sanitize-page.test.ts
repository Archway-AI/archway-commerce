// The page/policy/article profile's allow-list, and what a browser builds from either profile's output inside a storefront wrapper.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parse } from "parse5";
import { MAX_NESTING_DEPTH, sanitizeHtml } from "./sanitize.ts";
import type { RichTextProfile } from "./sanitize.ts";

const DESCRIPTION_TAGS = ["p", "br", "hr", "strong", "b", "em", "i", "u", "s", "del", "code", "pre", "blockquote", "ul", "ol", "li",
  "h1", "h2", "h3", "h4", "h5", "h6", "a", "span", "div"];
const PAGE_TAGS = [...DESCRIPTION_TAGS, "img", "table", "caption", "thead", "tbody", "tfoot", "tr", "colgroup", "col", "td", "th", "sup", "sub", "dl", "dt", "dd"];
const ALLOWED: Record<RichTextProfile, { tags: Set<string>; attrs: Record<string, string[]> }> = {
  description: { tags: new Set(DESCRIPTION_TAGS), attrs: { a: ["href", "target", "rel"] } },
  page: {
    tags: new Set(PAGE_TAGS),
    attrs: { a: ["href", "target", "rel"], img: ["src", "alt", "width", "height", "loading"], td: ["colspan", "rowspan"], th: ["colspan", "rowspan", "scope"],
      ...Object.fromEntries(["h1", "h2", "h3", "h4", "h5", "h6"].map((h) => [h, ["id"]])) },
  },
};

type Node = { nodeName: string; tagName?: string; attrs?: { name: string; value: string }[]; childNodes?: Node[]; value?: string };

const SHOP = "https://shop.invalid";
const offSite = (url: string) => (URL.parse(url, `${SHOP}/`)?.origin ?? SHOP) !== SHOP;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
/** The page profile's class: 1 to 16 tokens of a strict alphabet, single spaces, at most 256 characters (S4-R2). */
const SAFE_CLASS = (v: string) => v.length <= 256 && /^[A-Za-z_][A-Za-z0-9_-]{0,63}(?: [A-Za-z_][A-Za-z0-9_-]{0,63}){0,15}$/.test(v);

/** What a browser builds from `out` inside a storefront wrapper, with and without a doctype (quirks mode); one line per problem. */
function problems(out: string, profile: RichTextProfile): string[] {
  const found: string[] = [];
  for (const doctype of ["", "<!doctype html>"]) {
    const doc = parse(`${doctype}<div class="desc">${out}</div><p>footer</p>`) as unknown as Node;
    const body = doc.childNodes?.find((n) => n.nodeName === "html")?.childNodes?.find((n) => n.nodeName === "body");
    const [wrapper, footer, ...extra] = body?.childNodes ?? [];
    // The footer holds exactly its text: no link or other element from the sanitized HTML was carried into it.
    if (wrapper?.tagName !== "div" || footer?.tagName !== "p" || footer.childNodes?.length !== 1 || footer.childNodes[0].value !== "footer" || extra.length) {
      found.push(`${doctype || "quirks"}: the wrapper or the footer after it is not intact`);
    }
    const visit = (n: Node) => {
      if (n.nodeName === "#comment") found.push("comment");
      if (n.tagName && !ALLOWED[profile].tags.has(n.tagName)) found.push(`element <${n.tagName}>`);
      for (const { name, value } of n !== wrapper ? n.attrs ?? [] : []) {
        const classOk = name === "class" && profile === "page";
        if (!classOk && !(ALLOWED[profile].attrs[n.tagName!] ?? []).includes(name)) found.push(`attribute ${name} on <${n.tagName}>`);
        if (classOk && !SAFE_CLASS(value)) found.push(`class ${JSON.stringify(value)}`);
        if (name === "href" || name === "src") {
          if (/^\s*(?:javascript|data|vbscript):/i.test(value)) found.push(`${name} ${value}`);
          const external = /^(?:https?:|mailto:)/i.test(value.trim()) || (name === "href" && profile === "page" && /^tel:[0-9+\-.() ]+$/.test(value));
          if (!external && offSite(value)) found.push(`${name} ${value} goes off-site`);
        }
        if (name === "src" && !/^(?:https?:\/\/|\/(?![/\\]))/i.test(value)) found.push(`img src ${value}`);
        if (name === "id" && !SAFE_ID.test(value)) found.push(`id ${value}`);
        if (/^on/i.test(name) || name === "style" || (name === "class" && profile !== "page") || name === "srcset" || name.startsWith("data-")) found.push(`attribute ${name}`);
      }
      for (const c of n.childNodes ?? []) visit(c);
    };
    for (const n of wrapper?.childNodes ?? []) visit(n);
  }
  return found;
}

// ---- tree agreement: the tree our output string describes is the tree a browser builds from it ----------------------------------

type Tree = { name: string; attrs: string[]; children: (Tree | string)[]; implied?: boolean };
const VOID = new Set(["br", "hr", "img", "col"]);
const decodeText = (t: string) => t.replace(/&(lt|gt|amp|quot|#39);/g, (_, e: string) => ({ lt: "<", gt: ">", amp: "&", quot: '"', "#39": "'" })[e]!);

/** The tree our output describes (every `<` in it starts a tag, and its tags are balanced). A row directly in a table and a col
 * directly in a table get the tbody and colgroup a browser adds: those two differences are benign. */
function describedTree(html: string): Tree {
  const root: Tree = { name: "div", attrs: [], children: [] }, stack = [root];
  for (const m of html.matchAll(/<(\/?)([a-z0-9]+)([^>]*)>|([^<]+)/g)) {
    const top = stack.at(-1)!;
    if (m[4] !== undefined) top.children.push(decodeText(m[4]));
    else if (m[1]) stack.pop();
    else {
      const node: Tree = { name: m[2], attrs: [...m[3].matchAll(/([a-z-]+)="([^"]*)"/g)].map((a) => `${a[1]}=${decodeText(a[2])}`), children: [] };
      top.children.push(node);
      if (!VOID.has(m[2])) stack.push(node);
    }
  }
  const imply = (n: Tree) => {
    if (n.name === "table") {
      const out: (Tree | string)[] = [];
      for (const c of n.children) {
        const want = typeof c === "string" ? null : c.name === "tr" ? "tbody" : c.name === "col" ? "colgroup" : null;
        const last = out.at(-1);
        if (want && typeof last === "object" && last.implied && last.name === want) last.children.push(c);
        else if (want) out.push({ name: want, attrs: [], children: [c], implied: true });
        else if (typeof c === "string" && !c.trim() && typeof last === "object" && last.implied) last.children.push(c);
        else out.push(c);
      }
      n.children = out;
    }
    for (const c of n.children) if (typeof c === "object") imply(c);
  };
  imply(root);
  return root;
}

/** The wrapper's tree as parse5 (the HTML tree builder) builds it, comments left out. */
function builtTree(html: string, doctype: boolean): Tree {
  const doc = parse(`${doctype ? "<!doctype html>" : ""}<div>${html}</div>`) as unknown as Node;
  const body = doc.childNodes!.find((n) => n.nodeName === "html")!.childNodes!.find((n) => n.nodeName === "body")!;
  const convert = (n: Node): Tree | string => n.nodeName === "#text" ? n.value! :
    { name: n.tagName!, attrs: (n.attrs ?? []).map((a) => `${a.name}=${a.value}`), children: (n.childNodes ?? []).filter((c) => c.nodeName !== "#comment").map(convert) };
  return convert(body.childNodes![0]) as Tree;
}

/** A tree as one string: elements with their attributes, and text with whitespace collapsed (whitespace-only text left out). */
function shape(n: Tree | string): string {
  if (typeof n === "string") return "#" + n;
  const kids: string[] = [];
  for (const c of n.children.map(shape)) {
    if (c.startsWith("#") && kids.at(-1)?.startsWith("#")) kids[kids.length - 1] += c.slice(1);
    else kids.push(c);
  }
  const shown = kids.map((k) => (k.startsWith("#") ? k.replace(/\s+/g, " ").trim() : k)).filter((k) => k !== "#" && k !== "# " && k !== "");
  return `<${[n.name, ...n.attrs].join(" ")}>${shown.join("|")}</${n.name}>`;
}

/** Null when a browser builds the tree our output describes, with and without a doctype; else the two shapes. */
function treeDifference(out: string): string | null {
  const described = shape(describedTree(out));
  for (const doctype of [true, false]) {
    const built = shape(builtTree(out, doctype));
    if (built !== described) return `${doctype ? "" : "quirks "}described ${described}\n built ${built}`;
  }
  return null;
}

const assertSafe = (input: string, profile: RichTextProfile) => {
  const out = sanitizeHtml(input, profile);
  assert.deepEqual(problems(out, profile), [], `${profile} ${JSON.stringify(input)} -> ${JSON.stringify(out)}`);
  assert.equal(sanitizeHtml(out, profile), out, `not a fixed point: ${profile} ${JSON.stringify(input)}`);
};

describe("the page profile keeps what pages and policies hold", () => {
  const page = (html: string) => sanitizeHtml(html, "page");

  test("images: an absolute http(s) or same-origin src, alt, bounded width and height, loading=lazy, class; nothing else", () => {
    assert.equal(page(`<img src="https://cdn.test/a.png" alt="A &amp; B" width="640" height=480 loading=LAZY class=x style="x" onerror=alert(1) srcset="a 1x">`),
      `<img class="x" src="https://cdn.test/a.png" alt="A &amp; B" width="640" height="480" loading="lazy">`);
    assert.equal(page(`<img src=/files/a.png>`), `<img src="/files/a.png">`);
    assert.equal(page(`<img src="/a.png" width="99999" height="-1" loading="eager">`), `<img src="/a.png">`);
    for (const src of ["javascript:alert(1)", "data:image/png;base64,AAAA", "/\\evil.test/a.png", "a.png", "files/x.png", "#x", "?x", " jav&#x09;ascript:x", "vbscript:x", "ftp://x/a.png",
      "///evil.test/a.png", "//\\evil.test/a.png", "// evil.test/a.png", "//\tevil.test/a.png", "//&#9;evil.test/a.png", "//\u0001evil.test/a.png", "//"]) {
      assert.equal(page(`<p><img src="${src}" alt=x></p>`), "<p></p>", JSON.stringify(src));
    }
    // A protocol-relative src (older Shopify page HTML) is read as https, for images only; a link keeps refusing it.
    assert.equal(page(`<img src="//cdn.shopify.com/s/files/1/a.png?v=1&amp;w=2">`), `<img src="https://cdn.shopify.com/s/files/1/a.png?v=1&amp;w=2">`);
    assert.equal(page(`<a href="//cdn.shopify.com/a.png">x</a>`), "<a>x</a>");
    assert.equal(page(`<img alt="no src">`), "");
  });

  test("tables keep their structure and only colspan, rowspan (1 to 99), th scope and class", () => {
    const table = `<table class="t" style="w"><caption>Sizes</caption><colgroup><col span=2></colgroup><thead><tr><th scope="col" colspan="2" width=1>Size</th></tr></thead>` +
      `<tbody><tr><td rowspan=3 onclick=x>S</td><td colspan="100">36</td></tr></tbody><tfoot><tr><td scope=row>f</td></tr></tfoot></table>`;
    assert.equal(page(table), `<table class="t"><caption>Sizes</caption><colgroup><col></colgroup><thead><tr><th colspan="2" scope="col">Size</th></tr></thead>` +
      `<tbody><tr><td rowspan="3">S</td><td>36</td></tr></tbody><tfoot><tr><td>f</td></tr></tfoot></table>`);
  });

  test("a table part closes the open one as a browser does, and a cell gets an implied row", () => {
    const CASES: [string, string][] = [
      ["<table><tr><td>A<td>B</tr><tr><td>C<td>D</table>", "<table><tr><td>A</td><td>B</td></tr><tr><td>C</td><td>D</td></tr></table>"],
      ["<table><thead><tr><th>Plan</th></tr><tbody><tr><td>Basic", "<table><thead><tr><th>Plan</th></tr></thead><tbody><tr><td>Basic</td></tr></tbody></table>"],
      ["<table><caption>x<tr><td>y", "<table><caption>x</caption><tr><td>y</td></tr></table>"],
      ["<table><tr><th>a<td>b<th>c", "<table><tr><th>a</th><td>b</td><th>c</th></tr></table>"],
      ["<table><tbody><tr><td>a<tfoot><tr><td>f", "<table><tbody><tr><td>a</td></tr></tbody><tfoot><tr><td>f</td></tr></tfoot></table>"],
      ["<table><colgroup><col><col><tbody><tr><td>a", "<table><colgroup><col><col></colgroup><tbody><tr><td>a</td></tr></tbody></table>"],
      ["<table><tr><td><div>a<tr><td>b", "<table><tr><td><div>a</div></td></tr><tr><td>b</td></tr></table>"],
      ["<table><td>x</td></table>", "<table><tr><td>x</td></tr></table>"],
      ["<table><tbody><th>h", "<table><tbody><tr><th>h</th></tr></tbody></table>"],
      ["<table><tr><td><table><tr><td>in</table>out<td>2", "<table><tr><td><table><tr><td>in</td></tr></table>out</td><td>2</td></tr></table>"],
    ];
    for (const [input, expected] of CASES) {
      assert.equal(page(input), expected, input);
      assert.equal(page(expected), expected, `fixed point: ${input}`);
    }
  });

  test("text and non-table tags directly in a table's structure are written after the table, as a browser would move them", () => {
    const CASES: [string, string][] = [
      ["<table><", "<table></table>&lt;"],
      ["<table><div>x</div></table>", "<table></table>x"],
      ["<table>a<tr>b<td>c</td>d</tr>e</table>f", "<table><tr><td>c</td></tr></table>abdef"],
      ["<table><tr><img src=/a.png><br><td>c</table>", '<table><tr><td>c</td></tr></table><img src="/a.png"><br>'],
      ["<table><colgroup>x<col></table>", "<table><colgroup><col></colgroup></table>x"],
      ["<table> <tr> <td> c </td> </tr> </table>", "<table> <tr> <td> c </td> </tr> </table>"],
      ["<div>".repeat(62) + "<table><tr><td>x</table>", "<div>".repeat(62) + "x" + "</div>".repeat(62)],
    ];
    for (const [input, expected] of CASES) {
      assert.equal(page(input), expected, input);
      assert.equal(page(expected), expected, `fixed point: ${input}`);
      assert.equal(treeDifference(expected), null, input);
    }
  });

  test("heading ids: safe slugs only, and none that names a global the storefront reads", () => {
    assert.equal(page(`<h2 id="faq">FAQ</h2><p><a href="#faq">FAQ</a></p>`), `<h2 id="faq">FAQ</h2><p><a href="#faq" rel="noopener noreferrer">FAQ</a></p>`);
    assert.equal(page(`<h3 id=Size_guide-2>x</h3>`), `<h3 id="Size_guide-2">x</h3>`);
    for (const id of ["__proto__", "__x", "a b", "a&quot;b", "x".repeat(65), "", "-a", "_a", ".a", "a:b", "a/b", "é"]) {
      assert.equal(page(`<h2 id="${id}">x</h2>`), "<h2>x</h2>", id);
    }
    // A digit start and dots are valid ids and keep their `#` links working.
    for (const id of ["1-shipping", "returns.section", "2024", "a.b-c_d", "x".repeat(64)]) assert.equal(page(`<h2 id="${id}">x</h2>`), `<h2 id="${id}">x</h2>`, id);
    assert.equal(page(`<p id="faq">x</p><div id=faq>y</div>`), "<p>x</p><div>y</div>");
  });

  test("every reserved id is refused in any ASCII case, and so is any shopify- id", () => {
    const REFUSED = [
      // round 0
      "constructor", "prototype", "toString", "valueOf", "hasOwnProperty", "window", "self", "top", "parent", "frames", "opener", "location", "document",
      "cookie", "domain", "name", "origin", "length", "status", "closed", "history", "navigator", "localStorage", "sessionStorage", "alert", "confirm",
      "eval", "fetch", "setTimeout", "body", "head", "forms", "images", "links", "scripts", "defaultView", "archwayConsent", "analytics", "jQuery",
      // third-party globals set with `w[x] = w[x] || …`, and module-system names
      "googletag", "ttq", "ga", "gtag", "dataLayer", "fbq", "klaviyo", "_learnq", "pintrk", "snaptr", "rdt", "twq", "uetq", "heap", "hj", "clarity",
      "mixpanel", "amplitude", "posthog", "Intercom", "Sentry", "paypal", "Klarna", "Shopify", "ShopifyAnalytics", "Stripe",
      "process", "global", "module", "exports", "define", "require",
      // theme landmarks
      "main", "MainContent", "content", "header", "footer", "nav", "navigation", "menu", "search", "cart", "cart-drawer", "checkout", "root", "app",
      // ids this repo's checkout and thanks pages look up from script, and the Stripe mount points
      "checkout-root", "checkout-form", "thanks-root", "pending-root", "pending-auto", "pending-text", "pending-title", "payment-element", "express-element",
      "shopify-section-header", "Shopify-x",
    ];
    for (const id of REFUSED) for (const variant of [id, id.toUpperCase(), id.toLowerCase()]) {
      assert.equal(page(`<h2 id="${variant}">x</h2>`), "<h2>x</h2>", variant);
    }
    assert.equal(page(`<h2 id="main-features">x</h2>`), `<h2 id="main-features">x</h2>`);
  });

  test("class (page profile only): 1 to 16 strict tokens, at most 256 characters, else the whole attribute is dropped", () => {
    const KEPT: [string, string][] = [
      [`<h2 class="rich-text__heading rte hxl">L</h2>`, `<h2 class="rich-text__heading rte hxl">L</h2>`], // getPage--1bdfe7a6e4.json
      [`<p class="Upper CASE _x">x</p>`, `<p class="Upper CASE _x">x</p>`],
      [`<p class="  a\t\nb  ">x</p>`, `<p class="a b">x</p>`], // whitespace collapsed to one space
      [`<p class="a b" class="c">x</p>`, `<p class="a b">x</p>`], // the first class wins, as in a browser
      [`<p class="a&#32;b">x</p>`, `<p class="a b">x</p>`], // entities decoded first, as a browser reads the value
      [`<p class=${"a".repeat(64)}>x</p>`, `<p class="${"a".repeat(64)}">x</p>`],
      [`<p class="${Array.from({ length: 16 }, (_, i) => `t${i}`).join(" ")}">x</p>`, `<p class="${Array.from({ length: 16 }, (_, i) => `t${i}`).join(" ")}">x</p>`],
      [`<h2 class=a id=faq>x</h2>`, `<h2 class="a" id="faq">x</h2>`],
      [`<img class=a src=/a.png alt=x>`, `<img class="a" src="/a.png" alt="x">`],
      [`<table class=t><tr class=r><td class=c colspan=2>x</td></tr></table>`, `<table class="t"><tr class="r"><td class="c" colspan="2">x</td></tr></table>`],
      [`<a class=btn href="/x">x</a>`, `<a class="btn" href="/x" rel="noopener noreferrer">x</a>`],
    ];
    for (const [input, expected] of KEPT) {
      assert.equal(page(input), expected, input);
      assert.equal(page(expected), expected, `fixed point: ${input}`);
    }
    const DROPPED = [
      `class=""`, `class`, `class="   "`, `class="${"a".repeat(65)}"`, `class="${Array.from({ length: 17 }, (_, i) => `t${i}`).join(" ")}"`,
      `class="${Array.from({ length: 16 }, (_, i) => `t${i}`.padEnd(16, "x")).join(" ")}"`, // 16 tokens, 271 characters
      `class="a:b"`, `class="a.b"`, `class="1a"`, `class="-a"`, `class="a,b"`, `class="a;b"`, `class="é"`, `class="a/b"`, `class="a&lt;b"`,
      `class="a&quot;b"`, `class='x" onmouseover=alert(1) y'`, `class="a\u00a0b"`, `class="a\u000bb"`, `class="{}"`, `class="a b:c"`,
    ];
    for (const attrs of DROPPED) assert.equal(page(`<p ${attrs}>x</p>`), `<p>x</p>`, attrs);
    // A quote ends the value as a browser reads it: what follows is another attribute, and is dropped.
    assert.equal(page(`<p class="x" onmouseover=alert(1) y">x</p>`), `<p class="x">x</p>`);
    // An element whose own rule drops it is not brought back by a class.
    assert.equal(page(`<img class=a>`), "");
    // The description profile (product and collection descriptions) still drops class, and style is dropped everywhere.
    assert.equal(sanitizeHtml(`<h2 class="rich-text__heading rte hxl">L</h2><p class=a style="color:red">x</p>`, "description"), "<h2>L</h2><p>x</p>");
    assert.equal(page(`<p class=a style="color:red" data-mce-fragment="1">x</p>`), `<p class="a">x</p>`);
  });

  test("phone links, sup, sub and definition lists", () => {
    assert.equal(page(`<a href="tel:+1 (555) 010-0199">Call</a>`), `<a href="tel:+1 (555) 010-0199" rel="noopener noreferrer">Call</a>`);
    for (const href of ["tel:", "tel:abc", "tel:+1;ext=2", "tel:" + "1".repeat(33), "tel:()", "tel:1<2"]) assert.equal(page(`<a href="${href}">x</a>`), "<a>x</a>", href);
    assert.equal(page(`<p>H<sub>2</sub>O, x<sup>2</sup></p><dl><dt>A</dt><dd>B</dd></dl>`), `<p>H<sub>2</sub>O, x<sup>2</sup></p><dl><dt>A</dt><dd>B</dd></dl>`);
  });

  test("embeds, media, forms, svg and math stay out", () => {
    assert.equal(page(`<iframe src="https://yt.test/x"></iframe><video src=x><source src=y></video><audio>a</audio><embed src=x><object data=x></object>` +
      `<form action=x><input name=a><button>b</button><select><option>c</option></select><textarea>d</textarea></form><svg><a href=x>e</a></svg><math>f</math><style>p{}</style>`),
    `abcd`);
  });

  test("the description profile keeps today's rules: none of the page additions", () => {
    const input = `<h2 id="faq">x</h2><img src="/a.png"><table><tr><td colspan=2>c</td></tr></table><sup>1</sup><dl><dt>t</dt></dl><a href="tel:123">p</a>`;
    assert.equal(sanitizeHtml(input), `<h2>x</h2>c1t<a>p</a>`);
  });
});

describe("balanced output in a storefront wrapper", () => {
  const HOSTILE = [
    `<a href="https://evil.test">click`,
    `<p>x</p></div><p>after</p>`,
    `</div></div></div><a href="https://evil.test">x`,
    `<b><a href="https://evil.test">x</b>y`,
    `<ul><li><div><li>x</li></div></li></ul></div>`,
    `<h3><div><h1><h2>x</h2></h1></div></h3></div>`,
    `<table><div><table><tr><td>x</td></tr></table></div></table></div>`,
    `<p><a href="https://evil.test">x<div>y</div>z`,
    `<dl><dt><div><dd>x</dd></div></dt></dl></div>`,
    `<a href="https://evil.test"><table><tr><td>x</a>y`,
    "<div>".repeat(MAX_NESTING_DEPTH + 10) + "x" + "</div>".repeat(MAX_NESTING_DEPTH + 20),
    "<a href='https://evil.test'>".repeat(100) + "x",
  ];
  for (const input of HOSTILE) {
    test(`safe in both profiles: ${JSON.stringify(input.slice(0, 80))}`, () => {
      assertSafe(input, "description");
      assertSafe(input, "page");
    });
  }

  test("an unclosed link is closed where the sanitized HTML ends, and a stray closing tag is dropped", () => {
    assert.equal(sanitizeHtml(`<a href="https://evil.test">click`), `<a href="https://evil.test/" rel="noopener noreferrer">click</a>`);
    assert.equal(sanitizeHtml(`<p>x</p></div>`, "page"), `<p>x</p>`);
  });

  const TOKENS = ["<p>", "</p>", "<div>", "</div>", "<li>", "</li>", "<ul>", "</ul>", "<ol>", "<dl>", "<dt>", "<dd>", "</dd>", "<h1>", "<h2 id=faq>", "</h1>", "</h2>",
    "<table>", "</table>", "<tr>", "</tr>", "<td colspan=2>", "</td>", "<th scope=col>", "<thead>", "<tbody>", "</tbody>", "<caption>", "</caption>", "<colgroup>", "<col>",
    "<a href=https://evil.test/>", '<a href="/x">', "</a>", "<a href=tel:123>", "<b>", "</b>", "<i>", "</i>", "<span>", "</span>", "<pre>", "</pre>", "<blockquote>",
    "<img src=/a.png alt=x>", "<img src=//evil.test/x>", "<br>", "<hr>", "<sup>", "</sup>", "x", "y", " ", "<script>alert(1)</script>", "<!-- c -->", "<", "&amp;",
    "<p onclick=alert(1)>", "<em style=x>", "</strong>", "<strong>", "<code>", "<h3 id=__proto__>",
    '<h2 class="rich-text__heading rte hxl">', "<p class=a class=b>", '<td class="x&quot;y">', "<span class='a\tb'>", '<div class="a<b">', "<li class=>"];

  test("20,000 random tag soups in the page profile: a browser builds exactly the tree the output describes (before S4-R1: 21% did not)", () => {
    let seed = 0x3e_44_19;
    const next = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32;
    const TABLE_TOKENS = [...TOKENS, "<td>", "<tfoot>", "</thead>", "<table>", "<tr>", "<td>"];
    const bad: string[] = [];
    for (let i = 0; i < 20_000; i++) {
      const input = Array.from({ length: 1 + Math.floor(next() * 40) }, () => TABLE_TOKENS[Math.floor(next() * TABLE_TOKENS.length)]).join("");
      const out = sanitizeHtml(input, "page");
      const difference = treeDifference(out);
      if (difference) bad.push(`${JSON.stringify(input)} -> ${JSON.stringify(out)}: ${difference}`);
    }
    assert.deepEqual(bad.slice(0, 3), []);
  });

  test("20,000 random tag soups per profile: the wrapper and footer intact, only allowed elements and attributes, a fixed point", () => {
    let seed = 0x7a_6c_31;
    const next = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32;
    const soup = () => Array.from({ length: 1 + Math.floor(next() * 40) }, () => TOKENS[Math.floor(next() * TOKENS.length)]).join("");
    const bad: string[] = [];
    for (let i = 0; i < 20_000; i++) {
      const input = soup();
      for (const profile of ["description", "page"] as const) {
        const out = sanitizeHtml(input, profile);
        const found = problems(out, profile);
        if (found.length || sanitizeHtml(out, profile) !== out) bad.push(`${profile} ${JSON.stringify(input)} -> ${JSON.stringify(out)}: ${found.join("; ") || "not a fixed point"}`);
      }
    }
    assert.deepEqual(bad.slice(0, 5), []);
  });
});
