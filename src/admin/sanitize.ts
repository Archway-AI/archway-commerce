// Strict allow-list HTML sanitizer for merchant rich text. Runs at the engine write boundary so stored HTML is safe to render in
// storefronts and admin. It has two profiles:
//   "description"  product and collection descriptionHtml: the allow-list below without the page/policy column.
//   "page"         page bodies, shop policies, article bodies and summaries (blog posts): the whole allow-list, which is what a
//                  Shopify page or policy commonly holds (images, tables, heading anchors, phone links).
//
// | Element                                     | description | page | Attributes kept (everything else is dropped)               |
// |---------------------------------------------|-------------|------|------------------------------------------------------------|
// | every element below                         | no          | yes  | page: `class`, 1 to 16 tokens `[A-Za-z_][A-Za-z0-9_-]{0,63}`|
// |                                             |             |      | separated by whitespace, at most 256 characters; anything  |
// |                                             |             |      | else drops the whole attribute (classAttr)                 |
// | p br hr strong b em i u s del code pre      | yes         | yes  | none                                                       |
// | blockquote ul ol li span div                | yes         | yes  | none                                                       |
// | h1 h2 h3 h4 h5 h6                           | yes         | yes  | page: `id`, a safe slug not reserved (SAFE_ID, RESERVED_IDS)|
// | a                                           | yes         | yes  | `href` (http, https, mailto, same-origin relative; page    |
// |                                             |             |      | also `tel:`), `target="_blank"`; `rel` is always set       |
// | img (void)                                  | no          | yes  | `src` (required: absolute http(s); `//host/…` written as   |
// |                                             |             |      | `https://host/…`; or a same-origin path starting `/`; a    |
// |                                             |             |      | relative `files/x.png` is dropped), `alt`, `width`/`height`|
// |                                             |             |      | (1 to 4 digits), `loading="lazy"`                          |
// | table caption thead tbody tfoot tr colgroup | no          | yes  | none                                                       |
// | col (void)                                  | no          | yes  | none                                                       |
// | td th                                       | no          | yes  | `colspan`/`rowspan` (1 to 99); th also `scope`             |
// |                                             |             |      | (row, col, rowgroup, colgroup)                             |
// | sup sub dl dt dd                            | no          | yes  | none                                                       |
//
// Tables (page profile) keep the structure a browser builds: a cell, row, section or caption closes the open one as in the HTML
// tree builder, a cell gets an implied row, and text or a non-table tag directly in a table's structure (where a browser would
// move it before the table) is written after the table instead: text and void tags are kept there, other tags are dropped.
//
// Always dropped, in both profiles: script, style, iframe, object, embed, svg, math, noscript and template with their content;
// every other element's tag (video, audio, source, form controls, ...: the tag goes, its text stays); `style`, `srcset`, `data-*`,
// every `on*` attribute, `class` in the description profile, and any attribute the table does not name; an href or src of any other scheme (javascript:, data:,
// vbscript:, protocol-relative `//`, ...).
//
// The sanitizer makes four passes, each a single left-to-right scan in O(n). The first three give the same output as the regexes
// they replaced (kept in sanitize-linear.test.ts as the oracle). Those regexes rescanned to the end of the input from every `<`,
// which made input like `<p` repeated 200,000 times take seconds to minutes:
//   1. remove complete comments            /<!--[\s\S]*?-->/g
//   2. remove dangerous elements and their content   /<(script|style|…)\b[^>]*>[\s\S]*?<\/\1>/gi
//   3. remove any other dangerous opening tag        /<(script|style|…)\b[^>]*\/?>/gi
//   4. rebuild allowed tags, drop the rest, and escape a `<` that does not start a tag   /<(?:\/?([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>)?/g
//      Pass 4 also keeps a stack of open elements, so the output is always balanced (see `rebuildTags`).
import { escapeHtml } from "../http/html.ts";

/** The longest rich-text input (a descriptionHtml, a page, policy or article body) a write accepts, in UTF-16 code units. */
export const MAX_RICH_TEXT_CHARS = 262_144;

/**
 * The longest sanitized HTML a write stores, in UTF-16 code units. The input cap above is what a merchant meets; this one only
 * protects the database. Sanitizing can lengthen an input: an href's `"` becomes `&quot;` (1 to 6 units), a text `<` becomes
 * `&lt;`, `<a href=/>` gains `rel="noopener noreferrer"` and a closing tag. Six times the input cap is above the longest any
 * accepted input can grow to, so a body accepted once is accepted again when it is re-saved unchanged.
 */
export const MAX_STORED_RICH_TEXT_CHARS = 6 * MAX_RICH_TEXT_CHARS;

/** How deep elements may nest in the output. An opening tag past this depth is dropped (its content is kept). */
export const MAX_NESTING_DEPTH = 64;

export type RichTextProfile = "description" | "page";

/** What an allowed tag keeps: whether it is void (no closing tag, never on the stack), and its rebuilt attributes. */
type TagRule = {
  readonly void?: true;
  /** The attributes to write after the tag name (each with a leading space), or null to drop the element's tag altogether. */
  readonly attrs?: (raw: string) => string | null;
};

const DANGEROUS_TAGS = ["script", "style", "iframe", "object", "embed", "svg", "math", "noscript", "template"];

const HREF_RE = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
const TARGET_BLANK_RE = /\btarget\s*=\s*(?:"_blank"|'_blank'|_blank)/i;

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", colon: ":", sol: "/", num: "#", Tab: "\t", NewLine: "\n", nbsp: " " };

/** An attribute value as a browser reads it, so that re-encoding it on output does not encode its entities a second time. */
function decodeEntities(value: string): string {
  return value.replace(/&(?:#[xX]([0-9a-fA-F]{1,8})|#(\d{1,10})|([A-Za-z][A-Za-z0-9]{1,8}));?/g, (m, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
    if (name !== undefined) return Object.hasOwn(NAMED_ENTITIES, name) && m.endsWith(";") ? NAMED_ENTITIES[name] : m;
    const code = hex !== undefined ? parseInt(hex, 16) : Number(dec);
    return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? "" : String.fromCodePoint(code);
  });
}

// A relative href is kept only when a browser resolves it back to the page's own origin, and its resolved path does not start
// with `//`: `/\evil.com` and `/<TAB>/evil.com` resolve to `https://evil.com/`, and `/.//evil.com` resolves to the path
// `//evil.com`, which a server or router that normalises paths may redirect off-site (so may `/%2F/evil.com` once decoded). Tab, LF and CR are refused anywhere,
// since browsers drop them. A `\` is refused in the path, where browsers read it as `/`; in the query or fragment browsers
// keep it as it is, so it is kept as it is (`/search?q=a\b`, `#size\guide`).
const SAME_ORIGIN = "https://shop.invalid";

/** A phone link: `tel:` then 1 to 32 of digits, `+`, `-`, `.`, `(`, `)` and spaces, with at least one digit. */
const TEL_RE = /^tel:([0-9+\-.() ]{1,32})$/i;

/** The href to write for `raw`, or null to drop it. `tel:` links are allowed only when `allowTel` is set (the page profile). */
export function safeHref(raw: string, allowTel = false): string | null {
  return safeDecodedHref(decodeEntities(raw).trim(), allowTel);
}

/** safeHref of a value already decoded and trimmed. */
function safeDecodedHref(trimmed: string, allowTel = false): string | null {
  if (!trimmed) return null;
  if (allowTel) {
    const tel = TEL_RE.exec(trimmed);
    if (tel && /\d/.test(tel[1])) return `tel:${tel[1]}`;
  }
  try {
    if (/^[/#?]/.test(trimmed)) {
      if (/[\t\n\r]/.test(trimmed) || /^[^?#]*\\/.test(trimmed)) return null;
      const url = new URL(trimmed, `${SAME_ORIGIN}/`);
      return url.origin === SAME_ORIGIN && !/^\/(?:\/|%2f|%5c)/i.test(url.pathname) ? trimmed : null;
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

/**
 * An image source: an absolute http(s) URL, or a same-origin path starting `/` that safeHref keeps. A protocol-relative
 * `//host/…` (common in older Shopify page HTML) is written as `https://host/…`, unless `//` is followed by a `/`, a `\`,
 * whitespace or a control character. Nothing else: no data:, no path without a leading `/` (`files/x.png`).
 */
export function safeImageSrc(raw: string): string | null {
  const trimmed = decodeEntities(raw).trim();
  if (trimmed.startsWith("//")) return /^\/\/[^/\\\s\x00-\x1f\x7f]/.test(trimmed) ? safeDecodedHref(`https:${trimmed}`) : null;
  return /^(?:\/|https?:)/i.test(trimmed) ? safeDecodedHref(trimmed) : null;
}

/** A heading id a `#fragment` link can point at: a letter or digit, then up to 63 letters, digits, `_`, `.` or `-`. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/**
 * Ids refused even though they are safe slugs, compared ignoring ASCII case. An element id becomes a property of `window` only
 * when the window has no property of that name, so it cannot shadow `location` or `toString`; what it can shadow is a global
 * that is undefined until a script sets it (`w.dataLayer = w.dataLayer || []` then finds the element), and a page heading can
 * capture `getElementById` for an id the page's own markup or scripts use. SAFE_ID already refuses every id starting `_`
 * (`__proto__`, `_learnq`). Groups:
 */
const RESERVED_IDS = new Set([
  // Kept from round 0 (mostly existing window properties, so harmless; kept so no id refused before is now accepted).
  "constructor", "prototype", "tostring", "valueof", "hasownproperty",
  "window", "self", "top", "parent", "frames", "opener", "location", "document", "cookie", "domain", "name", "origin", "length", "status", "closed",
  "history", "navigator", "localstorage", "sessionstorage", "alert", "confirm", "eval", "fetch", "settimeout",
  "body", "head", "forms", "images", "links", "scripts", "defaultview", "archwayconsent", "analytics", "jquery",
  // Third-party globals a storefront script sets with `w[x] = w[x] || …` (S4-R1 review list), and CommonJS/AMD/UMD names.
  "googletag", "ttq", "ga", "gtag", "datalayer", "fbq", "klaviyo", "_learnq", "pintrk", "snaptr", "rdt", "twq", "uetq", "heap", "hj",
  "clarity", "mixpanel", "amplitude", "posthog", "intercom", "sentry", "paypal", "klarna", "shopify", "shopifyanalytics", "stripe",
  "process", "global", "module", "exports", "define", "require",
  // Landmark ids storefront themes use (the review's list, and Shopify themes' MainContent).
  "main", "maincontent", "content", "header", "footer", "nav", "navigation", "menu", "search", "cart", "cart-drawer", "checkout", "root", "app",
  // Ids this repo's customer-facing pages look up from script (getElementById in src/checkout/thanks-page.ts and checkout-page.ts)
  // and the Stripe mount points (#payment-element, #express-element in src/checkout/checkout-page.ts).
  "checkout-root", "checkout-form", "thanks-root", "pending-root", "pending-auto", "pending-text", "pending-title", "payment-element", "express-element",
]);

const asciiLowerString = (s: string) => s.replace(/[A-Z]+/g, (m) => m.toLowerCase());

/** Also refused: any id starting `shopify-` (Shopify theme section ids, `shopify-section-…`). */
export const safeHeadingId = (id: string): string | null => {
  const lower = asciiLowerString(id);
  return SAFE_ID.test(id) && !RESERVED_IDS.has(lower) && !lower.startsWith("shopify-") ? id : null;
};

const isAttrSpace = (c: number) => c === 9 || c === 10 || c === 12 || c === 13 || c === 32;

/**
 * The attributes of a tag as a browser reads them (the first of a repeated name wins), with names lowered and values decoded.
 * `raw` is the text between the tag name and the `>`, so it holds no `>`. One forward scan.
 */
function parseAttributes(raw: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const n = raw.length;
  let i = 0;
  while (i < n) {
    if (isAttrSpace(raw.charCodeAt(i)) || raw.charCodeAt(i) === 47) { i++; continue; }
    const start = i++; // a `=` may start a name
    for (let c = raw.charCodeAt(i); i < n && !isAttrSpace(c) && c !== 47 && c !== 61; c = raw.charCodeAt(++i));
    const name = asciiLowerString(raw.slice(start, i));
    while (i < n && isAttrSpace(raw.charCodeAt(i))) i++;
    let value = "";
    if (raw.charCodeAt(i) === 61) {
      i++;
      while (i < n && isAttrSpace(raw.charCodeAt(i))) i++;
      const quote = raw[i];
      if (quote === '"' || quote === "'") {
        const close = raw.indexOf(quote, i + 1);
        const end = close === -1 ? n : close;
        value = raw.slice(i + 1, end);
        i = end + 1;
      } else {
        const valueStart = i;
        while (i < n && !isAttrSpace(raw.charCodeAt(i))) i++;
        value = raw.slice(valueStart, i);
      }
    }
    if (!attrs.has(name)) attrs.set(name, decodeEntities(value));
  }
  return attrs;
}

const attr = (name: string, value: string | null | undefined) => (value == null ? "" : ` ${name}="${escapeHtml(value)}"`);
const matching = (value: string | undefined, re: RegExp) => (value !== undefined && re.test(value) ? value : null);

/** `<a>`: the first href, kept only when safeHref keeps it, and target="_blank" when asked for. Read as the old sanitizer read it. */
const anchor = (allowTel: boolean) => (raw: string) => {
  const hrefMatch = HREF_RE.exec(raw);
  const href = safeHref(hrefMatch ? (hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? "") : "", allowTel);
  if (!href) return "";
  return `${attr("href", href)}${TARGET_BLANK_RE.test(raw) ? ' target="_blank"' : ""} rel="noopener noreferrer"`;
};

const image = (raw: string) => {
  const a = parseAttributes(raw);
  const src = a.has("src") ? safeImageSrc(a.get("src")!) : null;
  if (!src) return null;
  const size = /^[0-9]{1,4}$/;
  return attr("src", src) + attr("alt", a.get("alt")) + attr("width", matching(a.get("width")?.trim(), size)) +
    attr("height", matching(a.get("height")?.trim(), size)) + (asciiLowerString(a.get("loading")?.trim() ?? "") === "lazy" ? ' loading="lazy"' : "");
};

const span = /^[1-9][0-9]?$/;
const cell = (raw: string) => {
  const a = parseAttributes(raw);
  return attr("colspan", matching(a.get("colspan")?.trim(), span)) + attr("rowspan", matching(a.get("rowspan")?.trim(), span));
};
const headerCell = (raw: string) => {
  const scope = asciiLowerString(parseAttributes(raw).get("scope")?.trim() ?? "");
  return cell(raw) + attr("scope", ["row", "col", "rowgroup", "colgroup"].includes(scope) ? scope : null);
};
const heading = (raw: string) => {
  const id = parseAttributes(raw).get("id");
  return attr("id", id === undefined ? null : safeHeadingId(id));
};

/** A class token as the page profile keeps it: a letter or `_`, then up to 63 letters, digits, `_` or `-`. */
const CLASS_TOKEN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const MAX_CLASS_TOKENS = 16;
const MAX_CLASS_CHARS = 256;

/**
 * The `class` attribute to write (page profile only, S4-R2 decision): the first `class` as a browser reads it, split on ASCII
 * whitespace and written with single spaces. Dropped whole when it is empty, longer than 256 characters, holds more than 16 tokens,
 * or any token is not a CLASS_TOKEN. A token cannot hold a quote, `<`, `&` or anything CSS reads, so it carries no markup or style.
 */
function classAttr(raw: string): string {
  if (!/class/i.test(raw)) return "";
  const value = parseAttributes(raw).get("class");
  if (value === undefined || value.length > MAX_CLASS_CHARS) return "";
  const tokens = value.split(/[\t\n\f\r ]+/).filter(Boolean);
  if (!tokens.length || tokens.length > MAX_CLASS_TOKENS || !tokens.every((t) => CLASS_TOKEN.test(t))) return "";
  return ` class="${tokens.join(" ")}"`;
}

/** `rule` with the class attribute first, for the page profile. An element whose rule drops it stays dropped. */
const withClass = (rule: TagRule): TagRule => ({
  ...rule,
  attrs: (raw) => {
    const rest = rule.attrs ? rule.attrs(raw) : "";
    return rest === null ? null : classAttr(raw) + rest;
  },
});

const plain: TagRule = {};
const VOID: TagRule = { void: true };
const HEADINGS = ["h1", "h2", "h3", "h4", "h5", "h6"];
const BASE_TAGS = ["p", "strong", "b", "em", "i", "u", "s", "del", "code", "pre", "blockquote", "ul", "ol", "li", "span", "div"];

const PROFILES: Record<RichTextProfile, ReadonlyMap<string, TagRule>> = {
  description: new Map<string, TagRule>([
    ...BASE_TAGS.map((t) => [t, plain] as const), ...HEADINGS.map((t) => [t, plain] as const),
    ["br", VOID], ["hr", VOID], ["a", { attrs: anchor(false) }],
  ]),
  page: new Map<string, TagRule>(([
    ...BASE_TAGS.map((t) => [t, plain] as const), ...HEADINGS.map((t) => [t, { attrs: heading }] as const),
    ["br", VOID], ["hr", VOID], ["a", { attrs: anchor(true) }],
    ["img", { void: true, attrs: image }], ["col", VOID],
    ...["table", "caption", "thead", "tbody", "tfoot", "tr", "colgroup", "sup", "sub", "dl", "dt", "dd"].map((t) => [t, plain] as const),
    ["td", { attrs: cell }], ["th", { attrs: headerCell }],
  ] as (readonly [string, TagRule])[]).map(([tag, rule]) => [tag, withClass(rule)] as const)),
};

/** `s` with ASCII A-Z lowered and every other code unit kept, so indexes match `s` (String#toLowerCase can change the length). */
const asciiLower = asciiLowerString;

const isAsciiLetter = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isAsciiAlnum = (c: number) => isAsciiLetter(c) || (c >= 48 && c <= 57);
/** A regex `\w` character without the `u` flag: what `\b` tests. NaN (past the end) is not one. */
const isWordChar = (c: number) => isAsciiAlnum(c) || c === 95;

/** `s.indexOf(needle, from)`, remembered while later calls ask from no further than the last hit: a forward scan reads each character a bounded number of times. */
function forwardFinder(s: string, needle: string) {
  let hit = -2;
  return (from: number) => {
    if (hit === -1 || hit >= from) return hit;
    return (hit = s.indexOf(needle, from));
  };
}

/** Pass 1. A comment with no `-->` after it is left alone, and so is every comment after it. */
function removeComments(s: string): string {
  let out = "", from = 0;
  for (let open = s.indexOf("<!--"); open !== -1; open = s.indexOf("<!--", from)) {
    const close = s.indexOf("-->", open + 4);
    if (close === -1) break;
    out += s.slice(from, open);
    from = close + 3;
  }
  return out + s.slice(from);
}

/** The dangerous tag name that `<` at `lt` opens (any ASCII case, followed by a non-word character), or undefined. */
function dangerousTagAt(lower: string, lt: number): string | undefined {
  for (const name of DANGEROUS_TAGS) {
    if (lower.startsWith(name, lt + 1) && !isWordChar(lower.charCodeAt(lt + 1 + name.length))) return name;
  }
  return undefined;
}

/** Pass 2. `<name …>` up to the first `>`, then everything up to the first `</name>` (any case) is removed; without both, nothing is. */
function removeDangerousElements(s: string): string {
  const lower = asciiLower(s);
  const nextGt = forwardFinder(s, ">");
  const nextClose = new Map(DANGEROUS_TAGS.map((name) => [name, forwardFinder(lower, `</${name}>`)]));
  let out = "", from = 0;
  for (let lt = s.indexOf("<"); lt !== -1; ) {
    const name = dangerousTagAt(lower, lt);
    const gt = name === undefined ? -1 : nextGt(lt + 1 + name.length);
    const close = gt === -1 ? -1 : nextClose.get(name!)!(gt + 1);
    if (close === -1) {
      lt = s.indexOf("<", lt + 1);
      continue;
    }
    out += s.slice(from, lt);
    from = close + name!.length + 3;
    lt = s.indexOf("<", from);
  }
  return out + s.slice(from);
}

/** Pass 3. `<name …>` up to the first `>` is removed. With no `>` left, no later tag can close, so the scan stops. */
function removeDangerousTags(s: string): string {
  const lower = asciiLower(s);
  let out = "", from = 0;
  for (let lt = s.indexOf("<"); lt !== -1; ) {
    const name = dangerousTagAt(lower, lt);
    if (name === undefined) {
      lt = s.indexOf("<", lt + 1);
      continue;
    }
    const gt = s.indexOf(">", lt + 1 + name.length);
    if (gt === -1) break;
    out += s.slice(from, lt);
    from = gt + 1;
    lt = s.indexOf("<", from);
  }
  return out + s.slice(from);
}

// ---- the stack of open elements ------------------------------------------------------------------------------------------
// A browser closes some open elements by itself when certain tags open. Where it would close one and a later closing tag in our
// output would then match an element outside it (the storefront's wrapper), the stack closes it first, so the browser sees the
// same tree the stack holds. Each rule follows the HTML tree builder:
//   `<li>` closes an open li, and `<dd>`/`<dt>` an open dd or dt, found before any element that stops the search;
//   a block (div, ul, ol, dl, li, dd, dt, blockquote, pre, h1..h6, table, hr, p) closes an open p and what is above it;
//   `<h1>`..`<h6>` closes a heading that is the current element (once that p is closed);
//   `<a>` closes an open a that is not outside a cell or caption the new one is in (the adoption agency's nested-link case);
//   `<table>` closes an open table that is not inside a cell or caption of it;
//   inside `<colgroup>` any tag but `<col>` closes the colgroup.
// A browser ignores a table part outside its table (a `<tr>` in a `<div>`), and inside one clears foster-parented elements off
// its stack when a part arrives (a `<td>` after a `<div>` in a `<tr>`). So a table part is kept only directly inside the element
// TABLE_PARENTS names, where the browser keeps it too and clears nothing; elsewhere its tag is dropped (its content is kept).

/** "Special" elements of the HTML tree builder that stop the li/dd/dt search (address, div and p do not stop it). */
const ITEM_SEARCH_STOP = new Set(["blockquote", "caption", "colgroup", "dd", "dl", "dt", ...HEADINGS, "li", "ol", "pre", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "ul"]);
const ITEM_CLOSES: Record<string, ReadonlySet<string>> = { li: new Set(["li"]), dd: new Set(["dd", "dt"]), dt: new Set(["dd", "dt"]) };
/** Elements that end the browser's "button scope" search for an open p. */
const BUTTON_SCOPE_STOP = new Set(["table", "td", "th", "caption"]);
const isHeading = (tag: string | undefined) => tag !== undefined && tag.length === 2 && tag[0] === "h" && tag[1] >= "1" && tag[1] <= "6";

/** The element a table part must be directly inside. */
const TABLE_PARENTS: Record<string, ReadonlySet<string>> = {
  caption: new Set(["table"]), colgroup: new Set(["table"]), thead: new Set(["table"]), tbody: new Set(["table"]), tfoot: new Set(["table"]),
  tr: new Set(["table", "thead", "tbody", "tfoot"]), td: new Set(["tr"]), th: new Set(["tr"]), col: new Set(["colgroup", "table"]),
};

/** Tags that close an open p "in button scope" (one not inside a table part) when they open; a table only in a document with a doctype. */
const CLOSES_P = new Set(["blockquote", "div", "dl", "ol", "p", "ul", ...HEADINGS, "pre", "li", "dd", "dt", "table", "hr"]);

/** Elements whose content model is the table's own structure: text or another tag here is moved out of the table by a browser. */
const TABLE_CONTEXT = new Set(["table", "thead", "tbody", "tfoot", "tr", "colgroup"]);
const TABLE_PARTS = new Set(["caption", "colgroup", "col", "thead", "tbody", "tfoot", "tr", "td", "th"]);
const SECTIONS = new Set(["thead", "tbody", "tfoot"]);
const CELLS = new Set(["td", "th"]);
/** Where a cell gets an implied row. */
const ROW_PARENTS = new Set(["table", "thead", "tbody", "tfoot"]);
/** The levels a table needs at most: table, section, row, cell. */
const TABLE_LEVELS = 4;

/**
 * What a browser closes when a table part opens inside an open table (the nearest one): the open cell when a cell opens; the open
 * row (and its cell) when a row opens, or what sits on a section; everything above the table when a caption, colgroup or section
 * opens; and when a col opens, everything above its colgroup or the table. The index to close down to, or -1.
 */
function closedByTablePart(stack: readonly string[], tag: string): number {
  const table = stack.lastIndexOf("table");
  const nearest = (names: ReadonlySet<string> | string) => {
    for (let i = stack.length - 1; i > table; i--) if (typeof names === "string" ? stack[i] === names : names.has(stack[i])) return i;
    return -1;
  };
  let keep = table;
  if (tag === "td" || tag === "th") {
    const cell = nearest(CELLS);
    if (cell !== -1) return cell;
    const row = nearest("tr");
    keep = row !== -1 ? row : Math.max(table, nearest(SECTIONS));
  } else if (tag === "tr") {
    const row = nearest("tr");
    if (row !== -1) return row;
    keep = Math.max(table, nearest(SECTIONS));
  } else if (tag === "col") {
    keep = Math.max(table, nearest("colgroup"));
  }
  return stack.length > keep + 1 ? keep + 1 : -1;
}

/**
 * The index in `stack` of an element a browser closes when `<tag>` opens, or -1. Called until it answers -1, since closing one
 * can bring the next rule into play (a p, then the heading under it). Looks at most MAX_NESTING_DEPTH entries.
 */
function closedByOpening(stack: readonly string[], open: Readonly<Record<string, number>>, tag: string): number {
  const top = stack.length - 1;
  if (top < 0) return -1;
  if (open.table && TABLE_PARTS.has(tag)) return closedByTablePart(stack, tag);
  if (stack[top] === "colgroup" && tag !== "col") return top;
  const closes = ITEM_CLOSES[tag];
  for (let i = top; closes && (open.li || open.dd || open.dt) && i >= 0; i--) {
    if (closes.has(stack[i])) return i;
    if (ITEM_SEARCH_STOP.has(stack[i])) break;
  }
  for (let i = top; open.p && CLOSES_P.has(tag) && i >= 0 && !BUTTON_SCOPE_STOP.has(stack[i]); i--) if (stack[i] === "p") return i;
  if (isHeading(tag) && isHeading(stack[top])) return top;
  for (let i = top; tag === "a" && open.a && i >= 0 && stack[i] !== "td" && stack[i] !== "th" && stack[i] !== "caption"; i--) if (stack[i] === "a") return i;
  for (let i = top; tag === "table" && open.table && i >= 0; i--) {
    if (stack[i] === "table") return i;
    if (stack[i] === "td" || stack[i] === "th" || stack[i] === "caption") return -1;
  }
  return -1;
}

/**
 * Pass 4. A complete tag (`<`, an optional `/`, an ASCII letter then letters and digits, a non-word character, then up to the
 * first `>`) is rebuilt. Any other `<` (`a < b`, an unterminated `<img onerror=… `, `<!--` with no `-->`, `<!doctype`, `<?`,
 * `<![CDATA[`) is escaped as text, so the only `<` left in the output opens a rebuilt tag. An unterminated comment is
 * therefore not a comment: it shows as text and what follows it is sanitized as usual.
 *
 * The output is balanced: a closing tag with no open element of its name is dropped; one that matches an element below the top
 * of the stack first closes every element above it; elements still open at the end are closed, innermost first; an opening tag
 * past MAX_NESTING_DEPTH is dropped; a void element is never closed. Balanced input that nests as HTML allows gives the same
 * output as without the stack. The stack is at most MAX_NESTING_DEPTH deep, so each tag costs a bounded number of steps.
 */
function rebuildTags(s: string, profile: ReadonlyMap<string, TagRule>): string {
  const nextGt = forwardFinder(s, ">");
  const lt = escapeHtml("<");
  const stack: string[] = [];
  /** How many elements of each name are on the stack, so a search for a name that is not open costs nothing. */
  const open: Record<string, number> = Object.create(null);
  /** Per open table (by its stack index): text and void tags that sat directly in its structure, written after it closes. */
  const moved: string[] = [];
  const closeDownTo = (index: number) => {
    let closes = "";
    while (stack.length > index) {
      const tag = stack.pop()!;
      open[tag]--;
      closes += "</" + tag + ">";
      if (tag === "table" && moved[stack.length]) {
        closes += moved[stack.length];
        moved[stack.length] = "";
      }
    }
    return closes;
  };
  /** Where content goes: in place, or after the table when the current element is a table's structure (see TABLE_CONTEXT). */
  const inTableStructure = () => stack.length > 0 && TABLE_CONTEXT.has(stack[stack.length - 1]);
  const emit = (text: string, isText: boolean) => {
    if (!text) return;
    if (inTableStructure() && (!isText || /\S/.test(text))) {
      const table = stack.lastIndexOf("table");
      moved[table] = (moved[table] ?? "") + text;
    } else out += text;
  };
  const push = (tag: string, attrs: string) => {
    stack.push(tag);
    open[tag] = (open[tag] ?? 0) + 1;
    out += `<${tag}${attrs}>`;
  };
  let out = "", from = 0;
  for (let at = s.indexOf("<"); at !== -1; at = s.indexOf("<", from)) {
    emit(s.slice(from, at), true);
    const isClosing = s.charCodeAt(at + 1) === 47;
    const start = at + (isClosing ? 2 : 1);
    let end = start;
    if (isAsciiLetter(s.charCodeAt(start))) do end++; while (isAsciiAlnum(s.charCodeAt(end)));
    const gt = end === start || s.charCodeAt(end) === 95 ? -1 : nextGt(end);
    if (gt === -1) {
      emit(lt, true);
      from = at + 1;
      continue;
    }
    from = gt + 1;
    const tag = s.slice(start, end).toLowerCase(); // ASCII letters and digits only, so toLowerCase keeps the length
    const rule = profile.get(tag);
    if (!rule) continue;
    if (isClosing) {
      const match = rule.void || !open[tag] ? -1 : stack.lastIndexOf(tag);
      if (match !== -1) out += closeDownTo(match);
      continue;
    }
    const attrs = rule.attrs ? rule.attrs(s.slice(end, gt)) : "";
    if (attrs === null) continue;
    if (inTableStructure() && !TABLE_PARTS.has(tag) && tag !== "table") {
      // A browser moves it out of the table: a void tag goes after the table with the text; any other tag is dropped, its text kept.
      if (rule.void) emit(`<${tag}${attrs}>`, false);
      continue;
    }
    for (let closed = closedByOpening(stack, open, tag); closed !== -1; closed = closedByOpening(stack, open, tag)) out += closeDownTo(closed);
    // A cell needs a row, as a browser makes one: `<table><td>` is written `<table><tr><td>`.
    if ((tag === "td" || tag === "th") && ROW_PARENTS.has(stack.at(-1)!)) push("tr", "");
    const parents = TABLE_PARENTS[tag];
    if (parents && !parents.has(stack.at(-1)!)) continue;
    if (rule.void) {
      out += `<${tag}${attrs}>`;
      continue;
    }
    // A table needs room for its section, row and cell under the cap, or its parts would be dropped and its content moved.
    if (stack.length >= MAX_NESTING_DEPTH - (tag === "table" ? TABLE_LEVELS - 1 : 0)) continue;
    push(tag, attrs);
  }
  emit(s.slice(from), true);
  return out + closeDownTo(0);
}

/**
 * Sanitizes HTML against the profile's tag and attribute allow-list (see the table at the top of this file). Strips scripts,
 * event handlers, styles and unsafe URLs, and balances tags. Linear in the input length. Sanitizing its own output changes nothing.
 */
export function sanitizeHtml(raw: string, profile: RichTextProfile = "description"): string {
  if (!raw) return "";
  return rebuildTags(removeDangerousTags(removeDangerousElements(removeComments(raw))), PROFILES[profile]);
}
