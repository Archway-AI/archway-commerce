// What a packing slip may contain once its template is rendered. The template is markup a person wrote, and a slip is opened by staff with a
// customer's name, address and phone on it, so the page must not be able to make a browser contact another host (an image or a stylesheet with the
// customer's data in its address, a meta refresh, a link) and must run no script. The page's Content-Security-Policy (packing-slip.ts, pageCsp)
// blocks the loads in the browser; this is the second layer, which also covers the things a policy does not (meta refresh, link prefetch, links).
//
// An allow-list, not a black list: a tag or an attribute that is not named here is dropped, and its text stays. The text is the template's own and the
// data it printed, which the engine has already escaped, so nothing here decodes or re-encodes entities. An address is accepted only when its raw text
// matches a strict shape, so a case, entity or whitespace trick leaves nothing that a browser would read as another address.
//
// An image is allowed when it is one the shop itself holds: a data: image, or a file in the shop's own media folder (`/media/<org>/<file>`, on this
// server or on the storage origin the deployment configures). Nothing else, so nothing a template says can name another host.
const ALLOWED_TAGS = new Set([
  "section", "article", "header", "footer", "main", "div", "span", "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "table", "thead", "tbody", "tfoot", "tr", "th", "td",
  "caption", "colgroup", "col", "ul", "ol", "li", "dl", "dt", "dd", "strong", "b", "em", "i", "u", "s", "small", "sub", "sup", "mark", "code", "pre", "blockquote",
  "address", "time", "img", "a", "figure", "figcaption", "style",
]);
const VOID = new Set(["br", "hr", "img", "col"]);
/** Elements dropped with everything inside them (their content is code, data or a different document). */
const DROP_WITH_CONTENT = new Set(["script", "noscript", "template", "iframe", "object", "embed", "svg", "math", "textarea", "title", "xmp", "noembed", "noframes", "select", "head"]);
const GLOBAL_ATTRS = new Set(["class", "id", "title", "lang", "dir", "colspan", "rowspan", "align", "valign", "width", "height", "scope", "style"]);

export type SlipImagePolicy = { orgId: string; /** Origins (`https://host`) of the shop's media storage, beside this server's own relative `/media/` paths. */ origins: readonly string[] };

const FILE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.(?:png|jpg|webp|gif|avif)";
const DATA_IMAGE = /^data:image\/(?:png|jpeg|gif|webp|avif);base64,[A-Za-z0-9+/]+={0,2}$/;

/** The address when it names an image the shop holds, else null. Strict: the whole raw text must match, with no query, no fragment and no entity. */
export function shopImageUrl(raw: string, policy: SlipImagePolicy): string | null {
  if (DATA_IMAGE.test(raw)) return raw;
  const org = policy.orgId.toLowerCase();
  const path = new RegExp(`^(?:/media)?/${org}/${FILE}$`, "i");
  if (raw.startsWith("/")) return raw.startsWith("//") || !new RegExp(`^/media/${org}/${FILE}$`, "i").test(raw) ? null : raw;
  if (/[\s\\&"'<>`]/.test(raw)) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.href !== raw || url.username || url.password || url.search || url.hash) return null;
  if (!policy.origins.some((o) => o === url.origin) || !path.test(url.pathname)) return null;
  return raw;
}

/** CSS escapes (`\75rl(`) decoded, so a function name cannot hide behind one. */
const unescapeCss = (css: string) => css.replace(/\\([0-9a-fA-F]{1,6})\s?|\\([\s\S])/g, (_m, hex: string | undefined, other: string | undefined) => {
  if (other !== undefined) return other === "\n" ? "" : other;
  const code = parseInt(hex!, 16);
  return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? "" : String.fromCodePoint(code);
});

/** A style sheet or style attribute with every address that is not the shop's own image removed. */
export function safeCss(css: string, policy: SlipImagePolicy): string {
  const kept: string[] = [];
  // Each step can build what the next one removes (`\\72l(`, `@imp@import;ort`), so the steps repeat until the text stops changing. Text that is still changing after many rounds is not a slip's style: it is dropped.
  let out = css.replace(/\u0000/g, "");
  for (let round = 0; ; round++) {
    const next = unescapeCss(out).replace(/\/\*[\s\S]*?\*\//g, "").replace(/</g, "").replace(/@import[^;{}]*;?/gi, "");
    if (next === out) break;
    if (round >= 16) return "";
    out = next;
  }
  out = out.replace(/\burl\s*\(\s*(["']?)([^"')]*)\1\s*\)/gi, (_m, _q: string, inner: string) => {
    const ok = shopImageUrl(inner.trim(), policy);
    if (!ok) return "none";
    kept.push(ok);
    return `\u0000${kept.length - 1}\u0000`;
  });
  // Any other function that takes an address, and a `url(` that never closed: gone with what it held.
  out = out.replace(/(?:-webkit-)?(?:url|image-set|cross-fade|image|src|element|paint|expression)\s*\([^)};]*\)?/gi, "none").replace(/(?:-moz-binding|behavior)\s*:/gi, "removed:");
  return out.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => `url("${kept[Number(i)]}")`);
}

const escapeAttr = (v: string) => v.replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** An attribute value as a browser reads it: numeric references and the few named ones that can spell CSS syntax decoded once. Any other `&name;` stays as the text it is. */
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", lpar: "(", rpar: ")", colon: ":", semi: ";", sol: "/", bsol: "\\", period: ".", comma: ",", num: "#", excl: "!", Tab: "\t", NewLine: "\n", nbsp: "\u00a0" };
const decodeEntities = (v: string) => v.replace(/&(?:#[xX]([0-9a-fA-F]{1,8})|#(\d{1,10})|([A-Za-z][A-Za-z0-9]{1,8}));?/g, (m, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
  if (name !== undefined) return Object.hasOwn(NAMED, name) && m.endsWith(";") ? NAMED[name] : m;
  const code = hex !== undefined ? parseInt(hex, 16) : Number(dec);
  return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? "" : String.fromCodePoint(code);
});
/** A style attribute value: its ampersands are written as entities too, so that what the browser reads back is the text that was checked. */
const escapeStyleAttr = (v: string) => escapeAttr(v.replace(/&/g, "&amp;"));
const escapeText = (v: string) => v.replace(/</g, "&lt;");

type Attr = { name: string; value: string };

/** Reads the attributes of a tag that starts at `i` (just after the tag name). Returns null when the tag never ends. */
function readAttrs(html: string, start: number): { attrs: Attr[]; end: number; selfClosing: boolean } | null {
  const attrs: Attr[] = [];
  let i = start;
  let selfClosing = false;
  for (;;) {
    while (i < html.length && /[\s/]/.test(html[i])) { selfClosing = html[i] === "/"; i++; }
    if (i >= html.length) return null;
    if (html[i] === ">") return { attrs, end: i + 1, selfClosing };
    let j = i;
    while (j < html.length && !/[\s=/>]/.test(html[j])) j++;
    const name = html.slice(i, j).toLowerCase();
    if (j === i) { i++; continue; }
    selfClosing = false;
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
    // The first of a repeated attribute counts, as in a browser.
    if (!attrs.some((a) => a.name === name)) attrs.push({ name, value });
  }
}

function openTag(tag: string, attrs: Attr[], policy: SlipImagePolicy): string | null {
  const out: string[] = [];
  for (const { name, value } of attrs) {
    if (name === "style") { const css = safeCss(decodeEntities(value), policy); if (css.trim()) out.push(`style="${escapeStyleAttr(css)}"`); continue; }
    if (name === "src" && tag === "img") { const ok = shopImageUrl(value, policy); if (ok) out.push(`src="${escapeAttr(ok)}"`); continue; }
    if (name === "alt" && tag === "img") { out.push(`alt="${escapeAttr(value)}"`); continue; }
    if (name === "href" && tag === "a") { if (/^#[A-Za-z0-9_-]*$/.test(value)) out.push(`href="${value}"`); continue; }
    if (GLOBAL_ATTRS.has(name) || /^aria-[a-z-]+$/.test(name)) out.push(`${name}="${escapeAttr(value)}"`);
  }
  if (tag === "img" && !out.some((a) => a.startsWith("src="))) return null;
  return `<${tag}${out.length ? ` ${out.join(" ")}` : ""}>`;
}

/** The slip's markup reduced to what it may contain. Never throws; an input it cannot read is cut at the point where it stops making sense. */
export function sanitizeSlipHtml(html: string, policy: SlipImagePolicy): string {
  const out: string[] = [];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) { out.push(escapeText(html.slice(i))); break; }
    if (lt > i) out.push(escapeText(html.slice(i, lt)));
    i = lt;
    if (html.startsWith("<!--", i)) { const end = html.indexOf("-->", i + 4); i = end < 0 ? html.length : end + 3; continue; }
    if (html[i + 1] === "!" || html[i + 1] === "?") { const end = html.indexOf(">", i); i = end < 0 ? html.length : end + 1; continue; }
    const closing = html[i + 1] === "/";
    const nameStart = i + (closing ? 2 : 1);
    const m = /^[A-Za-z][A-Za-z0-9-]*/.exec(html.slice(nameStart, nameStart + 40));
    if (!m) { out.push("&lt;"); i++; continue; }
    const tag = m[0].toLowerCase();
    const afterName = nameStart + m[0].length;
    if (closing) {
      const end = html.indexOf(">", afterName);
      i = end < 0 ? html.length : end + 1;
      if (ALLOWED_TAGS.has(tag) && !VOID.has(tag)) out.push(`</${tag}>`);
      continue;
    }
    const read = readAttrs(html, afterName);
    if (!read) break;
    i = read.end;
    if (DROP_WITH_CONTENT.has(tag)) {
      const close = new RegExp(`</${tag}[\\s/>]`, "i").exec(html.slice(i));
      i = close ? i + close.index + close[0].length - 1 : html.length;
      const end = html.indexOf(">", i);
      i = end < 0 ? html.length : end + 1;
      continue;
    }
    if (tag === "style") {
      const close = /<\/style[\s/>]/i.exec(html.slice(i));
      const css = html.slice(i, close ? i + close.index : html.length);
      i = close ? i + close.index + close[0].length - 1 : html.length;
      const end = html.indexOf(">", i);
      i = end < 0 ? html.length : end + 1;
      out.push(`<style>${safeCss(css, policy)}</style>`);
      continue;
    }
    if (!ALLOWED_TAGS.has(tag)) continue;
    const open = openTag(tag, read.attrs, policy);
    if (open) out.push(open);
  }
  return out.join("");
}
