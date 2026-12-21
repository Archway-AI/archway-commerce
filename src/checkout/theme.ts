// The checkout theme: the few tokens a shop may set for its hosted checkout, thank-you and order status pages and its emails. A token
// is a #RRGGBB colour, a whole number in a range, one of five font names, an https logo address or a short plain-text note. Nothing else a merchant
// sends reaches a page: the CSS below is built here from the parsed tokens, never copied from input. Pure: no database (src/shop/checkout-theme.ts
// stores the theme and checks the logo against the shop's own hosts).
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { UserError, readers } from "../admin/input.ts";
import { CSS } from "../email/templates.ts";
import { writesALink } from "../notifications/copy.ts";

/** The font names a theme may pick, and the stack each means on a page. Local fonts only: the pages allow no font host (font-src 'self'). */
export const FONT_STACKS = {
  system: 'system-ui, -apple-system, "Segoe UI", sans-serif',
  inter: 'Inter, system-ui, -apple-system, "Segoe UI", sans-serif',
  "plus-jakarta": '"Plus Jakarta Sans", system-ui, -apple-system, "Segoe UI", sans-serif',
  serif: 'Georgia, "Times New Roman", serif',
  mono: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
} as const;
export type FontFamily = keyof typeof FONT_STACKS;

/** A colour as `#RRGGBB`, upper case. Made only by `hexColor`. */
export type Hex = string & { readonly __hex: unique symbol };

export type CheckoutTheme = {
  colorScheme: "light" | "dark";
  accentColor: Hex;
  accentHoverColor: Hex;
  backgroundColor: Hex;
  summaryPanelColor: Hex;
  textColor: Hex;
  mutedTextColor: Hex;
  errorColor: Hex;
  inputTransparent: boolean;
  inputBackgroundColor: Hex;
  inputBorderColor: Hex;
  secondaryButtonColor: Hex;
  secondaryButtonBorderColor: Hex;
  linkColor: Hex;
  headerLayout: "bar" | "inline";
  headerBackgroundColor: Hex;
  headerTextColor: Hex;
  logoAlignment: "left" | "center";
  logoWidthPx?: number;
  cartLinkStyle: "text" | "icon" | "hidden";
  compactPolicyLinks: boolean;
  /** https, on a host the shop owns (checked against the shop's addresses where it is stored and again where it is shown). */
  logoUrl: string | null;
  logoMaxHeightPx: number;
  borderRadiusPx: number;
  fontFamily: FontFamily;
  /** Plain text, at most 280 characters, shown above and below each email. */
  emailHeaderNote: string | null;
  emailFooterNote: string | null;
};

const hex = (value: string) => value as Hex;

/** The checkout as it looks with no theme: the :root values of assets/checkout.css. */
export const DEFAULT_THEME: CheckoutTheme = Object.freeze({
  colorScheme: "light",
  textColor: hex("#1B1F1D"),
  mutedTextColor: hex("#5C6460"),
  errorColor: hex("#B91C1C"),
  inputTransparent: false,
  inputBackgroundColor: hex("#FFFFFF"),
  inputBorderColor: hex("#D4D8D5"),
  secondaryButtonColor: hex("#FFFFFF"),
  secondaryButtonBorderColor: hex("#D4D8D5"),
  linkColor: hex("#1D4B3C"),
  headerLayout: "bar",
  logoAlignment: "left",
  cartLinkStyle: "text",
  compactPolicyLinks: false,
  accentColor: hex("#1D4B3C"),
  accentHoverColor: hex("#1D4B3C"),
  backgroundColor: hex("#FFFFFF"),
  summaryPanelColor: hex("#F4F6F4"),
  headerBackgroundColor: hex("#FFFFFF"),
  headerTextColor: hex("#1B1F1D"),
  logoUrl: null,
  logoMaxHeightPx: 40,
  borderRadiusPx: 8,
  fontFamily: "system",
  emailHeaderNote: null,
  emailFooterNote: null,
});

const DARK_THEME: CheckoutTheme = {
  ...DEFAULT_THEME,
  colorScheme: "dark",
  backgroundColor: hex("#17191C"),
  summaryPanelColor: hex("#25282B"),
  headerBackgroundColor: hex("#17191C"),
  headerTextColor: hex("#FFFFFF"),
  textColor: hex("#FFFFFF"),
  mutedTextColor: hex("#A3A3A3"),
  errorColor: hex("#BE1E2D"),
  inputBackgroundColor: hex("#1C1C1C"),
  inputBorderColor: hex("#383838"),
  secondaryButtonColor: hex("#333333"),
  secondaryButtonBorderColor: hex("#525252"),
  linkColor: hex("#FFFFFF"),
};

/** WCAG 2 AA for body text. */
const MIN_CONTRAST = 4.5;
const LIGHT_INK = hex("#FFFFFF");
const DARK_INK = hex("#111827");
const NOTE_MAX = 280;
const LOGO_MAX = 2048;
/** Characters that could end a CSS string or an HTML attribute, or that a client drops from an address: never in a logo address. */
const QUOTING = new RegExp("[\"'()\\\\<>\\u0060\\s]");

const refuse = (field: string, message: string) => new UserError(400, message, { field, code: "INVALID" });

export function hexColor(field: string, value: unknown): Hex {
  if (typeof value !== "string" || !/^#[0-9a-fA-F]{6}$/.test(value)) throw refuse(field, `${field} must be a colour written #RRGGBB`);
  return hex(value.toUpperCase());
}

function wholeNumber(field: string, value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw refuse(field, `${field} must be a whole number from ${min} to ${max}`);
  return value;
}

function fontFamily(value: unknown): FontFamily {
  if (typeof value !== "string" || !Object.hasOwn(FONT_STACKS, value)) throw refuse("fontFamily", `fontFamily must be one of ${Object.keys(FONT_STACKS).join(", ")}`);
  return value as FontFamily;
}

/**
 * An https logo address: a host name (no IP literal, no localhost), no user or password, and none of the characters that could end a CSS string or an
 * HTML attribute. The shop-owned host check needs the database and is made by the caller. The server never fetches the logo; a browser or mail client does.
 */
const DNS_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
/** What withThemeCsp may add: an https origin with a DNS host, and a sha256 source. Nothing that could end or split a directive. */
const SAFE_ORIGIN = /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+(:\d{1,5})?$/;
const SAFE_HASH = /^'sha256-[A-Za-z0-9+/]+={0,2}'$/;

export function parseLogoUrl(value: unknown): string | null {
  if (value === null) return null;
  const bad = () => refuse("logoUrl", "logoUrl must be an https address of an image on one of the shop's own hosts");
  if (typeof value !== "string" || !value || value.length > LOGO_MAX || QUOTING.test(value)) throw bad();
  let url: URL;
  try { url = new URL(value); } catch { throw bad(); }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (url.protocol !== "https:" || url.username || url.password || isIP(host) || !host.includes(".") || host === "localhost" || host.endsWith(".localhost")) throw bad();
  // A DNS name, as the parser wrote it (punycode for an international name). The URL parser lets "&", ";" and "," through in a host, and the address
  // is served as written into the CSS and the page policy, where ";" would end the directive.
  if (!DNS_HOST.test(url.hostname)) throw bad();
  if (QUOTING.test(url.href)) throw bad();
  return url.href;
}

/** A note is one line of plain text. Links and template code are refused: a mail client turns a written address into a link. */
function note(field: string, value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string") throw refuse(field, `${field} must be text`);
  const text = value.replace(/\s*[\r\n\u2028\u2029]+\s*/g, " ").trim();
  if (!text) return null;
  if (/[\u0000-\u001f\u007f]/.test(text)) throw refuse(field, `${field} must be plain text`);
  if ([...text].length > NOTE_MAX) throw refuse(field, `${field} must be at most ${NOTE_MAX} characters`);
  // Read as NFKC, as a mail client may see full-width characters.
  const plain = text.normalize("NFKC");
  if (writesALink(plain)) throw refuse(field, `${field} cannot hold a web address`);
  if (/\{\{|\}\}|\{%|%\}/.test(plain)) throw refuse(field, `${field} cannot hold template code`);
  return text;
}

const channel = (c: number) => {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
/** WCAG 2 relative luminance of a #RRGGBB colour. */
const luminance = (color: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => channel(parseInt(color.slice(i, i + 2), 16)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
export const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
/** The text colour for a button of this colour: white or near-black, whichever reads better on it. */
export const inkOn = (color: Hex): Hex => (contrast(color, LIGHT_INK) >= contrast(color, DARK_INK) ? LIGHT_INK : DARK_INK);

const FIELDS = [...Object.keys(DEFAULT_THEME), "logoWidthPx"];

/**
 * A theme from untrusted input (a request body, a stored row, a store profile). A field left out takes its default, so `{}` is the default theme.
 * A wrong field is a 400 that names it.
 */
export function parseTheme(input: unknown): CheckoutTheme {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new UserError(400, "The theme must be an object", { code: "INVALID" });
  const body = input as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (!FIELDS.includes(key)) throw refuse(key, `${key} is not a theme setting (${FIELDS.join(", ")})`);
  }
  const has = (key: keyof CheckoutTheme) => Object.hasOwn(body, key) && body[key] !== undefined;
  const colorScheme = has("colorScheme") ? readers.oneOf("light", "dark")(body.colorScheme, "colorScheme") : DEFAULT_THEME.colorScheme;
  const defaults = colorScheme === "dark" ? DARK_THEME : DEFAULT_THEME;
  const color = (key: keyof CheckoutTheme & `${string}Color`, fallback = defaults[key]) => has(key) ? hexColor(key, body[key]) : fallback;
  const accentColor = color("accentColor");
  const backgroundColor = color("backgroundColor");
  const textColor = color("textColor");
  // Some older light themes have a mid-tone background. Keep their legible body ink when the default muted ink would disappear.
  const muted = contrast(defaults.mutedTextColor, backgroundColor) >= 3 ? defaults.mutedTextColor : textColor;
  const theme: CheckoutTheme = {
    colorScheme,
    accentColor,
    accentHoverColor: color("accentHoverColor", accentColor),
    textColor,
    mutedTextColor: color("mutedTextColor", muted),
    errorColor: color("errorColor"),
    inputTransparent: has("inputTransparent") ? readers.bool(body.inputTransparent, "inputTransparent") : defaults.inputTransparent,
    inputBackgroundColor: color("inputBackgroundColor"),
    inputBorderColor: color("inputBorderColor"),
    secondaryButtonColor: color("secondaryButtonColor"),
    secondaryButtonBorderColor: color("secondaryButtonBorderColor"),
    linkColor: color("linkColor", colorScheme === "light" ? accentColor : defaults.linkColor),
    headerLayout: has("headerLayout") ? readers.oneOf("bar", "inline")(body.headerLayout, "headerLayout") : defaults.headerLayout,
    logoAlignment: has("logoAlignment") ? readers.oneOf("left", "center")(body.logoAlignment, "logoAlignment") : defaults.logoAlignment,
    ...(has("logoWidthPx") ? { logoWidthPx: wholeNumber("logoWidthPx", body.logoWidthPx, 40, 300) } : {}),
    cartLinkStyle: has("cartLinkStyle") ? readers.oneOf("text", "icon", "hidden")(body.cartLinkStyle, "cartLinkStyle") : defaults.cartLinkStyle,
    compactPolicyLinks: has("compactPolicyLinks") ? readers.bool(body.compactPolicyLinks, "compactPolicyLinks") : defaults.compactPolicyLinks,
    backgroundColor,
    summaryPanelColor: color("summaryPanelColor"),
    headerBackgroundColor: color("headerBackgroundColor"),
    headerTextColor: color("headerTextColor"),
    logoUrl: has("logoUrl") ? parseLogoUrl(body.logoUrl) : null,
    logoMaxHeightPx: has("logoMaxHeightPx") ? wholeNumber("logoMaxHeightPx", body.logoMaxHeightPx, 20, 80) : DEFAULT_THEME.logoMaxHeightPx,
    borderRadiusPx: has("borderRadiusPx") ? wholeNumber("borderRadiusPx", body.borderRadiusPx, 0, 16) : DEFAULT_THEME.borderRadiusPx,
    fontFamily: has("fontFamily") ? fontFamily(body.fontFamily) : DEFAULT_THEME.fontFamily,
    emailHeaderNote: has("emailHeaderNote") ? note("emailHeaderNote", body.emailHeaderNote) : null,
    emailFooterNote: has("emailFooterNote") ? note("emailFooterNote", body.emailFooterNote) : null,
  };
  if (contrast(backgroundColor, textColor) < MIN_CONTRAST) throw refuse("backgroundColor", "The page text needs 4.5:1 contrast with backgroundColor");
  if (contrast(theme.summaryPanelColor, textColor) < MIN_CONTRAST) throw refuse("summaryPanelColor", "The summary text needs 4.5:1 contrast with summaryPanelColor");
  if (!theme.inputTransparent && contrast(theme.inputBackgroundColor, textColor) < MIN_CONTRAST) throw refuse("inputBackgroundColor", "Input text needs 4.5:1 contrast with inputBackgroundColor");
  if (contrast(theme.mutedTextColor, backgroundColor) < 3) throw refuse("mutedTextColor", "Muted text needs 3:1 contrast with backgroundColor");
  if (theme.headerLayout === "bar" && contrast(theme.headerTextColor, theme.headerBackgroundColor) < MIN_CONTRAST) {
    throw refuse("headerTextColor", "Header text needs 4.5:1 contrast with headerBackgroundColor");
  }
  return theme;
}

/** A stored theme, read back: the same parse as a write. A row that no longer parses is shown as the default, never as CSS. */
export function storedTheme(raw: unknown): CheckoutTheme {
  if (raw === null || raw === undefined) return DEFAULT_THEME;
  try { return parseTheme(raw); } catch { return DEFAULT_THEME; }
}

function stripeAppearance(theme: CheckoutTheme) {
  const border = `1px solid ${theme.inputBorderColor}`;
  return {
    theme: theme.colorScheme === "dark" ? "night" : "stripe",
    variables: {
      colorPrimary: theme.accentColor,
      colorBackground: theme.backgroundColor,
      colorText: theme.textColor,
      colorTextSecondary: theme.mutedTextColor,
      colorDanger: theme.errorColor,
      borderRadius: `${theme.borderRadiusPx}px`,
      fontFamily: FONT_STACKS[theme.fontFamily],
      spacingUnit: "4px",
    },
    rules: {
      ".Input": { border, backgroundColor: theme.inputTransparent ? "transparent" : theme.inputBackgroundColor },
      ".Tab": { border, backgroundColor: theme.secondaryButtonColor },
      ".Tab--selected": { borderColor: theme.linkColor, backgroundColor: theme.backgroundColor },
    },
  } as const;
}

export type StripeAppearance = ReturnType<typeof stripeAppearance>;
type ThemeStyle = { style: string; hash: string | null; logoOrigin: string | null };
export type CheckoutLayout = Pick<CheckoutTheme, "headerLayout" | "logoAlignment" | "cartLinkStyle" | "compactPolicyLinks" | "colorScheme">;
export type ThemeRender = ThemeStyle & { stripeAppearance: StripeAppearance; layout?: CheckoutLayout };

const NO_THEME: ThemeRender = { style: "", hash: null, logoOrigin: null, stripeAppearance: stripeAppearance(DEFAULT_THEME) };

const EMAIL_TOKENS = ["accentColor", "accentHoverColor", "backgroundColor", "summaryPanelColor", "headerBackgroundColor", "headerTextColor", "borderRadiusPx", "fontFamily", "textColor", "linkColor"] as const;
const PAGE_TOKENS = [...EMAIL_TOKENS, "colorScheme", "mutedTextColor", "errorColor", "inputTransparent", "inputBackgroundColor", "inputBorderColor",
  "secondaryButtonColor", "secondaryButtonBorderColor", "headerLayout", "logoAlignment", "cartLinkStyle", "compactPolicyLinks"] as const;

/**
 * The page side of a theme. `logo: false` drops the logo (it is no longer on one of the shop's hosts). The default look renders nothing, so a shop
 * with no theme serves its page and its policy unchanged.
 */
export function themeRender(theme: CheckoutTheme, opts: { logo?: boolean } = {}): ThemeRender {
  const logo = opts.logo === false ? null : theme.logoUrl;
  if (!logo && PAGE_TOKENS.every((k) => theme[k] === DEFAULT_THEME[k])) return NO_THEME;
  const appearance = stripeAppearance(theme);
  const { headerLayout, logoAlignment, cartLinkStyle, compactPolicyLinks, colorScheme } = theme;
  const layout = { headerLayout, logoAlignment, cartLinkStyle, compactPolicyLinks, colorScheme };
  const inline = headerLayout === "inline";
  const errorText = [theme.backgroundColor, theme.summaryPanelColor].every((bg) => contrast(theme.errorColor, bg) >= MIN_CONTRAST)
    ? theme.errorColor : theme.textColor;
  const width = theme.logoWidthPx ? `${theme.logoWidthPx}px` : "12rem";
  const rules = [
    `:root{color-scheme:${theme.colorScheme};--accent:${theme.accentColor};--accent-ink:${inkOn(theme.accentColor)};--paper:${theme.backgroundColor};--panel:${theme.summaryPanelColor};--radius:${theme.borderRadiusPx}px;`,
    `--ink:${theme.textColor};--muted:${theme.mutedTextColor};--danger:${theme.errorColor};--error-text:${errorText};--link:${theme.linkColor};--line:${theme.inputBorderColor};`,
    `--selected-bg:var(--panel);--error-bg:var(--paper);--input-bg:${appearance.rules[".Input"].backgroundColor};--secondary:${theme.secondaryButtonColor};--secondary-border:${theme.secondaryButtonBorderColor};--secondary-ink:${inkOn(theme.secondaryButtonColor)}}`,
    `body{background:${theme.backgroundColor};font-family:${FONT_STACKS[theme.fontFamily]}}`,
    `.button.primary:hover{background:${theme.accentHoverColor};border-color:${theme.accentHoverColor};color:${inkOn(theme.accentHoverColor)}}`,
    `.site-header{background:${inline ? theme.backgroundColor : theme.headerBackgroundColor}}`,
    `.site-header .brand,.site-header .back{color:${inline ? theme.textColor : theme.headerTextColor}}`,
    // The logo stands in for the shop's name, which stays the link's text for a screen reader. A logo image of the page's own markup gives way to it.
    ...(logo ? [
      `.site-header .brand{display:block;width:min(${width},60vw);height:${theme.logoMaxHeightPx}px;background:url("${logo}") ${theme.logoAlignment} center/contain no-repeat;color:transparent;overflow:hidden;white-space:nowrap}`,
      ".site-header .brand img{display:none}",
    ] : []),
  ];
  const css = rules.join("");
  return { layout, stripeAppearance: appearance, style: `<style>${css}</style>`, hash: `'sha256-${createHash("sha256").update(css, "utf8").digest("base64")}'`, logoOrigin: logo ? new URL(logo).origin : null };
}

/**
 * A page's Content-Security-Policy with its theme allowed: the style element's hash in style-src, and the logo's origin in img-src. A style-src that
 * already allows inline style gets no hash (a hash would switch 'unsafe-inline' off). Unchanged when the page has no theme.
 */
export function withThemeCsp(csp: string, render: ThemeStyle, blocks?: { iconOrigins: string[]; hash: string | null },
  allowImage?: (origin: string) => boolean): string {
  if (!render.hash && !render.logoOrigin && !blocks?.hash && !blocks?.iconOrigins.length) return csp;
  // Defence in depth: a value that is not a plain origin or hash leaves the policy as it was (the style is then blocked, and the page looks default).
  if ((render.logoOrigin && !SAFE_ORIGIN.test(render.logoOrigin)) || (render.hash && !SAFE_HASH.test(render.hash))) return csp;
  const add = (name: string, value: string | null, directives: string[]) => {
    if (!value || (name === "img-src" && allowImage && !allowImage(value))) return directives;
    const i = directives.findIndex((d) => d.split(" ")[0] === name);
    if (i < 0) return [...directives, `${name} ${value}`];
    const parts = directives[i].split(" ");
    if (parts.includes(value) || (name === "style-src" && parts.includes("'unsafe-inline'"))) return directives;
    return directives.map((d, j) => (j === i ? `${d} ${value}` : d));
  };
  let directives = add("img-src", render.logoOrigin, add("style-src", render.hash, csp.split("; ")));
  if (blocks?.hash && SAFE_HASH.test(blocks.hash)) directives = add("style-src", blocks.hash, directives);
  for (const origin of blocks?.iconOrigins ?? []) {
    if (SAFE_ORIGIN.test(origin)) directives = add("img-src", origin, directives);
  }
  return directives.join("; ");
}

/** The font stacks of an email: no quotes (the stack sits in a style attribute), and the email's own Arial for the system choice. */
const EMAIL_FONTS: Record<FontFamily, string> = {
  system: "Arial,Helvetica,sans-serif",
  inter: "Inter,Arial,Helvetica,sans-serif",
  "plus-jakarta": "Plus Jakarta Sans,Arial,Helvetica,sans-serif",
  serif: "Georgia,Times New Roman,serif",
  mono: "Menlo,Consolas,Courier New,monospace",
};

/**
 * What the default email shell (notifications/catalogue.ts) reads as `brand`: style strings built here from the parsed tokens, the logo when it may be
 * shown, and the two notes as plain text (the body engine escapes them once). `themed` is false for the default look, and then every string is the
 * shell's default, so an unthemed shop's mail is unchanged byte for byte.
 */
export type EmailBrand = {
  themed: boolean;
  body_style: string;
  card_style: string;
  header_style: string;
  link_style: string;
  logo_url: string;
  logo_height: number;
  header_note: string;
  footer_note: string;
};

export function emailBrand(theme: CheckoutTheme, opts: { logo?: boolean } = {}): EmailBrand {
  const logo = opts.logo === false ? null : theme.logoUrl;
  const notes = { header_note: theme.emailHeaderNote ?? "", footer_note: theme.emailFooterNote ?? "" };
  if (!logo && EMAIL_TOKENS.every((k) => theme[k] === DEFAULT_THEME[k])) {
    return { themed: false, body_style: CSS.body, card_style: CSS.card, header_style: "", link_style: CSS.link, logo_url: "", logo_height: theme.logoMaxHeightPx, ...notes };
  }
  const r = theme.borderRadiusPx;
  const link = contrast(theme.linkColor, theme.backgroundColor) >= MIN_CONTRAST ? theme.linkColor : theme.textColor;
  const headerInk = contrast(theme.headerTextColor, theme.headerBackgroundColor) >= MIN_CONTRAST ? theme.headerTextColor : inkOn(theme.headerBackgroundColor);
  return {
    themed: true,
    body_style: `margin:0;padding:24px 12px;background:#f4f4f2;font-family:${EMAIL_FONTS[theme.fontFamily]};font-size:16px;line-height:1.5;color:#1a1a1a;`,
    card_style: `max-width:600px;margin:0 auto;background:${theme.backgroundColor};color:${theme.textColor};border:1px solid #d9d9d4;border-radius:${r}px;padding:24px;`,
    header_style: `margin:-24px -24px 24px;padding:16px 24px;background:${theme.headerBackgroundColor};color:${headerInk};border-radius:${r}px ${r}px 0 0;font-size:14px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;`,
    link_style: `color:${link};`,
    logo_url: logo ?? "",
    logo_height: theme.logoMaxHeightPx,
    ...notes,
  };
}
