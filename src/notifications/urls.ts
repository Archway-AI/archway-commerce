// Where a notification template may send a mail reader. A template renders the customer's email, name, address and signed status link, so the mail
// must not load anything from another host (an image or a style sheet whose address carries that data), and a link that carries template data must
// go to the shop's own addresses (lesson 20). The approach is the packing slip's (src/fulfillment/slip-html.ts): an allow-list,
// and an address is judged on its raw text after the decoding a mail client does (entities, CSS escapes, tabs and newlines), so a spelling trick
// leaves nothing that a client would read as another address.
//
// Two checks:
//   - on save (outsideHostInSource), on the Liquid source: an address a client loads (src, srcset, background, poster, a style's url(), <base>,
//     <link>, a meta refresh) is a literal one of the shop's, never built from Liquid; a link that carries Liquid is a whole URL variable the shop
//     sends (order_status_url, fulfillment.tracking_url, ...) or starts with the shop's own address; no tag or attribute name comes from Liquid;
//     the URL variables are not reassigned. The save also runs the delivery check on a sample render (service.ts notificationUpdateInput).
//   - on delivery (outsideHostInHtml), the full check, on the rendered mail. The mail is read by an HTML parser (parse5, the
//     WHATWG parser jsdom uses) and its CSS by a CSS tokenizer (@csstools/css-tokenizer, CSS Syntax Level 3), so markup is judged as a client reads
//     it, not as a regular expression guesses. What the parser cannot read exactly is refused: a parse error, a comment or a text-only element that
//     holds markup, a tag the parser dropped, a CSS escape or an at-rule or function this does not know. Every address a client loads is the shop's;
//     a link goes to the shop (and does not carry another address on), or is typed in full in the template, or is a URL Archway filled for this
//     mail; forms, scripts, frames and event attributes are refused. A refusal names a reason and a line, never the rendered value (it holds the
//     customer's data). A stored template that fails falls back to the default template (service.ts renderForShop): a template saved before this
//     check is stopped there.
//
// The shop's own addresses: this server (publicUrl, where /media/ files are served), the storefront, the shop's verified domains, and the shop's media
// origins (an S3 public URL, an image CDN zone, imgproxy, its Cloudinary folder). Relative addresses, fragments, inline images (data:image) and
// attachments (cid:) name no host.
import { tokenize, TokenType } from "@csstools/css-tokenizer";
import { and, eq } from "drizzle-orm";
import { parse } from "parse5";
import type { Db, Queryable } from "../db/client.ts";
import { shopDomains } from "../db/schema.ts";
import { loadShopSettings } from "../shop/settings.ts";
import type { ShopSettings } from "../shop/settings.ts";

/** Each an origin and path, lower case, ending in `/`: an address is the shop's when it starts with one of them. */
export type UrlPolicy = { prefixes: readonly string[] };

/** The URL variables Archway itself fills (catalogue.ts): a link that is exactly one of them goes where the shop's mail always sends it. */
const URL_VARIABLES = new Set([
  "order_status_url", "confirmation_url", "fulfillment.tracking_url", "checkout.abandoned_checkout_url", "checkout.url", "draft_order.invoice_url",
  "customer.account_url", "customer.account_activation_url", "customer.reset_password_url", "shop.url",
  "invoice.url", "payment_method.url", "return_label.url", "email_change.confirmation_url", "marketing_confirmation.url",
]);
const URL_ROOTS = new Set([...URL_VARIABLES].map((v) => v.split(".")[0]));

const prefixOf = (raw: string | undefined | null): string | null => {
  const text = raw?.trim();
  if (!text) return null;
  try {
    const url = new URL(text.includes("://") ? text : `https://${text}`);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    const path = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
    return `${url.origin}${path}`.toLowerCase();
  } catch {
    return null;
  }
};

/** The shop's own addresses. `urls` are the deployment's (publicUrl, storefrontUrl). */
export async function urlPolicyFor(db: Queryable, orgId: string, urls?: { publicUrl?: string; storefrontUrl?: string }): Promise<UrlPolicy> {
  // One statement after the other: `db` may be a transaction, whose one connection must not be sent a statement while it runs another.
  const domains = await db.select({ host: shopDomains.host }).from(shopDomains).where(and(eq(shopDomains.orgId, orgId), eq(shopDomains.verified, true)));
  const settings = await loadShopSettings(db as Db, orgId).catch(() => null);
  return urlPolicyFrom(domains.map((d) => d.host), settings, urls);
}

/** urlPolicyFor from what it reads: the shop's verified domains and its settings (null when they could not be read). */
export function urlPolicyFrom(domains: string[], settings: Pick<ShopSettings, "media"> | null, urls?: { publicUrl?: string; storefrontUrl?: string }): UrlPolicy {
  const media = settings?.media;
  const cloudinary = media?.cloudinaryCloudName?.trim() ? `https://res.cloudinary.com/${media.cloudinaryCloudName.trim()}/` : null;
  const prefixes = [
    urls?.publicUrl, urls?.storefrontUrl, ...domains.map((host) => `https://${host}`),
    media?.s3PublicUrl, media?.cloudflareZoneUrl, media?.imgproxyUrl, cloudinary,
  ].map(prefixOf).filter((p): p is string => p !== null);
  return { prefixes: [...new Set(prefixes)] };
}

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", colon: ":", sol: "/", bsol: "\\", period: ".", tab: "\t", newline: "\n", nbsp: " ",
  lpar: "(", rpar: ")", equals: "=", quest: "?", num: "#", commat: "@",
};
/** An attribute's text as a mail client reads it. null when it holds an entity this does not know (a client might read it as a character that matters). */
function decodeEntities(raw: string): string | null {
  let unknown = false;
  const out = raw.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);?/gi, (whole, ref: string) => {
    if (ref[0] === "#") {
      const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
    }
    const known = NAMED[ref.toLowerCase()];
    if (known !== undefined) return known;
    // A bare `&name` with no `;` inside a query string (`?a=1&b=2`) is text to a browser too.
    if (!whole.endsWith(";")) return whole;
    unknown = true;
    return whole;
  });
  return unknown ? null : out;
}

/** Whether a client that loads or follows this address stays with the shop. `raw` is attribute text, before entity decoding. */
export function urlAllowed(raw: string, policy: UrlPolicy): boolean {
  const decoded = decodeEntities(raw);
  return decoded !== null && hostAllowed(decoded, policy);
}

/**
 * Whether an address, already read as a client reads it (entities decoded once, by the parser), stays with the shop. Exported for text that is used
 * as written, with no decoding (the checkout theme's logo in CSS and in the page policy).
 */
export function hostAllowed(decoded: string, policy: UrlPolicy): boolean {
  // A client drops tabs and newlines inside an address and trims the ends.
  const text = decoded.replace(/[\t\n\r]/g, "").trim();
  if (text === "" || text.startsWith("#")) return true;
  if (/^\/(?![/\\])/.test(text)) return true;
  if (/^[/\\]/.test(text)) return false;
  if (/^data:image\/(?:png|jpeg|gif|webp|avif);base64,[A-Za-z0-9+/]+={0,2}$/i.test(text)) return true;
  if (/^cid:[^\s"'<>]+$/i.test(text)) return true;
  // A relative path with no scheme names no host.
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) return !text.includes("\\");
  let url: URL;
  try { url = new URL(text); } catch { return false; }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return false;
  const at = `${url.origin}${url.pathname}`.toLowerCase();
  return policy.prefixes.some((p) => at.startsWith(p) || `${at}/` === p);
}

const LIQUID = /\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}/g;
const HOLE = /\u0001(\d+)\u0001/;

/** The at-rules a mail's style sheet may hold; `@import` is checked as an address. Any other (an unknown or misspelled one included) is refused. */
const AT_RULES = new Set(["media", "supports", "font-face", "keyframes", "-webkit-keyframes", "page", "charset"]);
/** Functions that build or fetch an image from addresses this does not read one by one. */
const CSS_FUNCTIONS_REFUSED = new Set(["image", "image-set", "-webkit-image-set", "cross-fade", "-webkit-cross-fade", "element", "-moz-element", "paint", "expression"]);

type CssProblem = "UNREADABLE_CSS" | "CSS_LOADS_OUTSIDE" | "CSS_BUILT_FROM_LIQUID";
/** What is wrong with a style sheet or a style attribute, read by the CSS tokenizer; null when every address it loads is the shop's. The text is
 * the one a client reads (a style attribute's entities already decoded by the parser). Anything the tokenizer reports as an error, any escape (a
 * quoted text read back differently from its source), an unknown at-rule, a function that fetches by other means, or a url() that is not one
 * plain address is refused. `holes`: Liquid placeholders (the save check) may not appear in an address. */
function cssProblem(css: string, policy: UrlPolicy, holes: boolean): CssProblem | null {
  if (css.includes("\\")) return "UNREADABLE_CSS";
  let broken = false;
  const tokens = tokenize({ css }, { onParseError: () => { broken = true; } });
  if (broken) return "UNREADABLE_CSS";
  const sig = tokens.filter((t) => t[0] !== TokenType.Whitespace && t[0] !== TokenType.Comment && t[0] !== TokenType.EOF);
  const address = (value: string): CssProblem | null => {
    if (holes && HOLE.test(value)) return "CSS_BUILT_FROM_LIQUID";
    return hostAllowed(value, policy) ? null : "CSS_LOADS_OUTSIDE";
  };
  /** The address of `url(<string>)` or `src(<string>)` starting at sig[i] (the function token), and how many tokens it took. */
  const quotedUrl = (i: number): { value: string; used: number } | null => {
    const str = sig[i + 1], close = sig[i + 2];
    return str?.[0] === TokenType.String && close?.[0] === TokenType.CloseParen ? { value: (str as unknown as [TokenType.String, string, number, number, { value: string }])[4].value, used: 2 } : null;
  };
  for (let i = 0; i < sig.length; i++) {
    const t = sig[i];
    switch (t[0]) {
      case TokenType.BadString: case TokenType.BadURL: return "UNREADABLE_CSS";
      case TokenType.URL: { const bad = address(t[4].value); if (bad) return bad; break; }
      case TokenType.AtKeyword: {
        const name = t[4].value.toLowerCase();
        if (name !== "import") { if (!AT_RULES.has(name)) return "UNREADABLE_CSS"; break; }
        const next = sig[i + 1];
        let value: string | null = null;
        if (next?.[0] === TokenType.String || next?.[0] === TokenType.URL) { value = next[4].value; i++; }
        else if (next?.[0] === TokenType.Function && next[4].value.toLowerCase() === "url") { const q = quotedUrl(i + 1); if (q) { value = q.value; i += 1 + q.used; } }
        if (value === null) return "UNREADABLE_CSS";
        const bad = address(value);
        if (bad) return bad;
        break;
      }
      case TokenType.Function: {
        const name = t[4].value.toLowerCase();
        if (name === "url" || name === "src") {
          const q = quotedUrl(i);
          if (!q) return "UNREADABLE_CSS";
          const bad = address(q.value);
          if (bad) return bad;
          i += q.used;
        } else if (CSS_FUNCTIONS_REFUSED.has(name)) return "UNREADABLE_CSS";
        break;
      }
      case TokenType.Ident: {
        const name = t[4].value.toLowerCase();
        if (name === "behavior" || name === "-moz-binding") return "UNREADABLE_CSS";
        break;
      }
      default: break;
    }
  }
  return null;
}

/** The save check's words for a style's problem: it quotes the template's source, which the shop typed, never a rendered value. */
const CSS_WORDS: Record<CssProblem, string> = {
  UNREADABLE_CSS: "a style that cannot be read safely (an escape, an unknown at-rule or function, or a url() that is not one plain address)",
  CSS_LOADS_OUTSIDE: "a style that loads an address that is not the shop's",
  CSS_BUILT_FROM_LIQUID: "a style address built from Liquid",
};

type Attr = { name: string; value: string };
/** The attributes of a tag that starts at `start` (just after its name), as a browser reads them; null when the tag never ends. */
function readAttrs(html: string, start: number): { attrs: Attr[]; end: number } | null {
  const attrs: Attr[] = [];
  let i = start;
  for (;;) {
    while (i < html.length && /[\s/]/.test(html[i])) i++;
    if (i >= html.length) return null;
    if (html[i] === ">") return { attrs, end: i + 1 };
    let j = i;
    while (j < html.length && !/[\s=/>]/.test(html[j])) j++;
    if (j === i) { i++; continue; }
    const name = html.slice(i, j).toLowerCase();
    i = j;
    while (i < html.length && /\s/.test(html[i])) i++;
    let value = "";
    if (html[i] === "=") {
      i++;
      while (i < html.length && /\s/.test(html[i])) i++;
      const q = html[i];
      if (q === '"' || q === "'") {
        const close = html.indexOf(q, i + 1);
        if (close < 0) return null;
        value = html.slice(i + 1, close);
        i = close + 1;
      } else {
        let k = i;
        while (k < html.length && !/[\s>]/.test(html[k])) k++;
        value = html.slice(i, k);
        i = k;
      }
    }
    attrs.push({ name, value });
  }
}

/** Attributes whose address a client loads by itself. */
const LOADS = new Set(["src", "srcset", "background", "poster", "lowsrc", "dynsrc", "data", "xlink:href"]);
/** Tags whose `href` a client loads by itself (a base also moves every relative address). */
const LOADING_HREF = new Set(["base", "link", "image", "use", "feimage"]);
/** Attributes a reader follows by a click: checked when they carry template data. */
const FOLLOWS = new Set(["href", "action", "formaction", "ping"]);

const srcsetUrls = (value: string) => value.split(",").map((part) => part.trim().split(/\s+/)[0] ?? "").filter(Boolean);

/** What is wrong with one tag's addresses, or null. `liquid` holds the source of each placeholder when checking a template's source. */
function tagProblem(tag: string, attrs: Attr[], policy: UrlPolicy, liquid: string[] | null): string | null {
  for (const attr of attrs) {
    const { value } = attr;
    let { name } = attr;
    if (liquid && HOLE.test(name)) {
      // Control flow before an attribute (`{% if %}class="x"{% endif %}`) is fine, and the attribute is checked as itself. A name that Liquid
      // writes or splits (`s{{ 'rc' }}`, `s{% if %}{% endif %}rc`) is not.
      let rest = name;
      for (let m = /^\u0001(\d+)\u0001/.exec(rest); m; m = /^\u0001(\d+)\u0001/.exec(rest)) {
        if (!liquid[Number(m[1])].startsWith("{%")) return "an attribute name built from Liquid";
        rest = rest.slice(m[0].length);
      }
      if (HOLE.test(rest)) return "an attribute name built from Liquid";
      if (!rest) continue;
      name = rest;
    }
    if (name === "style") { const css = cssProblem(decodeEntities(value) ?? "\\", policy, liquid !== null); if (css) return CSS_WORDS[css]; continue; }
    const loads = LOADS.has(name) || (name === "href" && LOADING_HREF.has(tag)) || (tag === "meta" && name === "content" && /url\s*=/i.test(value));
    if (loads) {
      if (liquid && HOLE.test(value)) return `an address built from Liquid in ${tag} ${name}`;
      const urls = name === "srcset" ? srcsetUrls(value) : tag === "meta" ? [value.replace(/^[\s\S]*?url\s*=\s*['"]?/i, "")] : [value];
      const bad = urls.find((u) => !urlAllowed(u, policy));
      if (bad !== undefined) return `${tag} ${name} loads ${bad.trim().slice(0, 80)}`;
      continue;
    }
    if (liquid && FOLLOWS.has(name) && HOLE.test(value)) {
      const text = value.trim();
      const whole = /^\u0001(\d+)\u0001$/.exec(text);
      const variable = whole && /^\{\{-?\s*([a-z_][\w.]*)\s*-?\}\}$/i.exec(liquid[Number(whole[1])]);
      if (variable && URL_VARIABLES.has(variable[1])) continue;
      const mailto = /^mailto:\u0001(\d+)\u0001$/i.exec(text);
      if (mailto && /^\{\{-?\s*shop\.email\s*-?\}\}$/.test(liquid[Number(mailto[1])])) continue;
      // Otherwise the address up to the first Liquid must already be the shop's, with its host closed (a `/`, `?` or `#` after it).
      const literal = text.slice(0, text.search(HOLE));
      const closed = /^[a-z][a-z0-9+.-]*:\/\/[^/?#\\]+[/?#]/i.test(literal) || /^\/(?![/\\])/.test(literal) || literal.startsWith("#");
      if (!closed || !urlAllowed(literal, policy)) return `a link that carries template data to ${literal.slice(0, 80) || "an address built from Liquid"}`;
    }
  }
  return null;
}

/** Walks the markup's tags. `liquid`: the placeholders' sources when `html` is a template with its Liquid taken out. */
function htmlProblem(html: string, policy: UrlPolicy, liquid: string[] | null): string | null {
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) return null;
    i = lt + 1;
    // A comment's markup is read by some clients (Outlook's conditional comments), so the scan goes on inside it.
    if (html.startsWith("!--", i)) { i += 3; continue; }
    if (html[i] === "!" || html[i] === "?" || html[i] === "/") continue;
    if (liquid && html[i] === "\u0001") return "a tag built from Liquid";
    const m = /^[A-Za-z][A-Za-z0-9:-]*/.exec(html.slice(i, i + 64));
    if (!m) continue;
    const tag = m[0].toLowerCase();
    const read = readAttrs(html, i + m[0].length);
    if (!read) return null;
    i = read.end;
    const problem = tagProblem(tag, read.attrs, policy, liquid);
    if (problem) return problem;
    if (tag === "style") {
      const close = html.slice(i).search(/<\/style/i);
      const css = html.slice(i, close < 0 ? html.length : i + close);
      const bad = cssProblem(css, policy, liquid !== null);
      if (bad) return CSS_WORDS[bad];
      i += css.length;
    }
  }
  return null;
}

/** Why a template's source would let its mail reach another host, or null. */
export function outsideHostInSource(source: string, policy: UrlPolicy): string | null {
  const liquid: string[] = [];
  const holed = source.replace(LIQUID, (block) => `\u0001${liquid.push(block) - 1}\u0001`);
  // The URL variables keep the values Archway gives them.
  for (const block of liquid) {
    if (!block.startsWith("{%")) continue;
    for (const m of block.matchAll(/\b(?:assign|capture|increment|decrement)\s+([A-Za-z_][\w-]*)|\bfor\s+([A-Za-z_][\w-]*)\s+in\b|\btablerow\s+([A-Za-z_][\w-]*)\s+in\b/g)) {
      const name = m[1] ?? m[2] ?? m[3];
      if (URL_ROOTS.has(name)) return `a template that sets ${name}, which Archway fills`;
    }
  }
  return htmlProblem(holed, policy, liquid);
}

/** Why the delivery check refused a mail. A reason and a line in the rendered mail: never a tag or attribute name or a value, which can be the customer's. */
export type HostReason =
  | "UNREADABLE_MARKUP" | "DROPPED_TAG" | "MARKUP_IN_COMMENT" | "MARKUP_IN_TEXT" | "FORBIDDEN_ELEMENT" | "FORBIDDEN_ATTRIBUTE"
  | "LOADS_OUTSIDE" | "LINKS_OUTSIDE" | CssProblem;
export type HostFinding = { reason: HostReason; line: number | null };
/** What the delivery check may take as the shop's own choice: the template's source (a link typed there in full) and the render's context (the
 * URLs Archway filled for this mail: order_status_url, a carrier's tracking_url, ...). */
export type HostAllowance = { source?: string | null; context?: Record<string, unknown> | null };

/** Parse errors a shop's template makes without changing what a client reads: a body with no doctype. Every other error is a refusal. */
const PARSE_ERRORS_ALLOWED = new Set(["missing-doctype"]);
/** Elements a mail may not hold: they run code, frame another page, post a form, move every address (base) or redirect (a meta refresh, below). */
const ELEMENTS_REFUSED = new Set(["script", "iframe", "frame", "frameset", "object", "embed", "applet", "base", "form", "portal", "plaintext", "xmp",
  "noembed", "noframes", "template", "isindex"]);
/** Elements whose content is text to the parser but not to every client: markup inside is refused. (`style` is read as CSS as well.) */
const TEXT_ONLY = new Set(["title", "textarea", "style"]);
/** Attributes whose address a client loads by itself. */
const LOAD_ATTRS = new Set(["src", "srcset", "imagesrcset", "background", "poster", "lowsrc", "dynsrc", "data", "codebase", "archive", "longdesc",
  "profile", "manifest", "icon", "ping"]);
/** Attributes a reader follows by a click. `href` is one only on a link (a, area); on any other element (link, image, use, feImage) it loads. */
const FOLLOW_ATTRS = new Set(["href", "cite"]);
/** Attributes that name an address nothing fetches. */
const NAME_ONLY = new Set(["xmlns", "itemtype"]);
const SRCSET = new Set(["srcset", "imagesrcset"]);
const looksLikeAddress = (v: string) => /^\s*(?:[a-z][a-z0-9+.-]*:\/\/|\/\/|\\\\|javascript:|vbscript:|data:)/i.test(v);

type P5Attr = { name: string; value: string; prefix?: string };
type P5Node = {
  nodeName: string; tagName?: string; attrs?: P5Attr[]; childNodes?: P5Node[]; content?: P5Node; data?: string; value?: string;
  sourceCodeLocation?: { startLine: number } | null;
};

/** The URLs Archway filled for this mail: every string at a key ending in `url` in the render's context. */
function filledUrls(context: unknown, out = new Set<string>(), key = "", depth = 0): Set<string> {
  if (depth > 8) return out;
  if (typeof context === "string") { if (/(^|_)url$/i.test(key)) out.add(context.trim()); return out; }
  if (Array.isArray(context)) { for (const v of context) filledUrls(v, out, key, depth + 1); return out; }
  if (context && typeof context === "object") for (const [k, v] of Object.entries(context)) filledUrls(v, out, k, depth + 1);
  return out;
}

/** The links a template's source types out in full (no Liquid in them), as the parser reads them. */
function literalLinks(source: string | null | undefined): Set<string> {
  const out = new Set<string>();
  if (!source) return out;
  const walk = (n: P5Node) => {
    for (const a of n.attrs ?? []) {
      if (FOLLOW_ATTRS.has(a.name.toLowerCase()) && !/\{\{|\{%/.test(a.value)) out.add(a.value.replace(/[\t\n\r]/g, "").trim());
    }
    for (const c of n.childNodes ?? []) walk(c);
  };
  walk(parse(source, { scriptingEnabled: false }) as unknown as P5Node);
  return out;
}

/** Whether a link on the shop's own host passes another address on (an open redirect's shape: `?u=https://...`). */
function carriesAnotherAddress(text: string): boolean {
  let tail: string;
  try { const u = new URL(text, "http://relative.invalid/"); tail = `${u.search}${u.hash}`; } catch { return true; }
  for (let i = 0; i < 3; i++) { try { const next = decodeURIComponent(tail); if (next === tail) break; tail = next; } catch { return true; } }
  return /\/\/|\\\\/.test(tail);
}

function linkAllowed(value: string, policy: UrlPolicy, literals: Set<string>, filled: Set<string>): boolean {
  const text = value.replace(/[\t\n\r]/g, "").trim();
  if (text === "" || text.startsWith("#")) return true;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text)?.[1]?.toLowerCase();
  // Only a web or mail address can be a link at all (javascript:, data: and the rest are refused even typed in full).
  if (scheme !== undefined && !["http", "https", "mailto", "tel", "sms"].includes(scheme)) return false;
  if (filled.has(text) || literals.has(text)) return true;
  // A mail link with no subject or body carries nothing but its address.
  if (scheme === "mailto" || scheme === "tel" || scheme === "sms") return !/[?&]/.test(text);
  return hostAllowed(text, policy) && !carriesAnotherAddress(text);
}

const srcsetCandidates = (value: string) => value.split(",").map((part) => part.trim().split(/\s+/)[0] ?? "").filter(Boolean);

/** Why a rendered mail would reach another host, or holds markup that cannot be read safely; null when it does neither. The full check: it runs
 * on every mail a shop's template renders, and at save on a sample render. */
export function outsideHostInHtml(html: string, policy: UrlPolicy, allow: HostAllowance = {}): HostFinding | null {
  const errors: { code: string; startLine: number }[] = [];
  const doc = parse(html, { scriptingEnabled: false, sourceCodeLocationInfo: true, onParseError: (e) => { errors.push(e); } }) as unknown as P5Node;
  const error = errors.find((e) => !PARSE_ERRORS_ALLOWED.has(e.code));
  if (error) return { reason: "UNREADABLE_MARKUP", line: error.startLine };
  const literals = literalLinks(allow.source);
  const filled = filledUrls(allow.context ?? {});

  let elements = 0;
  let found: HostFinding | null = null;
  const refuse = (reason: HostReason, n: P5Node) => { found ??= { reason, line: n.sourceCodeLocation?.startLine ?? null }; };

  const visit = (n: P5Node, parent: string) => {
    if (found) return;
    if (n.nodeName === "#comment") { if (/[<>]/.test(n.data ?? "")) refuse("MARKUP_IN_COMMENT", n); return; }
    if (n.nodeName === "#text") {
      if (TEXT_ONLY.has(parent) && (n.value ?? "").includes("<")) return refuse("MARKUP_IN_TEXT", n);
      if (parent === "style") { const css = cssProblem(n.value ?? "", policy, false); if (css) refuse(css, n); }
      return;
    }
    if (n.attrs) {
      const tag = (n.tagName ?? n.nodeName).toLowerCase();
      if (n.sourceCodeLocation) elements++;
      if (ELEMENTS_REFUSED.has(tag)) return refuse("FORBIDDEN_ELEMENT", n);
      for (const attr of n.attrs) {
        const name = attr.name.toLowerCase();
        const value = attr.value;
        if (name.startsWith("on") || name === "srcdoc" || name === "formaction" || name === "action") return refuse("FORBIDDEN_ATTRIBUTE", n);
        if (tag === "meta" && name === "http-equiv" && /refresh/i.test(value)) return refuse("FORBIDDEN_ELEMENT", n);
        if (name === "style") { const css = cssProblem(value, policy, false); if (css) return refuse(css, n); continue; }
        if (NAME_ONLY.has(name) || (attr.prefix === "xmlns")) continue;
        const follows = FOLLOW_ATTRS.has(name) && (name !== "href" || tag === "a" || tag === "area");
        if (follows) { if (!linkAllowed(value, policy, literals, filled)) return refuse("LINKS_OUTSIDE", n); continue; }
        const loads = LOAD_ATTRS.has(name) || name === "href" || looksLikeAddress(value);
        if (loads) {
          const urls = SRCSET.has(name) ? srcsetCandidates(value) : [value];
          if (urls.some((u) => !hostAllowed(u, policy))) return refuse("LOADS_OUTSIDE", n);
        }
      }
      for (const c of n.childNodes ?? []) visit(c, tag);
      if (n.content) visit(n.content, tag);
      return;
    }
    for (const c of n.childNodes ?? []) visit(c, parent);
  };
  visit(doc, "");
  if (found) return found;
  // A tag the parser drops without an error (a <td> outside a table, an <img> in a <select>) is still read by some clients (Outlook's Word engine):
  // every `<` that opens a tag must have become an element.
  const opened = (html.match(/<[A-Za-z]/g) ?? []).length;
  if (opened !== elements) return { reason: "DROPPED_TAG", line: null };
  return null;
}
