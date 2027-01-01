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
  discountCodes?: { code: string; applicable: boolean }[] | null;
  appliedGiftCards?: { lastCharacters: string; amountUsed: Money }[] | null;
};
type Jar = Map<string, string>;

const DEFAULT_API_URL = "http://127.0.0.1:4318";
const DEFAULT_ADMIN_URL = "http://127.0.0.1:3713";
const DEFAULT_GIFT_CARD_CODE = "DEMO-GIFT-CARD-2026";
const DEFAULT_DISCOUNT_CODE = "WELCOME10";
const DEMO_STOREFRONT_TOKEN = "prototype-not-a-secret";
const BUYER_EMAIL = "release-smoke@example.com";
const MAX_VARIANT_PRICE = 85;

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

function toMicros(amount: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(amount.trim());
  if (!m) throw new Error(`not a money amount: ${JSON.stringify(amount)}`);
  return BigInt(m[1]!) * SCALE + BigInt((m[2] ?? "").padEnd(6, "0"));
}

function fail(message: string): never {
  throw new Error(message);
}

function describe(value: unknown): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

const CART_FIELDS = `id checkoutUrl totalQuantity
  discountCodes { code applicable }
  appliedGiftCards { lastCharacters amountUsed { amount currencyCode } }`;

const CATALOG_QUERY = `query SmokeCatalog { shop { paymentSettings { countryCode } }
  products(first: 20) { nodes { id title variants(first: 5) { nodes { id availableForSale price { amount currencyCode } } } } } }`;

const ORDERS_QUERY = `query SmokeOrders { orders(first: 20, sortKey: CREATED_AT, reverse: true) { nodes { id name displayFinancialStatus } } }`;

const ORDER_QUERY = `query SmokeOrder($id: ID!) { order(id: $id) {
  totalRefundedSet { shopMoney { amount currencyCode } }
  lineItems(first: 1) { nodes { id quantity } } } }`;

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
  cartId?: string;
  country?: string;
  variantId?: string;
  checkoutUrl?: string;
  form?: ConfirmationForm;
  jar: Jar;
  thanksUrl?: string;
  orderName?: string;
  orderGid?: string;
  financialStatus?: string;
};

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
    if (typeof body.apiVersion !== "string" || !/^\d{4}-\d{2}$/.test(body.apiVersion)) fail(`discovery apiVersion=${describe(body.apiVersion)}`);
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
    const candidates = data.products.nodes.flatMap((p) => p.variants.nodes.map((v) => ({ ...v, product: p.title, price: Number(v.price.amount) })))
      .filter((v) => v.availableForSale && Number.isFinite(v.price) && v.price > 0 && v.price <= MAX_VARIANT_PRICE)
      .sort((a, b) => a.price - b.price);
    const pick = candidates[0] ?? fail(`no available variant priced between 0 and ${MAX_VARIANT_PRICE}; seed the demo shop`);
    flow.country = country;
    flow.variantId = pick.id;
    return `${data.products.nodes.length} products, picked "${pick.product}" at ${pick.price} (${country})`;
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

  step("cart-gift-card", false, async () => {
    const cart = await mutate("cartGiftCardCodesUpdate", `mutation SmokeGift($cartId: ID!, $codes: [String!]!) { cartGiftCardCodesUpdate(cartId: $cartId, giftCardCodes: $codes) { cart { ${CART_FIELDS} } userErrors { field message } } }`,
      { cartId: flow.cartId, codes: [options.giftCardCode] });
    const tail = options.giftCardCode.toUpperCase();
    const card = cart.appliedGiftCards?.find((g) => g.lastCharacters.length > 0 && tail.endsWith(g.lastCharacters.toUpperCase()));
    if (!card) fail(`gift card ${options.giftCardCode} not applied`);
    if (!(Number(card.amountUsed.amount) > 0)) fail(`gift card ${options.giftCardCode} applied ${card.amountUsed.amount}, expected more than 0`);
    return `gift card ...${card.lastCharacters} applied ${card.amountUsed.amount} ${card.amountUsed.currencyCode}`;
  });

  step("cart-buyer", false, async () => {
    const country = flow.country ?? fail("no country");
    const cart = await mutate("cartBuyerIdentityUpdate", `mutation SmokeBuyer($cartId: ID!, $buyerIdentity: CartBuyerIdentityInput!) { cartBuyerIdentityUpdate(cartId: $cartId, buyerIdentity: $buyerIdentity) { cart { ${CART_FIELDS} } userErrors { field message } } }`,
      { cartId: flow.cartId, buyerIdentity: { email: BUYER_EMAIL, countryCode: country, deliveryAddressPreferences: [{ deliveryAddress: addressFor(country) }] } });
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
    flow.form = parseConfirmationForm(await res.text(), checkoutUrl);
    return `200 html, form -> ${new URL(flow.form.action).pathname}, ${flow.form.fields.length} hidden fields`;
  });

  step("checkout-confirm", false, async () => {
    const form = flow.form ?? fail("no form");
    const checkoutUrl = flow.checkoutUrl ?? fail("no checkoutUrl");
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

  step("admin-order", false, async () => {
    const wanted = flow.orderName ?? fail("no order name");
    const data = await admin<{ orders: { nodes: { id: string; name: string; displayFinancialStatus: string | null }[] } }>(ORDERS_QUERY);
    const found = data.orders.nodes.find((o) => o.name === wanted)
      ?? fail(`Admin orders (first 20) has no order named ${wanted}; saw ${data.orders.nodes.map((o) => o.name).join(", ") || "none"}`);
    flow.orderGid = found.id;
    const status = found.displayFinancialStatus;
    if (typeof status !== "string") fail(`order ${wanted} displayFinancialStatus is ${describe(status)}`);
    flow.financialStatus = status;
    if (status !== "PAID") fail(`order ${wanted} displayFinancialStatus=${status}, expected PAID`);
    return `${wanted} found, PAID`;
  });

  if (options.withRefund) {
    step("refund", false, async () => {
      const id = flow.orderGid ?? fail("no order id");
      type OrderRead = { order: { totalRefundedSet: { shopMoney: Money }; lineItems: { nodes: { id: string; quantity: number }[] } } | null };
      const before = (await admin<OrderRead>(ORDER_QUERY, { id })).order ?? fail("order not readable before refund");
      const line = before.lineItems.nodes[0] ?? fail("order has no line items to refund");
      const key = randomUUID();
      const made = await admin<{ refundCreate: { refund: { totalRefundedSet: { shopMoney: Money } } | null; userErrors: UserError[] } }>(
        REFUND_MUTATION,
        { input: { orderId: id, refundLineItems: [{ lineItemId: line.id, quantity: 1 }] }, key },
        { "idempotency-key": key },
      );
      const { refund, userErrors } = made.refundCreate;
      if (userErrors.length > 0) fail(`refundCreate: ${userErrors.map((e) => e.message).join("; ")}`);
      const refunded = toMicros((refund ?? fail("refundCreate returned no refund")).totalRefundedSet.shopMoney.amount);
      if (refunded <= 0n) fail("refund amount is 0");
      const after = (await admin<OrderRead>(ORDER_QUERY, { id })).order ?? fail("order not readable after refund");
      const delta = toMicros(after.totalRefundedSet.shopMoney.amount) - toMicros(before.totalRefundedSet.shopMoney.amount);
      if (delta !== refunded) fail(`order refunded total moved by ${Number(delta) / 1e6}, refund was ${Number(refunded) / 1e6}`);
      return `refunded ${after.totalRefundedSet.shopMoney.amount} ${after.totalRefundedSet.shopMoney.currencyCode} total, order moved by exactly ${Number(refunded) / 1e6}`;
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
