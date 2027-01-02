// Strict release smoke for the README quickstart flow. Every check must pass; nothing falls back or defaults to success.
// Run: node scripts/release-smoke.ts --admin-token <cmk_...> [--api-url ...] [--admin-url ...] [--org-id ...] [--with-refund] [--json]
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export type ReleaseSmokeOptions = {
  apiUrl: string;
  adminUrl: string;
  adminToken: string;
  orgId?: string;
  storefrontToken: string;
  giftCardCode: string;
  discountCode: string;
  withRefund: boolean;
  timeoutMs?: number;
  onCheck?: (check: SmokeCheck) => void;
};

export type SmokeCheck = { name: string; ok: boolean; detail: string };

export type ReleaseSmokeResult = {
  ok: boolean;
  apiUrl: string;
  adminUrl: string;
  orderName: string | null;
  financialStatus: string | null;
  checks: SmokeCheck[];
};

export type ConfirmationForm = { action: string; fields: [string, string][] };

type Money = { amount: string; currencyCode: string };
type UserError = { field?: string[] | null; message: string };
type Cart = {
  id: string;
  checkoutUrl: string;
  totalQuantity: number;
  cost?: { totalAmount: Money } | null;
  discountCodes?: { code: string; applicable: boolean }[] | null;
  appliedGiftCards?: { lastCharacters: string; amountUsed: Money; balance?: Money | null }[] | null;
};
type Jar = Map<string, string>;

const DEFAULT_API_URL = "http://127.0.0.1:4318";
const DEFAULT_ADMIN_URL = "http://127.0.0.1:3713";
const DEFAULT_GIFT_CARD_CODE = "DEMO-GIFT-CARD-2026";
const DEFAULT_DISCOUNT_CODE = "WELCOME10";
const DEMO_STOREFRONT_TOKEN = "prototype-not-a-secret";
const BUYER_EMAIL = "release-smoke@example.com";
const MAX_VARIANT_PRICE = 85;
export const EXPECTED_API_VERSION = "2026-10";

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body.toLowerCase()] ?? whole;
  });
}

function attributes(tag: string): Map<string, string> {
  const out = new Map<string, string>();
  const body = tag.replace(/^<\s*[a-z0-9]+/i, "").replace(/\/?>$/, "");
  for (const m of body.matchAll(/([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    out.set(m[1]!.toLowerCase(), decodeEntities(m[2] ?? m[3] ?? m[4] ?? ""));
  }
  return out;
}

/** The first `<form method="post">` and its hidden inputs. The action is resolved against `baseUrl`. Throws when there is none. */
export function parseConfirmationForm(html: string, baseUrl: string): ConfirmationForm {
  for (const open of html.matchAll(/<form\b[^>]*>/gi)) {
    const attrs = attributes(open[0]);
    if ((attrs.get("method") ?? "").toLowerCase() !== "post") continue;
    const action = attrs.get("action");
    if (!action) throw new Error("confirmation form has no action attribute");
    const start = open.index + open[0].length;
    const end = html.toLowerCase().indexOf("</form", start);
    const inner = html.slice(start, end === -1 ? html.length : end);
    const fields: [string, string][] = [];
    for (const input of inner.matchAll(/<input\b[^>]*>/gi)) {
      const a = attributes(input[0]);
      if ((a.get("type") ?? "").toLowerCase() !== "hidden") continue;
      const name = a.get("name");
      if (!name) continue;
      fields.push([name, a.get("value") ?? ""]);
    }
    return { action: new URL(action, baseUrl).toString(), fields };
  }
  throw new Error("no <form method=\"post\"> found in the checkout page");
}

function textOf(html: string): string {
  return decodeEntities(html.replace(/<script\b[\s\S]*?<\/script>/gi, " ").replace(/<style\b[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ");
}

export function extractOrderName(html: string): string | null {
  const byId = /id\s*=\s*["']order-number["'][^>]*>([^<]*)</i.exec(html);
  const fromId = decodeEntities(byId?.[1] ?? "").trim();
  if (/^#\d+$/.test(fromId)) return fromId;
  return /\bOrder\s+(#\d+)\b/i.exec(textOf(html))?.[1] ?? null;
}

const SCALE = 1_000_000n;
const ZERO_DECIMAL = new Set(["BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF"]);
const THREE_DECIMAL = new Set(["BHD", "JOD", "KWD", "OMR", "TND"]);

function currencyDecimals(currencyCode: string): number {
  const code = currencyCode.trim().toUpperCase();
  if (ZERO_DECIMAL.has(code)) return 0;
  if (THREE_DECIMAL.has(code)) return 3;
  return 2;
}

function toMicros(amount: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(amount.trim());
  if (!m) throw new Error(`not a money amount: ${JSON.stringify(amount)}`);
  return BigInt(m[1]!) * SCALE + BigInt((m[2] ?? "").padEnd(6, "0"));
}

function minorToMicros(minor: string, currencyCode: string): bigint {
  const trimmed = minor.trim();
  if (!/^\d+$/.test(trimmed)) throw new Error(`not a minor-unit amount: ${JSON.stringify(minor)}`);
  const decimals = currencyDecimals(currencyCode);
  return BigInt(trimmed) * (10n ** BigInt(6 - decimals));
}

function fail(message: string): never {
  throw new Error(message);
}

function describe(value: unknown): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

const CART_FIELDS = `id checkoutUrl totalQuantity
  cost { totalAmount { amount currencyCode } }
  discountCodes { code applicable }
  appliedGiftCards { lastCharacters amountUsed { amount currencyCode } balance { amount currencyCode } }`;

const CATALOG_QUERY = `query SmokeCatalog { shop { paymentSettings { countryCode } }
  products(first: 20) { nodes { id title variants(first: 5) { nodes { id availableForSale price { amount currencyCode } } } } } }`;

const ORDER_QUERY = `query SmokeOrder($id: ID!) { order(id: $id) {
  id
  name
  displayFinancialStatus
  totalPriceSet { shopMoney { amount currencyCode } }
  totalShippingPriceSet { shopMoney { amount currencyCode } }
  totalTaxSet { shopMoney { amount currencyCode } }
  totalRefundedSet { shopMoney { amount currencyCode } }
  lineItems(first: 20) { nodes { id quantity } } } }`;

const GIFT_CARDS_QUERY = `query SmokeGiftCards($query: String!) { giftCards(first: 20, query: $query) {
  nodes { id lastCharacters balance { amount currencyCode } } } }`;

const GIFT_CARD_BY_ID_QUERY = `query SmokeGiftCardById($id: ID!) { giftCard(id: $id) {
  id lastCharacters balance { amount currencyCode } } }`;

const REFUND_MUTATION = `mutation SmokeRefund($input: RefundInput!, $key: String!) { refundCreate(input: $input) @idempotent(key: $key) {
  refund { totalRefundedSet { shopMoney { amount currencyCode } } }
  userErrors { field message } } }`;

function addressFor(country: string) {
  const base = { firstName: "Release", lastName: "Smoke" };
  if (country === "CA") return { ...base, address1: "150 Elgin St", city: "Ottawa", province: "ON", country, zip: "K2P 1L4" };
  if (country === "US") return { ...base, address1: "123 Main St", city: "San Francisco", province: "CA", country, zip: "94105" };
  if (country === "GB") return { ...base, address1: "10 Downing St", city: "London", country, zip: "SW1A 2AA" };
  return { ...base, address1: "123 Demo St", city: "Demo City", country, zip: "10001" };
}

type Flow = {
  apiVersion?: string;
  orgId?: string;
  cartId?: string;
  country?: string;
  catalogCurrency?: string;
  variantId?: string;
  giftCardLastChars?: string;
  giftCardApplied?: Money;
  cartPrePurchaseBalanceMicros?: bigint;
  prePurchaseCards?: Map<string, { id: string; balanceMicros: bigint; currency: string }>;
  prePurchaseBalanceMicros?: bigint;
  prePurchaseGiftCardId?: string;
  giftCardId?: string;
  checkoutUrl?: string;
  form?: ConfirmationForm;
  jar: Jar;
  thanksUrl?: string;
  orderName?: string;
  orderGid?: string;
  orderTotal?: Money;
  financialStatus?: string;
};

function normalizeGiftCardKey(id: string): string {
  const trimmed = id.trim();
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

export async function runReleaseSmoke(options: ReleaseSmokeOptions): Promise<ReleaseSmokeResult> {
  const apiUrl = options.apiUrl.replace(/\/+$/, "");
  const adminUrl = options.adminUrl.replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? 15_000;
  const checks: SmokeCheck[] = [];
  const flow: Flow = { jar: new Map() };

  const http = (url: string, init: RequestInit = {}) => fetch(url, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs), ...init });

  const storeCookies = (res: Response) => {
    for (const line of res.headers.getSetCookie()) {
      const pair = line.split(";")[0]!;
      const eq = pair.indexOf("=");
      if (eq > 0) flow.jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  };
  const cookieHeader = () => [...flow.jar].map(([k, v]) => `${k}=${v}`).join("; ");

  const getJson = async (res: Response, what: string): Promise<Record<string, unknown>> => {
    const body = await res.json().catch(() => fail(`${what} did not return JSON`));
    if (body === null || typeof body !== "object" || Array.isArray(body)) fail(`${what} did not return a JSON object`);
    return body as Record<string, unknown>;
  };

  const version = () => flow.apiVersion ?? fail("no api version from discovery");

  const graphql = async <T>(url: string, headers: Record<string, string>, query: string, variables: Record<string, unknown> = {}): Promise<T> => {
    const res = await http(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ query, variables }) });
    const body = await res.json().catch(() => null) as { data?: T; errors?: unknown } | null;
    if (res.status !== 200) fail(`GraphQL answered HTTP ${res.status}`);
    if (!body || body.errors) fail(`GraphQL errors: ${JSON.stringify(body?.errors ?? "no body").slice(0, 300)}`);
    if (!body.data) fail("GraphQL returned no data");
    return body.data;
  };
  const storefront = <T>(query: string, variables?: Record<string, unknown>) =>
    graphql<T>(`${apiUrl}/api/${version()}/graphql.json`, { "x-shopify-storefront-access-token": options.storefrontToken }, query, variables);
  const admin = <T>(query: string, variables?: Record<string, unknown>, extra: Record<string, string> = {}) =>
    graphql<T>(`${apiUrl}/admin/api/${version()}/graphql.json`, { "x-shopify-access-token": options.adminToken, ...extra }, query, variables);

  const mutate = async (field: string, query: string, variables: Record<string, unknown>): Promise<Cart> => {
    const data = await storefront<Record<string, { cart: Cart | null; userErrors: UserError[] }>>(query, variables);
    const payload = data[field] ?? fail(`${field} missing from response`);
    if (payload.userErrors.length > 0) fail(`${field}: ${payload.userErrors.map((e) => e.message).join("; ")}`);
    return payload.cart ?? fail(`${field} returned no cart`);
  };

  type Step = { name: string; probe: boolean; run: () => Promise<string> };
  const steps: Step[] = [];
  const step = (name: string, probe: boolean, run: () => Promise<string>) => steps.push({ name, probe, run });

  step("health", true, async () => {
    const res = await http(`${apiUrl}/health`, { headers: { accept: "application/json" } });
    if (res.status !== 200) fail(`GET /health answered HTTP ${res.status}`);
    const body = await getJson(res, "/health");
    if (body.ok !== true) fail(`/health ok=${describe(body.ok)}`);
    return "GET /health 200 ok=true";
  });

  step("ready", true, async () => {
    const res = await http(`${apiUrl}/ready`, { headers: { accept: "application/json" } });
    if (res.status !== 200) fail(`GET /ready answered HTTP ${res.status}`);
    const body = await getJson(res, "/ready");
    if (body.ok !== true) fail(`/ready ok=${describe(body.ok)}`);
    return "GET /ready 200 ok=true";
  });

  step("discovery", true, async () => {
    const res = await http(`${apiUrl}/`, { headers: { accept: "application/json" } });
    if (res.status !== 200) fail(`GET / answered HTTP ${res.status}`);
    const body = await getJson(res, "discovery");
    if (body.service !== "archway-commerce") fail(`discovery service=${describe(body.service)}`);
    if (body.apiVersion !== EXPECTED_API_VERSION) fail(`discovery apiVersion=${describe(body.apiVersion)}, expected ${EXPECTED_API_VERSION}`);
    const endpoints = body.endpoints as Record<string, unknown> | null;
    if (!endpoints || typeof endpoints.storefrontGraphql !== "string" || typeof endpoints.adminGraphql !== "string") fail("discovery lacks storefrontGraphql/adminGraphql endpoints");
    flow.apiVersion = body.apiVersion;
    return `GET / 200 service=archway-commerce apiVersion=${body.apiVersion}`;
  });

  step("playground", true, async () => {
    const res = await http(`${apiUrl}/playground`, { headers: { accept: "text/html" } });
    if (res.status !== 200) fail(`GET /playground answered HTTP ${res.status}`);
    const html = await res.text();
    if (!/<title>[^<]*GraphQL Playground[^<]*<\/title>/i.test(html)) fail("/playground HTML is not the GraphQL Playground");
    return "GET /playground 200 GraphQL Playground";
  });

  step("admin-ui", true, async () => {
    const res = await http(adminUrl, { headers: { accept: "text/html" } });
    if (res.status === 200) {
      if (!(res.headers.get("content-type") ?? "").includes("text/html")) fail(`admin UI 200 is not HTML (${res.headers.get("content-type")})`);
      return `GET ${adminUrl} 200 html`;
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location") ?? fail(`admin UI HTTP ${res.status} has no Location`);
      const target = new URL(location, adminUrl);
      if (target.origin !== new URL(adminUrl).origin) fail(`admin UI redirects off-origin to ${target.origin}`);
      if (!/^\/(sign-in|login|signin)(\/|$)/.test(target.pathname)) fail(`admin UI redirects to ${target.pathname}, not a sign-in page`);
      return `GET ${adminUrl} ${res.status} -> ${target.pathname}`;
    }
    fail(`GET ${adminUrl} answered HTTP ${res.status}`);
  });

  if (options.orgId !== undefined) {
    const wanted = options.orgId;
    step("admin-org", true, async () => {
      const res = await http(`${apiUrl}/admin/v1/me`, { headers: { authorization: `Bearer ${options.adminToken}`, accept: "application/json" } });
      if (res.status !== 200) fail(`GET /admin/v1/me answered HTTP ${res.status}`);
      const body = await getJson(res, "/admin/v1/me");
      if (typeof body.orgId !== "string" || body.orgId.toLowerCase() !== wanted.toLowerCase()) fail(`admin token is for org ${describe(body.orgId)}, expected ${wanted}`);
      flow.orgId = body.orgId;
      return `admin token resolves to org ${wanted}`;
    });
  }

  step("catalog", false, async () => {
    const data = await storefront<{
      shop: { paymentSettings: { countryCode: string | null } | null };
      products: { nodes: { title: string; variants: { nodes: { id: string; availableForSale: boolean; price: Money }[] } }[] };
    }>(CATALOG_QUERY);
    const country = data.shop.paymentSettings?.countryCode?.trim().toUpperCase();
    if (!country) fail("shop has no paymentSettings.countryCode");
    const candidates = data.products.nodes.flatMap((p) => p.variants.nodes.map((v) => ({
      ...v,
      product: p.title,
      price: Number(v.price.amount),
      currencyCode: v.price.currencyCode,
    })))
      .filter((v) => v.availableForSale && Number.isFinite(v.price) && v.price > 0 && v.price <= MAX_VARIANT_PRICE)
      .sort((a, b) => a.price - b.price);
    const pick = candidates[0] ?? fail(`no available variant priced between 0 and ${MAX_VARIANT_PRICE}; seed the demo shop`);
    const catalogCurrency = pick.currencyCode.trim().toUpperCase();
    if (!catalogCurrency) fail("picked variant has no price currencyCode");
    flow.country = country;
    flow.catalogCurrency = catalogCurrency;
    flow.variantId = pick.id;
    return `${data.products.nodes.length} products, picked "${pick.product}" at ${pick.price} ${catalogCurrency} (${country})`;
  });

  step("cart-create", false, async () => {
    const cart = await mutate("cartCreate", `mutation SmokeCartCreate { cartCreate(input: {}) { cart { ${CART_FIELDS} } userErrors { field message } } }`, {});
    flow.cartId = cart.id;
    return `cart ${cart.id}`;
  });

  step("cart-line", false, async () => {
    const cart = await mutate("cartLinesAdd", `mutation SmokeAdd($cartId: ID!, $lines: [CartLineInput!]!) { cartLinesAdd(cartId: $cartId, lines: $lines) { cart { ${CART_FIELDS} } userErrors { field message } } }`,
      { cartId: flow.cartId, lines: [{ merchandiseId: flow.variantId, quantity: 1 }] });
    if (cart.totalQuantity !== 1) fail(`cart totalQuantity=${cart.totalQuantity}, expected 1`);
    return "1 line added";
  });

  step("cart-discount", false, async () => {
    const cart = await mutate("cartDiscountCodesUpdate", `mutation SmokeDiscount($cartId: ID!, $codes: [String!]!) { cartDiscountCodesUpdate(cartId: $cartId, discountCodes: $codes) { cart { ${CART_FIELDS} } userErrors { field message } } }`,
      { cartId: flow.cartId, codes: [options.discountCode] });
    const entry = cart.discountCodes?.find((d) => d.code.toUpperCase() === options.discountCode.toUpperCase());
    if (!entry) fail(`discount ${options.discountCode} not on the cart`);
    if (entry.applicable !== true) fail(`discount ${options.discountCode} is not applicable`);
    return `${options.discountCode} applied`;
  });

  const validateAppliedGiftCard = (cart: Cart, expectedCurrency: string): { lastCharacters: string; amountUsed: Money; prePurchaseBalanceMicros?: bigint } => {
    const tail = options.giftCardCode.toUpperCase();
    const card = cart.appliedGiftCards?.find((g) => g.lastCharacters.length > 0 && tail.endsWith(g.lastCharacters.toUpperCase()));
    if (!card) fail(`gift card ${options.giftCardCode} not applied`);
    const usedCurrency = card.amountUsed.currencyCode.trim().toUpperCase();
    if (usedCurrency !== expectedCurrency) {
      fail(`gift card ${options.giftCardCode} applied currency ${usedCurrency} does not match cart currency ${expectedCurrency}`);
    }
    const usedMicros = toMicros(card.amountUsed.amount);
    if (usedMicros <= 0n) {
      fail(`gift card ${options.giftCardCode} applied ${card.amountUsed.amount} ${usedCurrency}, expected more than 0`);
    }
    let prePurchaseBalanceMicros: bigint | undefined;
    if (card.balance) {
      const balanceCurrency = card.balance.currencyCode.trim().toUpperCase();
      if (balanceCurrency !== expectedCurrency) {
        fail(`gift card ${options.giftCardCode} balance currency ${balanceCurrency} does not match cart currency ${expectedCurrency}`);
      }
      prePurchaseBalanceMicros = toMicros(card.balance.amount) + usedMicros;
    }
    const totalAmount = cart.cost?.totalAmount;
    if (!totalAmount || typeof totalAmount.amount !== "string" || typeof totalAmount.currencyCode !== "string") {
      fail(`cart lacks cost.totalAmount after applying gift card ${options.giftCardCode}`);
    }
    const dueCurrency = totalAmount.currencyCode.trim().toUpperCase();
    if (dueCurrency !== expectedCurrency) {
      fail(`cart totalAmount currency ${dueCurrency} does not match cart currency ${expectedCurrency}`);
    }
    if (toMicros(totalAmount.amount) !== 0n) {
      fail(`cart still has ${totalAmount.amount} ${dueCurrency} due after applying gift card ${options.giftCardCode}`);
    }
    return { lastCharacters: card.lastCharacters, amountUsed: card.amountUsed, prePurchaseBalanceMicros };
  };

  step("cart-gift-card", false, async () => {
    const expectedCurrency = flow.catalogCurrency ?? fail("no catalog currency");
    const cart = await mutate("cartGiftCardCodesUpdate", `mutation SmokeGift($cartId: ID!, $codes: [String!]!) { cartGiftCardCodesUpdate(cartId: $cartId, giftCardCodes: $codes) { cart { ${CART_FIELDS} } userErrors { field message } } }`,
      { cartId: flow.cartId, codes: [options.giftCardCode] });
    const card = validateAppliedGiftCard(cart, expectedCurrency);
    flow.giftCardLastChars = card.lastCharacters;
    flow.giftCardApplied = card.amountUsed;
    flow.cartPrePurchaseBalanceMicros = card.prePurchaseBalanceMicros;
    return `gift card ...${card.lastCharacters} applied ${card.amountUsed.amount} ${card.amountUsed.currencyCode}`;
  });

  step("cart-buyer", false, async () => {
    const country = flow.country ?? fail("no country");
    const expectedCurrency = flow.catalogCurrency ?? fail("no catalog currency");
    const cart = await mutate("cartBuyerIdentityUpdate", `mutation SmokeBuyer($cartId: ID!, $buyerIdentity: CartBuyerIdentityInput!) { cartBuyerIdentityUpdate(cartId: $cartId, buyerIdentity: $buyerIdentity) { cart { ${CART_FIELDS} } userErrors { field message } } }`,
      { cartId: flow.cartId, buyerIdentity: { email: BUYER_EMAIL, countryCode: country, deliveryAddressPreferences: [{ deliveryAddress: addressFor(country) }] } });
    const card = validateAppliedGiftCard(cart, expectedCurrency);
    flow.giftCardLastChars = card.lastCharacters;
    flow.giftCardApplied = card.amountUsed;
    flow.cartPrePurchaseBalanceMicros = card.prePurchaseBalanceMicros;
    let url: URL;
    try { url = new URL(cart.checkoutUrl); } catch { fail(`checkoutUrl is not a URL: ${describe(cart.checkoutUrl)}`); }
    if (url.protocol !== "http:" && url.protocol !== "https:") fail(`checkoutUrl protocol ${url.protocol}`);
    flow.checkoutUrl = url.toString();
    return `buyer ${BUYER_EMAIL} (${country}), checkoutUrl ${url.origin}${url.pathname}`;
  });

  step("checkout-review", false, async () => {
    const checkoutUrl = flow.checkoutUrl ?? fail("no checkoutUrl");
    const res = await http(checkoutUrl, { method: "GET", headers: { accept: "text/html" } });
    storeCookies(res);
    if (res.status === 303 || res.status === 302 || res.status === 307) fail(`GET checkoutUrl auto-redirected (HTTP ${res.status}) instead of showing a review page`);
    if (res.status === 503) fail("GET checkoutUrl answered HTTP 503");
    if (res.status !== 200) fail(`GET checkoutUrl answered HTTP ${res.status}`);
    if (!(res.headers.get("content-type") ?? "").includes("text/html")) fail(`checkout review is not HTML (${res.headers.get("content-type")})`);
    const form = parseConfirmationForm(await res.text(), checkoutUrl);
    const confirmToken = form.fields.find(([name]) => name === "confirm_token")?.[1]?.trim() ?? "";
    if (!confirmToken) fail("checkout review confirmation form is missing a non-empty confirm_token hidden input");
    flow.form = form;
    return `200 html, form -> ${new URL(flow.form.action).pathname}, ${flow.form.fields.length} hidden fields (confirm_token present)`;
  });

  step("checkout-confirm", false, async () => {
    const form = flow.form ?? fail("no form");
    const checkoutUrl = flow.checkoutUrl ?? fail("no checkoutUrl");
    const lastChars = flow.giftCardLastChars ?? fail("no gift card lastCharacters recorded");
    const expectedCurrency = flow.catalogCurrency ?? fail("no catalog currency");

    const preListed = await admin<{ giftCards: { nodes: GiftCardNode[] } }>(GIFT_CARDS_QUERY, { query: lastChars });
    const preMatches = preListed.giftCards.nodes.filter((c) =>
      c.lastCharacters.toUpperCase() === lastChars.toUpperCase()
      && c.balance.currencyCode.trim().toUpperCase() === expectedCurrency,
    );
    if (preMatches.length === 0) {
      fail(`gift card ending in ${lastChars} (${expectedCurrency}) not readable in Admin before checkout confirmation`);
    }
    const preCards = new Map<string, { id: string; balanceMicros: bigint; currency: string }>();
    for (const c of preMatches) {
      const entry = { id: c.id, balanceMicros: toMicros(c.balance.amount), currency: c.balance.currencyCode.trim().toUpperCase() };
      preCards.set(c.id, entry);
      preCards.set(normalizeGiftCardKey(c.id), entry);
    }
    flow.prePurchaseCards = preCards;
    if (preMatches.length === 1) {
      const sole = preCards.get(preMatches[0]!.id)!;
      flow.prePurchaseGiftCardId = sole.id;
      flow.prePurchaseBalanceMicros = sole.balanceMicros;
      if (flow.cartPrePurchaseBalanceMicros !== undefined && sole.balanceMicros !== flow.cartPrePurchaseBalanceMicros) {
        fail(`pre-purchase gift card balance ${Number(sole.balanceMicros) / 1e6} ${expectedCurrency} does not match storefront cart balance + applied (${Number(flow.cartPrePurchaseBalanceMicros) / 1e6} ${expectedCurrency})`);
      }
    } else if (flow.cartPrePurchaseBalanceMicros !== undefined && !preMatches.some((c) => toMicros(c.balance.amount) === flow.cartPrePurchaseBalanceMicros)) {
      fail(`no Admin gift card ending in ${lastChars} matches storefront pre-purchase balance ${Number(flow.cartPrePurchaseBalanceMicros) / 1e6} ${expectedCurrency}`);
    }

    const origin = new URL(checkoutUrl).origin;
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", origin, accept: "text/html" };
    const cookie = cookieHeader();
    if (cookie) headers.cookie = cookie;
    const res = await http(form.action, { method: "POST", headers, body: new URLSearchParams(form.fields).toString() });
    storeCookies(res);
    if (res.status !== 303) fail(`confirmation POST answered HTTP ${res.status}, expected 303`);
    const location = res.headers.get("location") ?? fail("confirmation 303 has no Location");
    const target = new URL(location, form.action);
    if (target.pathname !== "/orders/thanks") fail(`confirmation redirects to ${target.pathname}, expected /orders/thanks`);
    if (target.search.length < 2) fail("thanks redirect carries no query string");
    flow.thanksUrl = target.toString();
    return `303 -> ${target.pathname}${target.search}`;
  });

  step("thanks", false, async () => {
    const thanksUrl = flow.thanksUrl ?? fail("no thanksUrl");
    const headers: Record<string, string> = { accept: "text/html" };
    const cookie = cookieHeader();
    if (cookie) headers.cookie = cookie;
    const res = await http(thanksUrl, { headers });
    if (res.status !== 200) fail(`GET thanks answered HTTP ${res.status}`);
    const name = extractOrderName(await res.text()) ?? fail("thanks page shows no order name like #1001");
    flow.orderName = name;
    return `200, order ${name}`;
  });

  const resolveOrgId = async (): Promise<string> => {
    if (flow.orgId) return flow.orgId;
    if (options.orgId) {
      flow.orgId = options.orgId;
      return options.orgId;
    }
    const res = await http(`${apiUrl}/admin/v1/me`, { headers: { authorization: `Bearer ${options.adminToken}`, accept: "application/json" } });
    if (res.status !== 200) fail(`GET /admin/v1/me answered HTTP ${res.status}`);
    const body = await getJson(res, "/admin/v1/me");
    if (typeof body.orgId !== "string" || !body.orgId) fail(`/admin/v1/me returned no orgId`);
    flow.orgId = body.orgId;
    return body.orgId;
  };

  type OrderNode = {
    id: string;
    name: string;
    displayFinancialStatus: string | null;
    totalPriceSet: { shopMoney: Money };
    totalShippingPriceSet?: { shopMoney: Money } | null;
    totalTaxSet?: { shopMoney: Money } | null;
    totalRefundedSet: { shopMoney: Money };
    lineItems: { nodes: { id: string; quantity: number }[] };
  };
  type GiftCardNode = { id: string; lastCharacters: string; balance: Money };

  step("admin-order", false, async () => {
    const wanted = flow.orderName ?? fail("no order name");
    const orderNumber = wanted.replace(/^#/, "");
    const orgId = await resolveOrgId();
    const restRes = await http(`${apiUrl}/admin/v1/orgs/${encodeURIComponent(orgId)}/orders/${encodeURIComponent(orderNumber)}`, {
      headers: { authorization: `Bearer ${options.adminToken}`, accept: "application/json" },
    });
    if (restRes.status !== 200) fail(`GET /admin/v1/orgs/${orgId}/orders/${orderNumber} answered HTTP ${restRes.status}`);
    const restBody = await getJson(restRes, `GET order ${orderNumber}`) as {
      order?: { id?: string; legacyId?: string; name?: string };
      paymentTransactions?: {
        provider?: string;
        giftCardId?: string | null;
        kind?: string;
        status?: string;
        amountMinor?: string | number;
        currency?: string;
      }[];
    };
    const restOrder = restBody.order ?? fail(`REST order lookup for ${wanted} returned no order`);
    if (restOrder.name !== wanted) fail(`REST order lookup returned ${describe(restOrder.name)}, expected ${wanted}`);
    const refId = restOrder.legacyId ?? restOrder.id ?? fail(`REST order ${wanted} has neither legacyId nor id`);
    const orderGid = refId.startsWith("gid://") ? refId : `gid://shopify/Order/${refId}`;
    if (!Array.isArray(restBody.paymentTransactions)) {
      fail(`REST order lookup for ${wanted} omitted paymentTransactions`);
    }
    const gcSales = restBody.paymentTransactions.filter((tx) => tx.provider === "gift_card" && tx.kind === "sale");
    if (gcSales.length === 0) fail(`order ${wanted} has no gift_card sale transaction`);
    if (gcSales.length !== 1) fail(`order ${wanted} has ${gcSales.length} gift_card sale transactions, expected exactly 1`);
    const gcTx = gcSales[0]!;

    const data = await admin<{ order: OrderNode | null }>(ORDER_QUERY, { id: orderGid });
    const found = data.order ?? fail(`Admin GraphQL order(id: ${orderGid}) returned null for ${wanted}`);
    if (found.name !== wanted) fail(`Admin GraphQL order(id: ${orderGid}) returned ${describe(found.name)}, expected ${wanted}`);
    flow.orderGid = found.id;
    const status = found.displayFinancialStatus;
    if (typeof status !== "string") fail(`order ${wanted} displayFinancialStatus is ${describe(status)}`);
    flow.financialStatus = status;
    if (status !== "PAID") fail(`order ${wanted} displayFinancialStatus=${status}, expected PAID`);
    const total = found.totalPriceSet?.shopMoney ?? fail(`order ${wanted} lacks totalPriceSet.shopMoney`);
    const orderCurrency = total.currencyCode.trim().toUpperCase();
    const orderTotalMicros = toMicros(total.amount);
    if (orderTotalMicros <= 0n) fail(`order ${wanted} totalPriceSet is ${total.amount}`);
    const shippingMoney = found.totalShippingPriceSet?.shopMoney ?? null;
    let shippingMicros = 0n;
    if (shippingMoney) {
      const shippingCurrency = shippingMoney.currencyCode.trim().toUpperCase();
      if (shippingCurrency !== orderCurrency) {
        fail(`order ${wanted} shipping currency ${shippingCurrency} does not match order currency ${orderCurrency}`);
      }
      shippingMicros = toMicros(shippingMoney.amount);
    }
    const taxMoney = found.totalTaxSet?.shopMoney ?? null;
    let taxMicros = 0n;
    if (taxMoney) {
      const taxCurrency = taxMoney.currencyCode.trim().toUpperCase();
      if (taxCurrency !== orderCurrency) {
        fail(`order ${wanted} tax currency ${taxCurrency} does not match order currency ${orderCurrency}`);
      }
      taxMicros = toMicros(taxMoney.amount);
    }
    const expectedCartAppliedMicros = orderTotalMicros - shippingMicros - taxMicros;
    if (expectedCartAppliedMicros <= 0n) {
      fail(`order ${wanted} pre-shipping/tax subtotal is not positive (total ${total.amount}, shipping ${shippingMoney?.amount ?? "0"}, tax ${taxMoney?.amount ?? "0"})`);
    }
    const applied = flow.giftCardApplied ?? fail("no storefront gift card application recorded");
    const appliedCurrency = applied.currencyCode.trim().toUpperCase();
    if (appliedCurrency !== orderCurrency) {
      fail(`gift card applied currency ${appliedCurrency} does not match order currency ${orderCurrency}`);
    }
    if (toMicros(applied.amount) !== expectedCartAppliedMicros) {
      const expectedLabel = shippingMicros === 0n && taxMicros === 0n
        ? `order total ${total.amount} ${orderCurrency}`
        : `order pre-shipping/tax total ${Number(expectedCartAppliedMicros) / 1e6} ${orderCurrency} (order total ${total.amount} ${orderCurrency})`;
      fail(`gift card applied amount ${applied.amount} ${appliedCurrency} does not equal ${expectedLabel}`);
    }
    if (gcTx.status !== "succeeded") {
      fail(`order ${wanted} gift_card transaction status=${describe(gcTx.status)}, expected succeeded`);
    }
    if (typeof gcTx.currency !== "string" || !gcTx.currency.trim()) {
      fail(`order ${wanted} gift_card transaction lacks currency`);
    }
    if (gcTx.currency.trim().toUpperCase() !== orderCurrency) {
      fail(`order ${wanted} gift_card transaction currency ${gcTx.currency} does not match order currency ${orderCurrency}`);
    }
    if (gcTx.amountMinor === undefined || gcTx.amountMinor === null || String(gcTx.amountMinor).trim() === "") {
      fail(`order ${wanted} gift_card transaction lacks amountMinor`);
    }
    const txMicros = minorToMicros(String(gcTx.amountMinor), orderCurrency);
    if (txMicros !== orderTotalMicros) {
      fail(`order ${wanted} gift_card debit ${gcTx.amountMinor} minor does not equal order total ${total.amount} ${orderCurrency}`);
    }
    const preCards = flow.prePurchaseCards;
    const restGiftCardId = typeof gcTx.giftCardId === "string" && gcTx.giftCardId.trim() ? gcTx.giftCardId.trim() : null;
    let giftCardAfterPurchase: GiftCardNode | null = null;
    if (restGiftCardId) {
      const lookupId = restGiftCardId.startsWith("gid://") ? restGiftCardId : `gid://shopify/GiftCard/${restGiftCardId}`;
      giftCardAfterPurchase = (await admin<{ giftCard: GiftCardNode | null }>(GIFT_CARD_BY_ID_QUERY, { id: lookupId })).giftCard;
      if (!giftCardAfterPurchase) fail(`gift card ${restGiftCardId} debited by order ${wanted} is not readable after purchase`);
      flow.giftCardId = giftCardAfterPurchase.id;
      if (preCards) {
        const matched = preCards.get(giftCardAfterPurchase.id) ?? preCards.get(normalizeGiftCardKey(giftCardAfterPurchase.id));
        if (!matched) fail(`order ${wanted} debited gift card ${restGiftCardId} (${giftCardAfterPurchase.id}), which was not present in pre-purchase Admin lookup`);
        if (flow.cartPrePurchaseBalanceMicros !== undefined && matched.balanceMicros !== flow.cartPrePurchaseBalanceMicros) {
          fail(`pre-purchase gift card balance ${Number(matched.balanceMicros) / 1e6} ${matched.currency} does not match storefront cart balance + applied (${Number(flow.cartPrePurchaseBalanceMicros) / 1e6} ${orderCurrency})`);
        }
        flow.prePurchaseGiftCardId = matched.id;
        flow.prePurchaseBalanceMicros = matched.balanceMicros;
      }
    } else {
      if (flow.prePurchaseGiftCardId) {
        giftCardAfterPurchase = (await admin<{ giftCard: GiftCardNode | null }>(GIFT_CARD_BY_ID_QUERY, { id: flow.prePurchaseGiftCardId })).giftCard;
      } else if (flow.giftCardLastChars) {
        const listed = await admin<{ giftCards: { nodes: GiftCardNode[] } }>(GIFT_CARDS_QUERY, { query: flow.giftCardLastChars });
        giftCardAfterPurchase = listed.giftCards.nodes.find((c) => c.lastCharacters.toUpperCase() === flow.giftCardLastChars!.toUpperCase()
          && c.balance.currencyCode.trim().toUpperCase() === orderCurrency) ?? null;
      }
      if (!giftCardAfterPurchase) fail(`gift card ending in ${flow.giftCardLastChars ?? "unknown"} not readable after purchase`);
      flow.giftCardId = giftCardAfterPurchase.id;
      if (preCards && flow.prePurchaseBalanceMicros === undefined) {
        const matched = preCards.get(giftCardAfterPurchase.id) ?? preCards.get(normalizeGiftCardKey(giftCardAfterPurchase.id));
        if (matched) {
          flow.prePurchaseGiftCardId = matched.id;
          flow.prePurchaseBalanceMicros = matched.balanceMicros;
        }
      }
    }
    const prePurchaseBalanceMicros = flow.prePurchaseBalanceMicros ?? fail("no pre-purchase gift card balance recorded");
    const postCardCurrency = giftCardAfterPurchase.balance.currencyCode.trim().toUpperCase();
    if (postCardCurrency !== orderCurrency) fail(`gift card currency after purchase ${postCardCurrency} does not match order currency ${orderCurrency}`);
    const postCardMicros = toMicros(giftCardAfterPurchase.balance.amount);
    const expectedAfterPurchaseMicros = prePurchaseBalanceMicros - orderTotalMicros;
    if (postCardMicros !== expectedAfterPurchaseMicros) {
      fail(`gift card balance after purchase is ${Number(postCardMicros) / 1e6} ${postCardCurrency}, expected ${Number(expectedAfterPurchaseMicros) / 1e6} ${orderCurrency} (pre-purchase ${Number(prePurchaseBalanceMicros) / 1e6} ${orderCurrency} minus order total ${total.amount} ${orderCurrency})`);
    }
    flow.orderTotal = total;
    return `${wanted} found by id ${found.id}, PAID (${total.amount} ${total.currencyCode})`;
  });

  if (options.withRefund) {
    step("refund", false, async () => {
      const id = flow.orderGid ?? fail("no order id");
      const prePurchaseBalanceMicros = flow.prePurchaseBalanceMicros ?? fail("no pre-purchase gift card balance recorded");
      const before = (await admin<{ order: OrderNode | null }>(ORDER_QUERY, { id })).order ?? fail("order not readable before refund");
      if (before.lineItems.nodes.length === 0) fail("order has no line items to refund");
      const orderCurrency = before.totalPriceSet.shopMoney.currencyCode.trim().toUpperCase();
      const expectedTotalMicros = toMicros(before.totalPriceSet.shopMoney.amount);
      if (expectedTotalMicros <= 0n) fail(`expected positive order total, got ${before.totalPriceSet.shopMoney.amount}`);
      const shippingMicros = before.totalShippingPriceSet?.shopMoney ? toMicros(before.totalShippingPriceSet.shopMoney.amount) : 0n;

      let giftCardBefore: GiftCardNode | null = null;
      const rawLookupCardId = flow.giftCardId ?? flow.prePurchaseGiftCardId;
      const lookupCardId = rawLookupCardId
        ? (rawLookupCardId.startsWith("gid://") ? rawLookupCardId : `gid://shopify/GiftCard/${rawLookupCardId}`)
        : undefined;
      if (lookupCardId) {
        giftCardBefore = (await admin<{ giftCard: GiftCardNode | null }>(GIFT_CARD_BY_ID_QUERY, { id: lookupCardId })).giftCard;
      } else if (flow.giftCardLastChars) {
        const listed = await admin<{ giftCards: { nodes: GiftCardNode[] } }>(GIFT_CARDS_QUERY, { query: flow.giftCardLastChars });
        giftCardBefore = listed.giftCards.nodes.find((c) => c.lastCharacters.toUpperCase() === flow.giftCardLastChars!.toUpperCase()
          && c.balance.currencyCode.trim().toUpperCase() === orderCurrency) ?? null;
      }
      if (!giftCardBefore) fail(`gift card ending in ${flow.giftCardLastChars ?? "unknown"} not readable before refund`);
      const beforeCardCurrency = giftCardBefore.balance.currencyCode.trim().toUpperCase();
      if (beforeCardCurrency !== orderCurrency) fail(`gift card currency ${beforeCardCurrency} does not match order currency ${orderCurrency}`);
      const beforeCardMicros = toMicros(giftCardBefore.balance.amount);
      const expectedBeforeRefundMicros = prePurchaseBalanceMicros - expectedTotalMicros;
      if (beforeCardMicros !== expectedBeforeRefundMicros) {
        fail(`gift card balance before refund is ${Number(beforeCardMicros) / 1e6} ${beforeCardCurrency}, expected ${Number(expectedBeforeRefundMicros) / 1e6} ${orderCurrency} (pre-purchase ${Number(prePurchaseBalanceMicros) / 1e6} ${orderCurrency} minus order total ${before.totalPriceSet.shopMoney.amount} ${orderCurrency})`);
      }

      const key = randomUUID();
      const refundInput: Record<string, unknown> = {
        orderId: id,
        refundLineItems: before.lineItems.nodes.map((line) => ({ lineItemId: line.id, quantity: line.quantity })),
        ...(shippingMicros > 0n ? { shipping: { fullRefund: true } } : {}),
      };
      const made = await admin<{ refundCreate: { refund: { totalRefundedSet: { shopMoney: Money } } | null; userErrors: UserError[] } }>(
        REFUND_MUTATION,
        { input: refundInput, key },
        { "idempotency-key": key },
      );
      const { refund, userErrors } = made.refundCreate;
      if (userErrors.length > 0) fail(`refundCreate: ${userErrors.map((e) => e.message).join("; ")}`);
      const refundMoney = (refund ?? fail("refundCreate returned no refund")).totalRefundedSet.shopMoney;
      const refundCurrency = refundMoney.currencyCode.trim().toUpperCase();
      if (refundCurrency !== orderCurrency) fail(`refund currency ${refundCurrency} does not match order currency ${orderCurrency}`);
      const refundedMicros = toMicros(refundMoney.amount);
      if (refundedMicros !== expectedTotalMicros) {
        fail(`refund amount ${refundMoney.amount} ${refundCurrency} does not equal expected order total ${before.totalPriceSet.shopMoney.amount} ${orderCurrency}`);
      }

      const after = (await admin<{ order: OrderNode | null }>(ORDER_QUERY, { id })).order ?? fail("order not readable after refund");
      if (after.displayFinancialStatus !== "REFUNDED") {
        fail(`order ${flow.orderName ?? id} displayFinancialStatus=${describe(after.displayFinancialStatus)} after full refund, expected REFUNDED`);
      }
      flow.financialStatus = after.displayFinancialStatus;
      const afterCurrency = after.totalRefundedSet.shopMoney.currencyCode.trim().toUpperCase();
      if (afterCurrency !== orderCurrency) fail(`order totalRefundedSet currency ${afterCurrency} does not match order currency ${orderCurrency}`);
      const delta = toMicros(after.totalRefundedSet.shopMoney.amount) - toMicros(before.totalRefundedSet.shopMoney.amount);
      if (delta !== expectedTotalMicros) fail(`order refunded total moved by ${Number(delta) / 1e6} ${afterCurrency}, expected ${Number(expectedTotalMicros) / 1e6} ${orderCurrency}`);

      const giftCardAfter = (await admin<{ giftCard: GiftCardNode | null }>(GIFT_CARD_BY_ID_QUERY, { id: giftCardBefore.id })).giftCard
        ?? fail(`gift card ${giftCardBefore.id} not readable after refund`);
      const afterCardCurrency = giftCardAfter.balance.currencyCode.trim().toUpperCase();
      if (afterCardCurrency !== orderCurrency) fail(`gift card currency after refund ${afterCardCurrency} does not match order currency ${orderCurrency}`);
      const afterCardMicros = toMicros(giftCardAfter.balance.amount);
      const cardDelta = afterCardMicros - beforeCardMicros;
      if (cardDelta !== expectedTotalMicros) {
        fail(`gift card balance moved by ${Number(cardDelta) / 1e6} ${afterCardCurrency}, expected restoration of ${Number(expectedTotalMicros) / 1e6} ${orderCurrency}`);
      }
      if (afterCardMicros !== prePurchaseBalanceMicros) {
        fail(`gift card balance after refund is ${Number(afterCardMicros) / 1e6} ${afterCardCurrency}, expected full round-trip restoration to pre-purchase balance ${Number(prePurchaseBalanceMicros) / 1e6} ${orderCurrency}`);
      }
      return `refunded ${refundMoney.amount} ${refundCurrency}, order delta ${Number(delta) / 1e6}, status REFUNDED, gift card ...${giftCardAfter.lastCharacters} restored by ${Number(cardDelta) / 1e6} ${afterCardCurrency} (round-trip ${Number(prePurchaseBalanceMicros) / 1e6} -> ${Number(beforeCardMicros) / 1e6} -> ${Number(afterCardMicros) / 1e6} ${afterCardCurrency})`;
    });
  }

  const record = (check: SmokeCheck) => {
    checks.push(check);
    options.onCheck?.(check);
  };
  let blocker: string | null = null;
  for (const s of steps) {
    if (blocker && !s.probe) {
      record({ name: s.name, ok: false, detail: `skipped: ${blocker} failed` });
      continue;
    }
    try {
      record({ name: s.name, ok: true, detail: await s.run() });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      record({ name: s.name, ok: false, detail: message });
      blocker ??= s.name;
    }
  }

  const ok = checks.every((c) => c.ok);
  return {
    ok,
    apiUrl,
    adminUrl,
    orderName: flow.orderName ?? null,
    financialStatus: flow.financialStatus ?? null,
    checks,
  };
}

const USAGE = `Usage: node scripts/release-smoke.ts --admin-token <token> [options]

Options:
  --api-url <url>          Engine URL (default ${DEFAULT_API_URL})
  --admin-url <url>        Merchant Admin URL (default ${DEFAULT_ADMIN_URL})
  --org-id <uuid>          Also assert the admin token resolves to this org
  --admin-token <token>    Owner key or shared admin token
  --storefront-token <t>   Storefront token (default: the public demo token)
  --gift-card-code <code>  Gift card to apply (default ${DEFAULT_GIFT_CARD_CODE})
  --discount-code <code>   Discount code to apply (default ${DEFAULT_DISCOUNT_CODE})
  --with-refund            Refund one unit through Admin GraphQL and verify the refunded total
  --json                   Print one JSON result object
  --help                   Show this help

Exit 0 only when every check passes; otherwise 1.
`;

export async function main(argv: string[]): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        "api-url": { type: "string" },
        "admin-url": { type: "string" },
        "org-id": { type: "string" },
        "admin-token": { type: "string" },
        "storefront-token": { type: "string" },
        "gift-card-code": { type: "string" },
        "discount-code": { type: "string" },
        "with-refund": { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean" },
      },
    }));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 1;
  }
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const adminToken = values["admin-token"];
  if (!adminToken) {
    process.stderr.write(`Missing admin token: pass --admin-token "$ARCHWAY_OWNER_KEY".\n\n${USAGE}`);
    return 1;
  }
  const json = values.json === true;
  const result = await runReleaseSmoke({
    apiUrl: values["api-url"] ?? DEFAULT_API_URL,
    adminUrl: values["admin-url"] ?? DEFAULT_ADMIN_URL,
    adminToken,
    orgId: values["org-id"],
    storefrontToken: values["storefront-token"] ?? DEMO_STOREFRONT_TOKEN,
    giftCardCode: values["gift-card-code"] ?? DEFAULT_GIFT_CARD_CODE,
    discountCode: values["discount-code"] ?? DEFAULT_DISCOUNT_CODE,
    withRefund: values["with-refund"] === true,
    onCheck: json ? undefined : (c) => process.stdout.write(`${c.ok ? "ok  " : "FAIL"} ${c.name.padEnd(16)} ${c.detail}\n`),
  });
  if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else process.stdout.write(result.ok ? `\nrelease smoke passed (${result.checks.length} checks, order ${result.orderName})\n` : "\nrelease smoke FAILED\n");
  return result.ok ? 0 : 1;
}

const isMain = process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isMain) process.exitCode = await main(process.argv.slice(2));
