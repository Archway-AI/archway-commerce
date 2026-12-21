// The checkout theme's tokens. Each token is validated on its own terms; nothing a merchant sends reaches a page as CSS or HTML
// except a colour, a whole number, a font stack from a fixed list, or an https logo address.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { UserError } from "../admin/input.ts";
import { DEFAULT_THEME, parseTheme, themeRender, withThemeCsp } from "./theme.ts";

const refusedField = (input: unknown): string | string[] | null | undefined => {
  try {
    parseTheme(input);
  } catch (error) {
    assert.ok(error instanceof UserError, String(error));
    assert.equal(error.status, 400);
    return error.userErrors?.[0]?.field?.[0] ?? null;
  }
  assert.fail(`accepted ${JSON.stringify(input)}`);
};

test("an empty theme is the default: today's white, charcoal and emerald, the system fonts and an 8px radius", () => {
  assert.deepEqual(parseTheme({}), DEFAULT_THEME);
  assert.equal(DEFAULT_THEME.accentColor, "#1D4B3C");
  assert.equal(DEFAULT_THEME.backgroundColor, "#FFFFFF");
  assert.equal(DEFAULT_THEME.borderRadiusPx, 8);
  assert.equal(DEFAULT_THEME.fontFamily, "system");
  assert.equal(DEFAULT_THEME.logoUrl, null);
});

test("the default theme adds nothing to a page: no style element, no policy change", () => {
  const render = themeRender(DEFAULT_THEME);
  assert.equal(render.style, "");
  const csp = "default-src 'none'; style-src 'self'; img-src 'self' data:";
  assert.equal(withThemeCsp(csp, render), csp);
});

test("colours must be #RRGGBB; anything else names its field", () => {
  for (const bad of ["red", "#fff", "#12345", "#1234567", "#GGGGGG", "rgb(0,0,0)", "#000000;}", " #000000", 1193046, null]) {
    assert.equal(refusedField({ accentColor: bad }), "accentColor", String(bad));
  }
  for (const field of ["accentHoverColor", "backgroundColor", "summaryPanelColor", "headerBackgroundColor", "headerTextColor"]) {
    assert.equal(refusedField({ [field]: "#fff;}</style><script>alert(1)</script>" }), field);
  }
  assert.equal(parseTheme({ accentColor: "#aa00ff" }).accentColor, "#AA00FF");
});

test("CSS and HTML injection payloads are refused in every token", () => {
  const payloads = ["#000000}body{background:url(//evil.test/x)}", "</style><script>alert(1)</script>", "expression(alert(1))", "url(//evil.test)", "#000000\\0a"];
  for (const p of payloads) {
    for (const field of ["accentColor", "backgroundColor", "headerTextColor", "fontFamily", "logoUrl"]) assert.equal(refusedField({ [field]: p }), field, `${field} ${p}`);
  }
});

test("numbers are whole and in range: radius 0..16, logo height 20..80", () => {
  assert.equal(parseTheme({ borderRadiusPx: 0 }).borderRadiusPx, 0);
  assert.equal(parseTheme({ borderRadiusPx: 16 }).borderRadiusPx, 16);
  for (const bad of [-1, 17, 4.5, "8", Number.NaN]) assert.equal(refusedField({ borderRadiusPx: bad }), "borderRadiusPx", String(bad));
  assert.equal(parseTheme({ logoMaxHeightPx: 20 }).logoMaxHeightPx, 20);
  assert.equal(parseTheme({ logoMaxHeightPx: 64 }).logoMaxHeightPx, 64);
  assert.equal(parseTheme({ logoMaxHeightPx: 80 }).logoMaxHeightPx, 80);
  for (const bad of [19, 81, 32.5, "40"]) assert.equal(refusedField({ logoMaxHeightPx: bad }), "logoMaxHeightPx", String(bad));
});

test("an existing light payload keeps its layout and readable colours when reloaded", () => {
  const theme = parseTheme({ backgroundColor: "#909090", accentColor: "#563298", logoMaxHeightPx: 64 });
  assert.equal(theme.colorScheme, "light");
  assert.equal(theme.headerLayout, "bar");
  assert.equal(theme.logoAlignment, "left");
  assert.equal(theme.cartLinkStyle, "text");
  assert.equal(theme.compactPolicyLinks, false);
  assert.equal(theme.linkColor, theme.accentColor);
  assert.equal(theme.mutedTextColor, theme.textColor);
  assert.deepEqual(parseTheme(JSON.parse(JSON.stringify(theme))), theme);
  const appearance = themeRender(theme).stripeAppearance;
  assert.equal(appearance.theme, "stripe");
  assert.equal(appearance.variables.colorPrimary, "#563298");
  assert.equal(appearance.rules[".Input"].backgroundColor, "#FFFFFF");
});

test("dark theme and Elements agree on the visible surface, buttons, ink, font and error colour", () => {
  const theme = parseTheme({
    colorScheme: "dark", accentColor: "#D77C32", errorColor: "#E5677B", backgroundColor: "#102130",
    inputTransparent: true, inputBackgroundColor: "#FAFAFA", inputBorderColor: "#677995", linkColor: "#DEFDEF",
    secondaryButtonColor: "#EEEEEE", fontFamily: "serif", borderRadiusPx: 4,
  });
  const { stripeAppearance: appearance, style, hash } = themeRender(theme);
  assert.equal(appearance.theme, "night");
  assert.equal(appearance.variables.colorPrimary, theme.accentColor);
  assert.equal(appearance.variables.colorBackground, theme.backgroundColor);
  assert.equal(appearance.variables.colorText, "#FFFFFF");
  assert.equal(appearance.variables.colorTextSecondary, theme.mutedTextColor);
  assert.equal(appearance.variables.colorDanger, theme.errorColor);
  assert.equal(appearance.variables.borderRadius, "4px");
  assert.match(appearance.variables.fontFamily, /^Georgia/);
  assert.deepEqual(appearance.rules[".Input"], { border: "1px solid #677995", backgroundColor: "transparent" });
  assert.equal(appearance.rules[".Tab--selected"].borderColor, theme.linkColor);
  for (const token of ["--ink:#FFFFFF", "--danger:#E5677B", "--input-bg:transparent", "--link:#DEFDEF", "--secondary-ink:#111827"]) {
    assert.ok(style.includes(token), token);
  }
  assert.equal(hash, "'sha256-" + createHash("sha256").update(style.slice(7, -8)).digest("base64") + "'");
  assert.deepEqual(parseTheme(JSON.parse(JSON.stringify(theme))), theme);
});

test("error text stays legible when the merchant's error colour works only as a border", () => {
  const theme = parseTheme({ colorScheme: "dark", errorColor: "#222222" });
  const { style, stripeAppearance } = themeRender(theme);
  assert.match(style, /--danger:#222222;/);
  assert.ok(style.includes("--error-text:" + theme.textColor));
  assert.equal(stripeAppearance.variables.colorDanger, theme.errorColor);
});

test("contrast checks use the configured text, effective input surface and visible header", () => {
  const dark = { colorScheme: "dark" };
  for (const field of ["backgroundColor", "summaryPanelColor", "inputBackgroundColor"]) {
    assert.equal(refusedField({ ...dark, [field]: "#EEEEEE" }), field);
  }
  assert.equal(refusedField({ ...dark, mutedTextColor: "#242424" }), "mutedTextColor");
  assert.equal(refusedField({ ...dark, headerTextColor: "#111111" }), "headerTextColor");
  assert.equal(refusedField({ textColor: "#B3B3B3" }), "backgroundColor");
  const inline = parseTheme({ ...dark, headerLayout: "inline", headerTextColor: "#111111", inputTransparent: true, inputBackgroundColor: "#EEEEEE" });
  assert.equal(inline.headerLayout, "inline");
  assert.equal(themeRender(inline).stripeAppearance.rules[".Input"].backgroundColor, "transparent");
});

test("only known layout options, boolean switches and hex colours are accepted", () => {
  for (const field of ["textColor", "mutedTextColor", "errorColor", "inputBackgroundColor", "inputBorderColor", "secondaryButtonColor", "secondaryButtonBorderColor", "linkColor"]) {
    assert.equal(refusedField({ [field]: "red" }), field);
  }
  for (const field of ["colorScheme", "headerLayout", "logoAlignment", "cartLinkStyle", "inputTransparent", "compactPolicyLinks"]) {
    for (const value of [null, "true", 1]) assert.equal(refusedField({ [field]: value }), field);
  }
  for (const width of [39, 301, 40.5, "50", null]) assert.equal(refusedField({ logoWidthPx: width }), "logoWidthPx");
  for (const width of [40, 300]) {
    const theme = parseTheme({ logoWidthPx: width, logoUrl: "https://store.example/logo.png", logoAlignment: "center", cartLinkStyle: "icon" });
    assert.ok(themeRender(theme).style.includes(`width:min(${width}px,60vw)`));
  }
});

test("the font is one of five names; no font host or stack is accepted", () => {
  for (const name of ["system", "inter", "plus-jakarta", "serif", "mono"]) assert.equal(parseTheme({ fontFamily: name }).fontFamily, name);
  for (const bad of ["Comic Sans", "https://fonts.googleapis.com/css?family=Inter", "inter;}", "INTER", ""]) assert.equal(refusedField({ fontFamily: bad }), "fontFamily", bad);
});

test("the logo is an https address with a host name, no user, no IP literal, no local host and no quoting characters", () => {
  assert.equal(parseTheme({ logoUrl: "https://cdn.shop.example/logo.png" }).logoUrl, "https://cdn.shop.example/logo.png");
  assert.equal(parseTheme({ logoUrl: null }).logoUrl, null);
  for (const bad of [
    "http://cdn.shop.example/logo.png", "javascript:alert(1)", "data:image/png;base64,AAAA", "//cdn.shop.example/logo.png", "https://user:pw@cdn.shop.example/l.png",
    "https://127.0.0.1/logo.png", "https://[::1]/logo.png", "https://localhost/logo.png", "https://10.0.0.8/logo.png", "https://cdn.shop.example/a\"b.png",
    "https://cdn.shop.example/a'b.png", "https://cdn.shop.example/a(b).png", "https://cdn.shop.example/a b.png", `https://cdn.shop.example/${"a".repeat(2100)}`, "",
  ]) {
    assert.equal(refusedField({ logoUrl: bad }), "logoUrl", bad.slice(0, 80));
  }
});

test("email notes are plain text of at most 280 characters, with no link and no template code", () => {
  assert.equal(parseTheme({ emailFooterNote: "Thanks for shopping with us <3 & see you soon" }).emailFooterNote, "Thanks for shopping with us <3 & see you soon");
  assert.equal(parseTheme({ emailHeaderNote: "  Free returns\nwithin 30 days  " }).emailHeaderNote, "Free returns within 30 days");
  assert.equal(parseTheme({ emailHeaderNote: "é".repeat(280) }).emailHeaderNote?.length, 280);
  assert.equal(parseTheme({ emailHeaderNote: "" }).emailHeaderNote, null);
  for (const bad of ["x".repeat(281), "Visit https://evil.test", "see www.evil.test", "{{ customer.email }}", "{% if x %}", "a\u0000b", 42]) {
    assert.equal(refusedField({ emailHeaderNote: bad }), "emailHeaderNote", String(bad).slice(0, 40));
  }
  assert.equal(refusedField({ emailFooterNote: "y".repeat(281) }), "emailFooterNote");
});

test("an unknown key is refused by name, including the names every object has", () => {
  assert.equal(refusedField({ accentColour: "#000000" }), "accentColour");
  for (const key of ["constructor", "__proto__", "toString"]) assert.equal(refusedField(JSON.parse(`{"${key}": "#000000"}`)), key);
  assert.equal(refusedField([]), null);
  assert.equal(refusedField("theme"), null);
});

test("colours that leave text unreadable are refused: page and panel against the text colour, header text against its background", () => {
  assert.equal(refusedField({ backgroundColor: "#202020" }), "backgroundColor");
  assert.equal(refusedField({ summaryPanelColor: "#333333" }), "summaryPanelColor");
  assert.equal(refusedField({ headerBackgroundColor: "#FFFFFF", headerTextColor: "#EEEEEE" }), "headerTextColor");
  assert.equal(parseTheme({ headerBackgroundColor: "#111827", headerTextColor: "#FFFFFF" }).headerTextColor, "#FFFFFF");
});

test("a theme becomes one style element whose hash the page policy allows; the button ink follows the accent's contrast", () => {
  const theme = parseTheme({ accentColor: "#FFD700", accentHoverColor: "#123456", backgroundColor: "#FAFAF5", borderRadiusPx: 0, fontFamily: "serif", headerBackgroundColor: "#111827", headerTextColor: "#FFFFFF" });
  const render = themeRender(theme);
  const match = /^<style>([^<]*)<\/style>$/.exec(render.style);
  assert.ok(match, render.style);
  const css = match[1];
  assert.match(css, /--accent:#FFD700/);
  assert.match(css, /--accent-ink:#111827/, "dark ink on gold");
  assert.match(css, /--paper:#FAFAF5/);
  assert.match(css, /--radius:0px/);
  assert.match(css, /Georgia/);
  assert.match(css, /\.site-header\{background:#111827/);
  assert.match(css, /:hover\{[^}]*background:#123456[^}]*color:#FFFFFF/, "light ink on the dark hover colour");
  const hash = `'sha256-${createHash("sha256").update(css, "utf8").digest("base64")}'`;
  const csp = withThemeCsp("default-src 'none'; style-src 'self'; img-src 'self' data:; font-src 'self'", render);
  assert.equal(csp, `default-src 'none'; style-src 'self' ${hash}; img-src 'self' data:; font-src 'self'`);
  assert.equal(themeRender(parseTheme({ accentColor: "#1D1D1D" })).style.includes("--accent-ink:#FFFFFF"), true, "light ink on near-black");
});

test("a logo shows in the header and its origin, only, is added to img-src; a policy that allows inline style gets no hash", () => {
  const render = themeRender(parseTheme({ logoUrl: "https://cdn.shop.example/brand/logo.svg", logoMaxHeightPx: 48 }));
  assert.match(render.style, /url\("https:\/\/cdn\.shop\.example\/brand\/logo\.svg"\)/);
  assert.match(render.style, /height:48px/);
  const csp = withThemeCsp("default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:", render);
  assert.equal(csp, "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://cdn.shop.example");
  assert.equal(themeRender(parseTheme({ logoUrl: "https://cdn.shop.example/l.png" }), { logo: false }).style, "", "a logo the shop may no longer use is dropped, and nothing else differs from the default");
});

// An address whose host holds an HTML entity (or any character a host name cannot have) would reach the CSS and the page policy as
// written, where nothing decodes it: "&sol;;sandbox" ends img-src and starts a sandbox directive that stops Stripe.js.
const ENTITY_LOGOS = ["https://shop.brand.example&sol;;sandbox/x.png", "https://shop.brand.example&sol;.evil.example/x.png", "https://shop.brand.example,evil.example/x.png", "https://shop.brand.example&amp;/x.png"];

test("a logo's host must be a DNS name: entities, semicolons and commas are refused", () => {
  for (const logoUrl of ENTITY_LOGOS) {
    assert.throws(() => parseTheme({ logoUrl }), (e: unknown) => e instanceof UserError && e.field?.[0] === "logoUrl", logoUrl);
  }
  assert.equal(parseTheme({ logoUrl: "https://xn--bcher-kva.example/logo.png" }).logoUrl, "https://xn--bcher-kva.example/logo.png");
  assert.equal(parseTheme({ logoUrl: "https://bücher.example/logo.png" }).logoUrl, "https://xn--bcher-kva.example/logo.png", "an international name is kept as its punycode");
});

test("withThemeCsp never adds a value that could end or split a directive", () => {
  const csp = "default-src 'self'; img-src 'self'; style-src 'self'; script-src 'self' https://js.stripe.com";
  for (const logoOrigin of ["https://shop.brand.example&sol;;sandbox", "https://a.example, https://b.example", "https://a.example 'unsafe-inline'", "https://a.example\nx"]) {
    assert.equal(withThemeCsp(csp, { style: "<style>x</style>", hash: "'sha256-AAAA'", logoOrigin }), csp, JSON.stringify(logoOrigin));
  }
  assert.equal(withThemeCsp(csp, { style: "<style>x</style>", hash: "'sha256-AA;AA'", logoOrigin: null }), csp, "a hash that is not one is not added");
  assert.match(withThemeCsp(csp, { style: "<style>x</style>", hash: "'sha256-AAAA'", logoOrigin: "https://shop.brand.example:8443" }), /img-src 'self' https:\/\/shop\.brand\.example:8443; style-src 'self' 'sha256-AAAA';/);
});

test("an email note refuses a link after NFKC, and a bare domain with a path", () => {
  for (const emailFooterNote of ["Pay at evil.example/pay", "https：／／evil.example"]) {
    assert.throws(() => parseTheme({ emailFooterNote }), (e: unknown) => e instanceof UserError && e.field?.[0] === "emailFooterNote", emailFooterNote);
  }
  assert.equal(parseTheme({ emailFooterNote: "Made at evil.example, with care" }).emailFooterNote, "Made at evil.example, with care");
});

// The email notes share the copy's link check (writesALink), so the same forms are refused and the same sentences kept.
test("an email note refuses a link with a port, a query, a mail or script scheme, one slash, or a look-alike full stop or slash", () => {
  for (const emailHeaderNote of ["evil.example:8080/pay", "evil.example?pay=1", "evil.example#pay", "mailto:a@evil.example", "tel:+15550001111", "javascript:alert(1)", "data:text/html,hi", "http:/evil.example", "evil\u3002example/pay", "evil\uff61example/pay", "evil.example\u2044pay", "evil.example\u2215pay", "evil.example\uff0fpay"]) {
    assert.throws(() => parseTheme({ emailHeaderNote }), (e: unknown) => e instanceof UserError && e.field?.[0] === "emailHeaderNote", emailHeaderNote);
  }
  for (const emailHeaderNote of ["Ratio 1.5/2 is fine", "Visit evil.example today", "Thanks. See you", "Have you seen evil.example? It is new.", "Your data: we keep it safe."]) {
    assert.equal(parseTheme({ emailHeaderNote }).emailHeaderNote, emailHeaderNote, emailHeaderNote);
  }
});
