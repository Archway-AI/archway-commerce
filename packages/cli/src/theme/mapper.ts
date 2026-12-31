// Maps a scanned Shopify theme onto Archway: theme settings become design tokens and checkout theme hints, templates become storefront
// routes with the Storefront GraphQL query each one needs, and `{% schema %}` blocks become section summaries with Archway field types.
// Every list is sorted, so the same theme always yields the same plan.
import { API_VERSION } from "../../../../src/http/api-version.ts";
import { analyzeLiquid, analyzeScript, cmp, lineAt } from "./liquid.ts";
import type { LiquidAnalysis, ManualItem } from "./liquid.ts";
import type { Diagnostic, ThemeFile, ThemeScan } from "./scanner.ts";

export const PLAN_FORMAT = "archway.theme-migration-plan.v1";
export type Target = "nextjs" | "hydrogen" | "astro";
export const TARGETS: readonly Target[] = ["astro", "hydrogen", "nextjs"];
export type Readiness = "auto_mapped" | "ai_assisted" | "manual_review";
const RANK: Record<Readiness, number> = { auto_mapped: 0, ai_assisted: 1, manual_review: 2 };
const worst = (...values: Readiness[]): Readiness => values.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), "auto_mapped");

export type Citation = { path: string; line: number };
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Generated file and identifier names. Anything a theme supplies is checked against this before it names a file. */
export const SLUG = /^[a-z0-9][a-z0-9._-]*$/;
export function slugOf(name: string): string | null {
  const slug = name.toLowerCase().replace(/\//g, "-");
  return SLUG.test(slug) && !slug.includes("..") ? slug : null;
}
/** Section and snippet names as a theme may reference them. */
const THEME_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// ---- Storefront GraphQL ------------------------------------------------------------------------------------------------------------------

const PRICE = "{ amount currencyCode }";
const CARD = `id handle title featuredImage { url altText } priceRange { minVariantPrice ${PRICE} }`;

/** The exact documents the scaffold sends to `POST /api/<version>/graphql.json`. Each is validated against src/storefront.schema.graphql in tests. */
export const STOREFRONT_QUERIES: Record<string, string> = {
  ArticlePage: `query ArticlePage($blog: String!, $handle: String!) { blog(handle: $blog) { handle title articleByHandle(handle: $handle) { id handle title contentHtml publishedAt image { url altText } seo { title description } } } }`,
  BlogPage: `query BlogPage($handle: String!) { blog(handle: $handle) { id handle title articles(first: 20) { nodes { id handle title excerpt publishedAt image { url altText } } } } }`,
  CartPage: `query CartPage($id: ID!) { cart(id: $id) { id checkoutUrl totalQuantity cost { subtotalAmount ${PRICE} totalAmount ${PRICE} } lines(first: 100) { nodes { id quantity merchandise { ... on ProductVariant { id title product { handle title } } } } } } }`,
  CollectionPage: `query CollectionPage($handle: String!, $first: Int = 24, $after: String) { collection(handle: $handle) { id handle title descriptionHtml image { url altText } products(first: $first, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${CARD} } } } }`,
  CollectionsPage: `query CollectionsPage { collections(first: 50) { nodes { id handle title image { url altText } } } }`,
  IndexPage: `query IndexPage { shop { name description } collections(first: 8) { nodes { id handle title } } products(first: 8) { nodes { ${CARD} } } }`,
  PagePage: `query PagePage($handle: String!) { page(handle: $handle) { id handle title body seo { title description } } }`,
  ProductPage: `query ProductPage($handle: String!) { product(handle: $handle) { id handle title vendor descriptionHtml featuredImage { url altText } options { name } variants(first: 100) { nodes { id title availableForSale price ${PRICE} compareAtPrice ${PRICE} selectedOptions { name value } } } seo { title description } } }`,
  SearchPage: `query SearchPage($query: String!) { search(query: $query, first: 24, types: [PRODUCT]) { nodes { ... on Product { ${CARD} } } } }`,
};

/**
 * Customer Account API documents for `POST /:shopId/account/customer/api/<version>/graphql`,
 * authenticated with a Customer Account OIDC + PKCE access token (validated against
 * `src/customer/customer-account.schema.graphql`).
 */
export const CUSTOMER_ACCOUNT_QUERIES: Record<string, string> = {
  CustomerAccountPage: `query CustomerAccountPage { customer { id firstName lastName emailAddress { emailAddress } orders(first: 20) { nodes { id name processedAt } } } }`,
  CustomerAddressesPage: `query CustomerAddressesPage { customer { id defaultAddress { id address1 city zoneCode territoryCode zip } addresses(first: 20) { nodes { id address1 address2 city zoneCode territoryCode zip } } } }`,
  CustomerOrderPage: `query CustomerOrderPage($id: ID!) { order(id: $id) { id name processedAt totalPrice { amount currencyCode } } }`,
};

/** Where a variable's value comes from: a dynamic route segment, a search parameter, or the visitor's session (loaded client-side). */
export type VariableSource = { from: "param" | "search" | "session"; name: string };
export type RouteSpec = {
  path: string;
  nextjs: string;
  hydrogen: string;
  astro: string;
  query: string | null;
  customerAccountQuery?: string | null;
  variables: Record<string, VariableSource>;
  readiness: Readiness;
  note?: string;
};

const param = (name: string): VariableSource => ({ from: "param", name });
/** Shopify template types (the template name before any `.alternate` suffix) and the route each becomes. */
export const ROUTES: Record<string, RouteSpec> = {
  "404": { path: "*", nextjs: "app/not-found.tsx", hydrogen: "app/routes/$.tsx", astro: "src/pages/404.astro", query: null, variables: {}, readiness: "auto_mapped" },
  article: { path: "/blogs/[blog]/[handle]", nextjs: "app/blogs/[blog]/[handle]/page.tsx", hydrogen: "app/routes/blogs.$blog.$handle.tsx", astro: "src/pages/blogs/[blog]/[handle].astro", query: "ArticlePage", variables: { blog: param("blog"), handle: param("handle") }, readiness: "auto_mapped" },
  blog: { path: "/blogs/[handle]", nextjs: "app/blogs/[handle]/page.tsx", hydrogen: "app/routes/blogs.$handle._index.tsx", astro: "src/pages/blogs/[handle].astro", query: "BlogPage", variables: { handle: param("handle") }, readiness: "auto_mapped" },
  cart: { path: "/cart", nextjs: "app/cart/page.tsx", hydrogen: "app/routes/cart.tsx", astro: "src/pages/cart.astro", query: "CartPage", variables: { id: { from: "session", name: "cartId" } }, readiness: "auto_mapped", note: "Load the cart with the id your storefront stores after cartCreate" },
  collection: { path: "/collections/[handle]", nextjs: "app/collections/[handle]/page.tsx", hydrogen: "app/routes/collections.$handle.tsx", astro: "src/pages/collections/[handle].astro", query: "CollectionPage", variables: { handle: param("handle") }, readiness: "auto_mapped" },
  "customers/account": { path: "/account", nextjs: "app/account/page.tsx", hydrogen: "app/routes/account._index.tsx", astro: "src/pages/account/index.astro", query: null, customerAccountQuery: "CustomerAccountPage", variables: {}, readiness: "ai_assisted", note: `Use the Customer Account API (OIDC + PKCE sign-in and POST /:shopId/account/customer/api/${API_VERSION}/graphql) with the customer query and customerUpdate mutation` },
  "customers/activate_account": { path: "/account/activate", nextjs: "app/account/activate/page.tsx", hydrogen: "app/routes/account.activate.tsx", astro: "src/pages/account/activate.astro", query: null, variables: {}, readiness: "ai_assisted", note: "Archway uses passwordless OIDC + PKCE sign-in via the Customer Account API instead of Storefront account activation" },
  "customers/addresses": { path: "/account/addresses", nextjs: "app/account/addresses/page.tsx", hydrogen: "app/routes/account.addresses.tsx", astro: "src/pages/account/addresses.astro", query: null, customerAccountQuery: "CustomerAddressesPage", variables: {}, readiness: "ai_assisted", note: `Use the Customer Account API (POST /:shopId/account/customer/api/${API_VERSION}/graphql) with customer { addresses } and customerAddressCreate, customerAddressUpdate, and customerAddressDelete mutations` },
  "customers/login": { path: "/account/login", nextjs: "app/account/login/page.tsx", hydrogen: "app/routes/account.login.tsx", astro: "src/pages/account/login.astro", query: null, variables: {}, readiness: "ai_assisted", note: "Use the Customer Account API OIDC + PKCE sign-in flow (discover endpoints from /.well-known/openid-configuration and /.well-known/customer-account-api)" },
  "customers/order": { path: "/account/orders/[id]", nextjs: "app/account/orders/[id]/page.tsx", hydrogen: "app/routes/account.orders.$id.tsx", astro: "src/pages/account/orders/[id].astro", query: null, customerAccountQuery: "CustomerOrderPage", variables: {}, readiness: "ai_assisted", note: `Use the Customer Account API (POST /:shopId/account/customer/api/${API_VERSION}/graphql) with the order(id:) query` },
  "customers/register": { path: "/account/register", nextjs: "app/account/register/page.tsx", hydrogen: "app/routes/account.register.tsx", astro: "src/pages/account/register.astro", query: null, variables: {}, readiness: "ai_assisted", note: "Archway provisions accounts during passwordless Customer Account API OIDC + PKCE sign-in; update profile fields with customerUpdate" },
  "customers/reset_password": { path: "/account/reset", nextjs: "app/account/reset/page.tsx", hydrogen: "app/routes/account.reset.tsx", astro: "src/pages/account/reset.astro", query: null, variables: {}, readiness: "ai_assisted", note: "Archway uses passwordless Customer Account API OIDC + PKCE sign-in (email code verification), so no password reset flow is needed" },
  index: { path: "/", nextjs: "app/page.tsx", hydrogen: "app/routes/_index.tsx", astro: "src/pages/index.astro", query: "IndexPage", variables: {}, readiness: "auto_mapped" },
  "list-collections": { path: "/collections", nextjs: "app/collections/page.tsx", hydrogen: "app/routes/collections._index.tsx", astro: "src/pages/collections/index.astro", query: "CollectionsPage", variables: {}, readiness: "auto_mapped" },
  page: { path: "/pages/[handle]", nextjs: "app/pages/[handle]/page.tsx", hydrogen: "app/routes/pages.$handle.tsx", astro: "src/pages/pages/[handle].astro", query: "PagePage", variables: { handle: param("handle") }, readiness: "auto_mapped" },
  product: { path: "/products/[handle]", nextjs: "app/products/[handle]/page.tsx", hydrogen: "app/routes/products.$handle.tsx", astro: "src/pages/products/[handle].astro", query: "ProductPage", variables: { handle: param("handle") }, readiness: "auto_mapped" },
  search: { path: "/search", nextjs: "app/search/page.tsx", hydrogen: "app/routes/search.tsx", astro: "src/pages/search.astro", query: "SearchPage", variables: { query: { from: "search", name: "q" } }, readiness: "auto_mapped" },
};

// ---- Sections ----------------------------------------------------------------------------------------------------------------------------

// Tables keyed by theme-supplied names are Maps, so a name such as `constructor` or `__proto__` never reads an Object.prototype member.

/** Dawn section types that have an Archway landing-page section (src/content/sections/definitions.ts). */
export const SECTION_MATCHES: ReadonlyMap<string, string> = new Map([
  ["collapsible-content", "section_faq"],
  ["collection-list", "section_collection_list"],
  ["email-signup-banner", "section_newsletter_signup"],
  ["featured-collection", "section_featured_collection"],
  ["image-banner", "section_hero"],
  ["image-with-text", "section_image_with_text"],
  ["newsletter", "section_newsletter_signup"],
  ["rich-text", "section_rich_text"],
  ["testimonials", "section_testimonials"],
]);

/** Shopify setting input types: the Archway metafield type that holds the value, and the TypeScript type of the prop. `null` means no equivalent. */
export const SETTING_TYPES: ReadonlyMap<string, { archway: string | null; ts: string }> = new Map(Object.entries({
  article: { archway: "metaobject_reference", ts: "string" },
  blog: { archway: "metaobject_reference", ts: "string" },
  checkbox: { archway: "boolean", ts: "boolean" },
  collection: { archway: "collection_reference", ts: "string" },
  collection_list: { archway: "list.collection_reference", ts: "string[]" },
  color: { archway: "color", ts: "string" },
  color_background: { archway: "single_line_text_field", ts: "string" },
  color_scheme: { archway: "single_line_text_field", ts: "string" },
  font_picker: { archway: "single_line_text_field", ts: "string" },
  html: { archway: null, ts: "string" },
  image_picker: { archway: "file_reference", ts: "string" },
  inline_richtext: { archway: "rich_text_field", ts: "string" },
  link_list: { archway: "single_line_text_field", ts: "string" },
  liquid: { archway: null, ts: "string" },
  metaobject: { archway: "metaobject_reference", ts: "string" },
  number: { archway: "number_decimal", ts: "number" },
  page: { archway: "page_reference", ts: "string" },
  product: { archway: "product_reference", ts: "string" },
  product_list: { archway: "list.product_reference", ts: "string[]" },
  radio: { archway: "single_line_text_field", ts: "string" },
  range: { archway: "number_integer", ts: "number" },
  richtext: { archway: "rich_text_field", ts: "string" },
  select: { archway: "single_line_text_field", ts: "string" },
  text: { archway: "single_line_text_field", ts: "string" },
  text_alignment: { archway: "single_line_text_field", ts: "string" },
  textarea: { archway: "multi_line_text_field", ts: "string" },
  url: { archway: "url", ts: "string" },
  video: { archway: "file_reference", ts: "string" },
  video_url: { archway: "url", ts: "string" },
} satisfies Record<string, { archway: string | null; ts: string }>));
/** Sidebar labels in the theme editor, not inputs. */
const DISPLAY_ONLY = new Set(["header", "paragraph"]);

export type SettingPlan = { id: string; type: string; label: string | null; archwayType: string | null; tsType: string; line: number };
export type BlockPlan = { type: string; name: string | null; settings: SettingPlan[]; line: number };
export type SectionPlan = {
  type: string;
  slug: string;
  source: Citation;
  name: string | null;
  archwaySection: string | null;
  settings: SettingPlan[];
  blocks: BlockPlan[];
  presets: string[];
  objects: string[];
  metafields: string[];
  renders: string[];
  usedBy: string[];
  readiness: Readiness;
  reasons: string[];
};
export type SectionInstance = { id: string; type: string; disabled: boolean; settings: Json; blocks: { type: string; settings: Json }[] };
export type RoutePlan = {
  template: string;
  slug: string;
  type: string;
  format: "json" | "liquid";
  source: Citation;
  alternate: boolean;
  path: string | null;
  file: string | null;
  query: string | null;
  customerAccountQuery: string | null;
  sections: SectionInstance[];
  objects: string[];
  readiness: Readiness;
  reasons: string[];
};
export type SnippetPlan = { name: string; source: Citation; renders: string[]; objects: string[]; readiness: Readiness; reasons: string[] };
export type LayoutPlan = { name: string; source: Citation; renders: string[]; readiness: Readiness; reasons: string[] };
export type DesignToken = { name: string; value: string; source: Citation };
export type CheckoutHints = { accentColor?: string; backgroundColor?: string; textColor?: string; borderRadiusPx?: number; fontFamily?: string };

export type ThemePlan = {
  format: typeof PLAN_FORMAT;
  target: Target;
  storefront: { apiVersion: string; graphqlPath: string; apiBaseUrl: string | null; orgId: string | null; env: string[] };
  summary: Record<Readiness, number> & { layouts: number; templates: number; sections: number; snippets: number; designTokens: number; manualReview: number };
  designTokens: { colors: DesignToken[]; typography: DesignToken[]; radii: DesignToken[]; spacing: DesignToken[] };
  checkoutThemeHints: CheckoutHints;
  routes: RoutePlan[];
  sections: SectionPlan[];
  snippets: SnippetPlan[];
  layouts: LayoutPlan[];
  queries: Record<string, string>;
  customerAccountQueries: Record<string, string>;
  manualReview: ManualItem[];
  diagnostics: Diagnostic[];
};

export const STOREFRONT_ENV = ["ARCHWAY_API_BASE_URL", "ARCHWAY_ORG_ID", "ARCHWAY_STOREFRONT_TOKEN"];

// ---- Design tokens -----------------------------------------------------------------------------------------------------------------------

const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const RGB = /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(?:,\s*(?:0|1|0?\.\d{1,4})\s*)?\)$/;
const FONT_HANDLE = /^([a-z0-9]+(?:_[a-z0-9]+)*)_([nio])([1-9])$/;
const TOKEN_NAME = /^--[a-z]+(?:-[a-z0-9]+)+$/;
const UNITS = new Set(["px", "%", "rem", "em"]);

function tokenName(prefix: string, ...parts: string[]): string | null {
  const name = `--${prefix}-${parts.map((p) => p.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")).filter(Boolean).join("-")}`;
  return TOKEN_NAME.test(name) ? name : null;
}

function cssColor(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  if (HEX.test(v)) return v.toLowerCase();
  if (RGB.test(v)) return v.replace(/\s+/g, "");
  return null;
}

/** A plain decimal under 100,000. Numbers JavaScript prints in exponent form (`1e-7`, `1e+21`) are refused: they are not CSS lengths. */
function cssNumber(value: unknown): number | null {
  const n = typeof value === "string" && /^-?\d{1,5}(?:\.\d{1,3})?$/.test(value.trim()) ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && Math.abs(n) < 100_000 && !/[eE]/.test(String(n)) ? n : null;
}

function fontFromHandle(handle: string): { family: string; weight: number; style: string } | null {
  const m = FONT_HANDLE.exec(handle);
  if (!m) return null;
  const family = m[1]!.split("_").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
  return { family, weight: Number(m[3]) * 100, style: m[2] === "n" ? "normal" : m[2] === "i" ? "italic" : "oblique" };
}

function readJson(file: ThemeFile | undefined, diagnostics: Diagnostic[]): unknown {
  if (!file) return undefined;
  try {
    // Shopify writes /* comments */ at the top of generated JSON files.
    return JSON.parse(file.text.replace(/^﻿?\s*\/\*[\s\S]*?\*\/\s*/, ""));
  } catch {
    diagnostics.push({ path: file.path, message: "Not valid JSON" });
    return undefined;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function designTokens(files: Map<string, ThemeFile>, diagnostics: Diagnostic[]) {
  const tokens = { colors: [] as DesignToken[], typography: [] as DesignToken[], radii: [] as DesignToken[], spacing: [] as DesignToken[] };
  const dataFile = files.get("config/settings_data.json");
  const data = readJson(dataFile, diagnostics);
  if (!dataFile || !isObject(data)) return tokens;
  const schemaTypes = new Map<string, { type: string; unit: string | null }>();
  const schema = readJson(files.get("config/settings_schema.json"), diagnostics);
  for (const group of Array.isArray(schema) ? schema : []) {
    for (const s of isObject(group) && Array.isArray(group.settings) ? group.settings : []) {
      if (isObject(s) && typeof s.id === "string" && typeof s.type === "string") {
        schemaTypes.set(s.id, { type: s.type, unit: typeof s.unit === "string" ? s.unit : null });
      }
    }
  }
  let current = data.current;
  if (typeof current === "string") current = isObject(data.presets) && Object.hasOwn(data.presets, current) ? data.presets[current] : undefined;
  if (!isObject(current)) {
    diagnostics.push({ path: dataFile.path, message: "No current settings to read design tokens from" });
    return tokens;
  }
  const line = lineAt(dataFile.text);
  const cite = (key: string): Citation => {
    const at = dataFile.text.indexOf(JSON.stringify(key));
    return { path: dataFile.path, line: at < 0 ? 1 : line(at) };
  };
  const seen = new Set<string>();
  const add = (list: DesignToken[], name: string | null, value: string, source: Citation) => {
    if (!name || seen.has(name)) return;
    seen.add(name);
    list.push({ name, value, source });
  };
  const dropped = (key: string) => diagnostics.push({ path: dataFile.path, message: `Dropped setting ${JSON.stringify(key)}: its value is not a plain CSS value` });

  for (const key of Object.keys(current).sort(cmp)) {
    const value = current[key];
    if (key === "color_schemes" && isObject(value)) {
      for (const scheme of Object.keys(value).sort(cmp)) {
        const entry = value[scheme];
        const settings = isObject(entry) && isObject(entry.settings) ? entry.settings : {};
        for (const k of Object.keys(settings).sort(cmp)) {
          const color = cssColor(settings[k]);
          if (color) add(tokens.colors, tokenName("color", scheme, k), color, cite(scheme));
          else if (typeof settings[k] === "string" && /^[#r]/.test(settings[k] as string)) dropped(`${scheme}.${k}`);
        }
      }
      continue;
    }
    const declared = schemaTypes.get(key);
    const type = declared?.type;
    if (type === "color" || (!type && typeof value === "string" && HEX.test(value.trim()))) {
      const color = cssColor(value);
      if (color) add(tokens.colors, tokenName("color", key.replace(/^colors?_/, "")), color, cite(key));
      else if (typeof value === "string" && value) dropped(key);
      continue;
    }
    if (type === "font_picker" || (!type && key.startsWith("type_") && typeof value === "string" && FONT_HANDLE.test(value))) {
      const font = typeof value === "string" ? fontFromHandle(value) : null;
      if (!font) {
        if (value) dropped(key);
        continue;
      }
      const base = key.replace(/^type_/, "");
      add(tokens.typography, tokenName("font", base, "family"), `"${font.family}", system-ui, sans-serif`, cite(key));
      add(tokens.typography, tokenName("font", base, "weight"), String(font.weight), cite(key));
      add(tokens.typography, tokenName("font", base, "style"), font.style, cite(key));
      continue;
    }
    if (!(type === "range" || type === "number" || !type)) continue;
    const n = cssNumber(value);
    if (n === null) {
      if (typeof value === "number" && /radius|spacing|padding|margin|gap|width|scale/.test(key)) dropped(key);
      continue;
    }
    const unit = declared?.unit && UNITS.has(declared.unit) ? declared.unit : "px";
    if (/radius/.test(key)) add(tokens.radii, tokenName("radius", key.replace(/_?radius$/, "")), `${n}${unit}`, cite(key));
    else if (/spacing|padding|margin|gap|width/.test(key)) add(tokens.spacing, tokenName("space", key), `${n}${unit}`, cite(key));
    else if (key.startsWith("type_") && /scale/.test(key)) add(tokens.typography, tokenName("font", key.replace(/^type_/, "")), `${n}%`, cite(key));
  }
  for (const list of Object.values(tokens)) list.sort((a, b) => cmp(a.name, b.name));
  return tokens;
}

/** #RRGGBB upper case, the only colour form the Archway checkout theme accepts. */
function checkoutHex(value: string): string | undefined {
  if (/^#[0-9a-f]{6}$/.test(value)) return value.toUpperCase();
  if (/^#[0-9a-f]{3}$/.test(value)) return `#${[...value.slice(1)].map((c) => c + c).join("")}`.toUpperCase();
  return undefined;
}

function checkoutHints(tokens: ThemePlan["designTokens"]): CheckoutHints {
  const pick = (list: DesignToken[], patterns: RegExp[]) => {
    for (const pattern of patterns) {
      const hit = list.find((t) => pattern.test(t.name) && checkoutHex(t.value));
      if (hit) return checkoutHex(hit.value);
    }
    return undefined;
  };
  const hints: CheckoutHints = {};
  const accent = pick(tokens.colors, [/^--color-scheme-1-button$/, /-button$/, /accent/]);
  const background = pick(tokens.colors, [/^--color-scheme-1-background$/, /background/]);
  const text = pick(tokens.colors, [/^--color-scheme-1-text$/, /-text$/, /text/]);
  if (accent) hints.accentColor = accent;
  if (background) hints.backgroundColor = background;
  if (text) hints.textColor = text;
  const radius = tokens.radii.find((t) => /button/.test(t.name) && /^\d+px$/.test(t.value)) ?? tokens.radii.find((t) => /^\d+px$/.test(t.value));
  if (radius) hints.borderRadiusPx = Number.parseInt(radius.value, 10);
  const body = tokens.typography.find((t) => /^--font-body[a-z0-9-]*-family$/.test(t.name));
  if (body) {
    const family = /^"([^"]+)"/.exec(body.value)?.[1] ?? "";
    hints.fontFamily = /mono/i.test(family) ? "mono"
      : /^inter$/i.test(family) ? "inter"
      : /plus jakarta/i.test(family) ? "plus-jakarta"
      : /serif|georgia|garamond|playfair|lora|merriweather|baskerville|times|caslon|bodoni/i.test(family) && !/sans/i.test(family) ? "serif"
      : "system";
  }
  return hints;
}

// ---- Templates and sections --------------------------------------------------------------------------------------------------------------

function settingPlans(settings: { id: string; type: string; label: string | null; line: number }[]): SettingPlan[] {
  return settings.filter((s) => !DISPLAY_ONLY.has(s.type)).map((s) => {
    const known = SETTING_TYPES.get(s.type);
    return { id: s.id, type: s.type, label: s.label, archwayType: known?.archway ?? null, tsType: known?.ts ?? "unknown", line: s.line };
  });
}

function sortJson(value: unknown): Json {
  if (Array.isArray(value)) return value.map(sortJson);
  if (isObject(value)) return Object.fromEntries(Object.keys(value).sort(cmp).map((k) => [k, sortJson(value[k])]));
  if (typeof value === "string" || typeof value === "boolean" || value === null) return value;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Reads an OS 2.0 JSON template or section group: `{ sections: { id: { type, settings, blocks, block_order } }, order: [id] }`. */
function jsonTemplate(file: ThemeFile, diagnostics: Diagnostic[], manual: ManualItem[]): SectionInstance[] {
  const json = readJson(file, diagnostics);
  if (!isObject(json) || !isObject(json.sections)) {
    if (json !== undefined) diagnostics.push({ path: file.path, message: "A JSON template needs a sections object" });
    return [];
  }
  const sections = json.sections;
  const line = lineAt(file.text);
  const order = new Set(Array.isArray(json.order) ? json.order.filter((id): id is string => typeof id === "string" && Object.hasOwn(sections, id)) : []);
  const ids = [...order, ...Object.keys(sections).sort(cmp).filter((id) => !order.has(id))];
  return ids.flatMap((id): SectionInstance[] => {
    const entry = sections[id];
    if (!isObject(entry) || typeof entry.type !== "string") {
      diagnostics.push({ path: file.path, message: `Section ${JSON.stringify(id)} has no type` });
      return [];
    }
    const blocks = isObject(entry.blocks) ? entry.blocks : {};
    const blockOrder = new Set(Array.isArray(entry.block_order) ? entry.block_order.filter((b): b is string => typeof b === "string" && Object.hasOwn(blocks, b)) : []);
    const blockIds = [...blockOrder, ...Object.keys(blocks).sort(cmp).filter((b) => !blockOrder.has(b))];
    const instanceBlocks = blockIds.flatMap((b) => {
      const block = blocks[b];
      if (!isObject(block) || typeof block.type !== "string") return [];
      if (block.type.startsWith("shopify://apps/")) {
        const at = file.text.indexOf(block.type);
        manual.push({ code: "app_block", path: file.path, line: at < 0 ? 1 : line(at), detail: `App block ${JSON.stringify(block.type)} in section ${JSON.stringify(id)}` });
        return [];
      }
      return [{ type: block.type, settings: sortJson(block.settings ?? {}) }];
    });
    if (entry.type.startsWith("shopify://apps/") || entry.type === "apps") {
      const at = file.text.indexOf(JSON.stringify(entry.type));
      manual.push({ code: "app_block", path: file.path, line: at < 0 ? 1 : line(at), detail: `App section ${JSON.stringify(entry.type)}` });
    }
    return [{ id, type: entry.type, disabled: entry.disabled === true, settings: sortJson(entry.settings ?? {}), blocks: instanceBlocks }];
  });
}

function reasonsFor(manual: ManualItem[]): string[] {
  return [...new Set(manual.map((m) => `${m.code}: ${m.detail} (${m.path}:${m.line})`))];
}

export type PlanOptions = { target: Target; apiBaseUrl?: string | null; orgId?: string | null };

export function buildPlan(scan: ThemeScan, options: PlanOptions): ThemePlan {
  const diagnostics = [...scan.diagnostics];
  const manual: ManualItem[] = [];
  const files = new Map(scan.files.map((f) => [f.path, f]));
  const analyses = new Map<string, LiquidAnalysis>();
  for (const file of scan.files) {
    if (file.path.endsWith(".liquid")) {
      const analysis = analyzeLiquid(file.path, file.text);
      analyses.set(file.path, analysis);
      manual.push(...analysis.manual);
    } else if (file.dir === "assets" && file.path.endsWith(".js")) {
      manual.push(...analyzeScript(file.path, file.text));
    }
  }
  // Review items from the file analyses, grouped by file once so each template, section, snippet and layout is a lookup.
  const manualByPath = new Map<string, ManualItem[]>();
  for (const m of manual) {
    const list = manualByPath.get(m.path);
    if (list) list.push(m);
    else manualByPath.set(m.path, [m]);
  }
  const manualIn = (path: string): ManualItem[] => manualByPath.get(path) ?? [];
  const renders = (a: LiquidAnalysis | undefined) => [...new Set((a?.references ?? []).map((r) => `${r.kind}:${r.target}`))].sort(cmp);

  // Sections, by the name templates use (`sections/<type>.liquid`).
  const sectionFiles = scan.files.filter((f) => f.dir === "sections" && f.path.endsWith(".liquid"));
  const sectionByType = new Map<string, SectionPlan>();
  const slugs = new Set<string>();
  for (const file of sectionFiles) {
    const type = file.path.slice("sections/".length, -".liquid".length);
    const slug = slugOf(type);
    if (!slug || slugs.has(`section:${slug}`)) {
      diagnostics.push({ path: file.path, message: "Skipped: the section name does not make a unique safe file name" });
      continue;
    }
    slugs.add(`section:${slug}`);
    const analysis = analyses.get(file.path)!;
    const schema = analysis.schema;
    const settings = settingPlans(schema?.settings ?? []);
    const archwaySection = SECTION_MATCHES.get(type) ?? null;
    const own = manualIn(file.path);
    const reasons = reasonsFor(own);
    let readiness: Readiness = "auto_mapped";
    if (own.length) readiness = "manual_review";
    if (!schema) {
      readiness = worst(readiness, "ai_assisted");
      reasons.push("No {% schema %}: settings must be inferred from the markup");
    }
    if (!archwaySection) {
      readiness = worst(readiness, "ai_assisted");
      reasons.push(options.target === "astro"
        ? "No matching Archway section definition: convert the markup to an Astro component"
        : "No matching Archway section definition: convert the markup to a React component");
    }
    const unmapped = settings.filter((s) => !s.archwayType).map((s) => s.id);
    if (unmapped.length) {
      readiness = worst(readiness, "ai_assisted");
      reasons.push(`Settings without an Archway field type: ${unmapped.join(", ")}`);
    }
    const metafields = analysis.metafields.map((m) => `${m.owner}.metafields.${m.namespace}.${m.key}`);
    for (const m of analysis.metafields) {
      readiness = worst(readiness, "ai_assisted");
      reasons.push(`Reads ${m.owner}.metafields.${m.namespace}.${m.key} (${file.path}:${m.line}): select ${m.owner} { metafield(namespace: ${JSON.stringify(m.namespace)}, key: ${JSON.stringify(m.key)}) { value type } }`);
    }
    sectionByType.set(type, {
      type, slug, source: { path: file.path, line: schema?.line ?? 1 }, name: schema?.name ?? null, archwaySection, settings,
      blocks: (schema?.blocks ?? []).map((b) => ({ type: b.type, name: b.name, settings: settingPlans(b.settings), line: b.line })),
      presets: [...schema?.presets ?? []].sort(cmp), objects: analysis.objects.map((o) => o.path), metafields, renders: renders(analysis),
      usedBy: [], readiness, reasons,
    });
  }

  // Templates.
  const routes: RoutePlan[] = [];
  const primaryFiles = new Set<string>();
  for (const file of scan.files.filter((f) => f.dir === "templates" && /\.(?:json|liquid)$/.test(f.path))) {
    const format = file.path.endsWith(".json") ? "json" : "liquid";
    const template = file.path.slice("templates/".length).replace(/\.(?:json|liquid)$/, "");
    const slug = slugOf(template);
    if (!slug || slugs.has(`template:${slug}`)) {
      diagnostics.push({ path: file.path, message: "Skipped: the template name does not make a unique safe file name" });
      continue;
    }
    slugs.add(`template:${slug}`);
    const [base, ...suffix] = template.split(".");
    const type = base!;
    const spec = Object.hasOwn(ROUTES, type) ? ROUTES[type]! : null;
    const alternate = suffix.length > 0;
    const templateManual: ManualItem[] = [];
    const analysis = analyses.get(file.path);
    const sections = format === "json"
      ? jsonTemplate(file, diagnostics, templateManual)
      : [...new Set((analysis?.references ?? []).filter((r) => r.kind === "section").map((r) => r.target))]
        .map((type) => ({ id: type, type, disabled: false, settings: {}, blocks: [] }));
    manual.push(...templateManual);
    const own = [...templateManual, ...manualIn(file.path)];
    const reasons = reasonsFor(own);
    let readiness: Readiness = spec ? spec.readiness : "manual_review";
    if (spec?.note) reasons.push(spec.note);
    if (!spec) reasons.push(`Shopify template type ${JSON.stringify(type)} has no Archway storefront route`);
    if (own.length) readiness = "manual_review";
    if (format === "liquid") {
      readiness = worst(readiness, "ai_assisted");
      reasons.push("Vintage Liquid template: convert its markup to the template component");
    }
    if (alternate) reasons.push(`Alternate template: render it for ${type}s assigned the ${JSON.stringify(suffix.join("."))} template`);
    for (const sectionType of [...new Set(sections.map((s) => s.type))]) {
      const section = THEME_NAME.test(sectionType) ? sectionByType.get(sectionType) : undefined;
      if (!section) {
        if (sectionType.startsWith("shopify://apps/") || sectionType === "apps") continue;
        readiness = "manual_review";
        reasons.push(`Section ${JSON.stringify(sectionType)} has no file sections/<name>.liquid in the theme`);
        diagnostics.push({ path: file.path, message: `Unknown section ${JSON.stringify(sectionType)}` });
        continue;
      }
      section.usedBy.push(template);
      if (RANK[section.readiness] > RANK.auto_mapped) reasons.push(`Section ${section.type} is ${section.readiness}`);
      readiness = worst(readiness, section.readiness);
    }
    const target = spec ? spec[options.target] : null;
    const primary = !!target && !alternate && !primaryFiles.has(target);
    if (primary) primaryFiles.add(target);
    routes.push({
      template, slug, type, format, source: { path: file.path, line: 1 }, alternate, path: spec?.path ?? null, file: primary ? target : null,
      query: spec?.query ?? null, customerAccountQuery: spec?.customerAccountQuery ?? null,
      sections: sections.filter((s) => s.type !== "apps" && !s.type.startsWith("shopify://apps/")),
      objects: analysis?.objects.map((o) => o.path) ?? [], readiness, reasons: [...new Set(reasons)],
    });
  }
  for (const section of sectionByType.values()) section.usedBy = [...new Set(section.usedBy)].sort(cmp);

  const snippets: SnippetPlan[] = scan.files.filter((f) => f.dir === "snippets" && f.path.endsWith(".liquid")).map((file) => {
    const analysis = analyses.get(file.path)!;
    const own = manualIn(file.path);
    return {
      name: file.path.slice("snippets/".length, -".liquid".length), source: { path: file.path, line: 1 }, renders: renders(analysis),
      objects: analysis.objects.map((o) => o.path), readiness: own.length ? "manual_review" : "ai_assisted", reasons: reasonsFor(own),
    };
  });
  const layouts: LayoutPlan[] = scan.files.filter((f) => f.dir === "layout" && f.path.endsWith(".liquid")).map((file) => {
    const own = manualIn(file.path);
    return {
      name: file.path.slice("layout/".length, -".liquid".length), source: { path: file.path, line: 1 }, renders: renders(analyses.get(file.path)),
      readiness: own.length ? "manual_review" : "ai_assisted", reasons: reasonsFor(own),
    };
  });

  // Every referenced snippet must exist.
  for (const analysis of analyses.values()) {
    for (const ref of analysis.references) {
      if ((ref.kind === "render" || ref.kind === "include") && !files.has(`snippets/${ref.target}.liquid`)) {
        diagnostics.push({ path: analysis.path, message: `Line ${ref.line}: snippet ${JSON.stringify(ref.target)} is not in the theme` });
      }
    }
  }

  const tokens = designTokens(files, diagnostics);
  const usedQueries = [...new Set(routes.flatMap((r) => (r.query ? [r.query] : [])))].sort(cmp);
  const usedCustomerAccountQueries = [...new Set(routes.flatMap((r) => (r.customerAccountQuery ? [r.customerAccountQuery] : [])))].sort(cmp);
  const sections = [...sectionByType.values()].sort((a, b) => cmp(a.type, b.type));
  routes.sort((a, b) => cmp(a.template, b.template));
  const counted = [...routes, ...sections];
  const sortedManual = manual.sort((a, b) => cmp(a.path, b.path) || a.line - b.line || cmp(a.code, b.code) || cmp(a.detail, b.detail))
    .filter((m, i, all) => i === 0 || JSON.stringify(m) !== JSON.stringify(all[i - 1]));
  diagnostics.sort((a, b) => cmp(a.path, b.path) || cmp(a.message, b.message));
  return {
    format: PLAN_FORMAT,
    target: options.target,
    storefront: {
      apiVersion: API_VERSION, graphqlPath: `/api/${API_VERSION}/graphql.json`, apiBaseUrl: options.apiBaseUrl ?? null, orgId: options.orgId ?? null,
      env: STOREFRONT_ENV,
    },
    summary: {
      layouts: layouts.length, templates: routes.length, sections: sections.length, snippets: snippets.length,
      designTokens: Object.values(tokens).reduce((n, list) => n + list.length, 0), manualReview: sortedManual.length,
      auto_mapped: counted.filter((x) => x.readiness === "auto_mapped").length,
      ai_assisted: counted.filter((x) => x.readiness === "ai_assisted").length,
      manual_review: counted.filter((x) => x.readiness === "manual_review").length,
    },
    designTokens: tokens,
    checkoutThemeHints: checkoutHints(tokens),
    routes, sections, snippets, layouts,
    queries: Object.fromEntries(usedQueries.map((q) => [q, STOREFRONT_QUERIES[q]!])),
    customerAccountQueries: Object.fromEntries(usedCustomerAccountQueries.map((q) => [q, CUSTOMER_ACCOUNT_QUERIES[q]!])),
    manualReview: sortedManual,
    diagnostics,
  };
}
