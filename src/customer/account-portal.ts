// The hosted Customer Account Portal: server-rendered pages under /account where a shopper signs in with the emailed six-digit code and
// sees their orders, addresses, profile, store credit and subscriptions, so a headless storefront does not have to build them.
//
//   GET  /account/login, /account/login/restart     the email form
//   POST /account/login/email, /account/login/code  the passwordless steps (the sign-in server's, src/customer/oauth.ts)
//   POST /account/logout                            revokes the session
//   GET  /account                                   overview and order history (?after= pages it)
//   GET  /account/orders/:number                    one order; POST .../reorder puts its items in a new cart
//   GET  /account/addresses, POST /account/addresses, POST /account/addresses/:id/update|delete|default
//   GET|POST /account/profile, GET /account/store-credit
//   GET  /account/subscriptions, POST /account/subscriptions/:id/pause|resume|skip
//
// The session is a row in cm__customer_tokens (client `archway-account-portal`; its tokens are never handed out) and a sealed HttpOnly cookie
// that names it. Every page checks the row: a sign-out, an erasure or a cookie from another shop ends the session at once. The shop is the
// routed one, else `?orgId=`, else the cookie's; each is only a hint, bound with bindOrg before anything is read.
import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import type { Context } from "hono";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { writeCart } from "../cart/cart.ts";
import { shopBrand } from "../checkout/checkout-page.ts";
import { checkoutLink } from "../checkout/origin.ts";
import { formatMoney, logoHosts, page } from "../checkout/pages.ts";
import { withThemeCsp } from "../checkout/theme.ts";
import type { Db } from "../db/client.ts";
import { withReadOnlyOrgTx, withTx } from "../db/client.ts";
import { bindOrg, orgInScope, orgScope } from "../db/org-scope.ts";
import { customerPaymentMethods, customerTokens, customers, orders, products, shops, variants } from "../db/schema.ts";
import { EmailNotConfigured } from "../email/config.ts";
import { gid } from "../format.ts";
import { logger } from "../ops/log.ts";
import { addressLines } from "../orders/address.ts";
import { shopperPrices } from "../orders/imported-refunds.ts";
import { displayOrderName } from "../orders/name.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import { shopThemeRender } from "../shop/checkout-theme.ts";
import { readAccountSettings } from "../shop/preferences.ts";
import { PORTAL_COOKIE, resolveDeploymentShop } from "../shop/resolve.ts";
import { subscriptionPortalUrl } from "../shop/settings.ts";
import { contractShipping } from "../subscriptions/contracts.ts";
import { contractView, cyclesOf, loadContracts, subscriptionMutations } from "../subscriptions/customer-api.ts";
import { loadCustomer, loadOrderById, orderConnection, orderLinesForAccount, orderNode, statusUrl } from "./account.ts";
import type { AccountCtx } from "./account.ts";
import {
  addressesBody, ADDRESS_FIELDS, amount, BASE, creditBody, frameBody, orderBody, overviewBody, profileBody, reorderPartialBody, STYLE, subscriptionsBody,
} from "./account-portal-pages.ts";
import type { AddressValues, OrderView, Tab } from "./account-portal-pages.ts";
import { createAddress, deleteAddress, listAddresses, updateAddress } from "./addresses.ts";
import type { AddressResult } from "./addresses.ts";
import type { CustomerDeps } from "./config.ts";
import { recordEmailConsent } from "./consent.ts";
import { seal, unseal } from "./crypto.ts";
import { clientOf, formBody, fromThisSite, pageHeaders, secure } from "./http.ts";
import { renderLoginCode, sendLoginCode } from "./mail.ts";
import { codePage, emailPage, messagePage } from "./pages.ts";
import { updateProfile } from "./profile.ts";
import { storeCreditOf } from "./store-credit.ts";
import { checkLoginCode, issueLoginCode, issueTokens, normalizeEmail, revokeSession, signInCustomer, TooManyCodes } from "./store.ts";

/** The client id of a portal session's token row. No OAuth client has it, so its tokens are good for nothing else. */
export const PORTAL_CLIENT = "archway-account-portal";
const LOGIN = "account-portal-login";
const SESSION = "account-portal-session";
const LOGIN_TTL_MS = 30 * 60_000;
const SESSION_SECONDS = 12 * 3600;
const PAGE_SIZE = 20;
// The sign-in form's limits, the same as the sign-in server's (oauth.ts).
const SENDS_PER_CLIENT = 20;
const FAILS_PER_CLIENT = 20;
const WINDOW_MS = 10 * 60_000;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);

type Login = { org: string; em?: string };
type Status = 200 | 400 | 401 | 403 | 404 | 409 | 429 | 502 | 503;

const safeUrl = (value: string | null): string | null => {
  const url = value ? URL.parse(value) : null;
  return url && (url.protocol === "https:" || url.protocol === "http:") ? url.toString() : null;
};
/** The signed order status link with `/receipt` or `/return` after the order (status.ts and returns-portal.ts serve both). */
const signedPath = (link: string, suffix: string) => {
  const q = link.indexOf("?");
  return `${link.slice(0, q)}${suffix}${link.slice(q)}`;
};

export function accountPortalRoutes(db: Db, deps: CustomerDeps, limiter = makeLimiter): Hono {
  const app = new Hono();
  app.use("*", orgScope());
  const sends = limiter({ name: "account-portal-login-send", max: SENDS_PER_CLIENT, windowMs: WINDOW_MS, now: () => deps.now().getTime() });
  const fails = limiter({ name: "account-portal-login-fail", max: FAILS_PER_CLIENT, windowMs: WINDOW_MS, now: () => deps.now().getTime() });
  const nowMs = () => deps.now().getTime();

  const headers = (c: Context, imgHosts: string[] = []) => {
    pageHeaders(c, "'self'", imgHosts);
    c.header("Referrer-Policy", "no-referrer");
  };
  const shell = (shopName: string | null = null) => ({ shopName, storefrontUrl: deps.storefrontUrl, base: BASE });
  const shopName = async (orgId: string) => (await db.select({ name: shops.name }).from(shops).where(eq(shops.orgId, orgId)))[0]?.name ?? null;
  const message = (c: Context, status: Status, title: string, text: string, name: string | null = null, link?: { href: string; text: string }) =>
    c.html(messagePage(title, text, shell(name), link), status);
  const refused = (c: Context) => message(c, 403, "Request refused", "This form can only be sent from this site.");
  const loginUrl = (orgId: string) => `${BASE}/login?orgId=${orgId}`;
  const clearSession = (c: Context) => deleteCookie(c, PORTAL_COOKIE, { path: BASE, httpOnly: true, sameSite: "Lax", secure: secure(c) });

  const sealLogin = (login: Login) => seal(deps.secret!, LOGIN, login, LOGIN_TTL_MS, nowMs());
  const openLogin = (value: unknown): Login | null => {
    const opened = deps.secret ? unseal(deps.secret, LOGIN, value, nowMs()) : null;
    return opened && isUuid(opened.org) ? { org: opened.org, ...(typeof opened.em === "string" ? { em: opened.em } : {}) } : null;
  };
  const cookieSession = (c: Context) => (deps.secret ? unseal(deps.secret, SESSION, getCookie(c, PORTAL_COOKIE), nowMs()) : null);

  /**
   * The shop of this request, bound for its statements: the routed one, else `hint` (a sealed sign-in's), else `?orgId=`, else the session cookie's.
   * A page that cannot be served answers here: no secret (503), no such shop (404).
   */
  const resolveShop = async (c: Context, hint?: string): Promise<{ orgId: string } | Response> => {
    if (!deps.secret) return message(c, 503, "Accounts are unavailable", "Customer accounts are not configured on this server.");
    const cookieOrg = cookieSession(c)?.org;
    const asked = orgInScope() ?? hint ?? c.req.query("orgId") ?? (isUuid(cookieOrg) ? cookieOrg : undefined);
    const orgId = asked === undefined || isUuid(asked) ? await resolveDeploymentShop(db, { orgId: asked?.toLowerCase() }) : null;
    if (!orgId) return message(c, 404, "Page not found", "There is no account page here.", null, { href: deps.storefrontUrl, text: "Back to the shop" });
    bindOrg(orgId);
    return { orgId };
  };

  const checkEnabled = async (c: Context, orgId: string): Promise<Response | null> => {
    if ((await readAccountSettings(db, orgId)).customerAccounts === "DISABLED") {
      return message(c, 404, "Accounts are turned off", "This shop does not offer customer accounts. You can still check out as a guest.", await shopName(orgId), { href: deps.storefrontUrl, text: "Back to the shop" });
    }
    return null;
  };

  const open = async (c: Context, hint?: string): Promise<{ orgId: string } | Response> => {
    const shop = await resolveShop(c, hint);
    if (shop instanceof Response) return shop;
    return (await checkEnabled(c, shop.orgId)) ?? shop;
  };

  /**
   * The signed-in customer, or null. The cookie must be this shop's, and its session row must be the portal's, unrevoked, younger than the cookie's
   * lifetime, and its customer not erased. One query, on every request.
   */
  const signedIn = async (c: Context, orgId: string): Promise<AccountCtx | null> => {
    const p = cookieSession(c);
    if (!p || p.org !== orgId || !isUuid(p.sid) || !isUuid(p.cus)) return null;
    const [row] = await db.select({ id: customerTokens.id }).from(customerTokens)
      .innerJoin(customers, and(eq(customers.orgId, customerTokens.orgId), eq(customers.id, customerTokens.customerId)))
      .where(and(
        eq(customerTokens.orgId, orgId), eq(customerTokens.sessionId, p.sid), eq(customerTokens.customerId, p.cus), eq(customerTokens.clientId, PORTAL_CLIENT),
        isNull(customerTokens.revokedAt), gt(customerTokens.createdAt, new Date(nowMs() - SESSION_SECONDS * 1000)), isNull(customers.redactedAt),
      )).limit(1);
    if (!row) return null;
    return { db, deps, secret: deps.secret!, principal: { orgId, customerId: p.cus, clientId: PORTAL_CLIENT, sessionId: p.sid, scope: "account-portal" }, memo: new Map() };
  };

  /**
   * A signed-in page. The shop is selected first, as for the returns lookup; then a POST from another site is refused before its session, its
   * body or any customer data is read. A request with no valid session is sent to sign in (a POST is answered 401).
   */
  const authed = (handler: (c: Context, ctx: AccountCtx) => Promise<Response>) => async (c: Context) => {
    const post = c.req.method === "POST";
    headers(c);
    const shop = await resolveShop(c);
    if (shop instanceof Response) return shop;
    const run = async () => {
      const disabled = await checkEnabled(c, shop.orgId);
      if (disabled) return disabled;
      if (post && !fromThisSite(c)) return refused(c);
      const ctx = await signedIn(c, shop.orgId);
      if (!ctx) {
        clearSession(c);
        if (post) return message(c, 401, "You are signed out", "Sign in again to continue.", await shopName(shop.orgId), { href: loginUrl(shop.orgId), text: "Sign in" });
        return c.redirect(loginUrl(shop.orgId), 303);
      }
      return handler(c, ctx);
    };
    return post ? run() : withReadOnlyOrgTx(db, shop.orgId, run);
  };

  /** A portal page in the shop's brand and checkout theme. The policy gains the logo's host and the theme's own (status.ts does the same). */
  const render = async (c: Context, ctx: AccountCtx, tab: Tab, title: string, body: string, status: Status = 200) => {
    const { orgId } = ctx.principal;
    const [brand, theme] = await Promise.all([shopBrand(db, orgId), shopThemeRender(db, orgId, deps)]);
    headers(c, logoHosts(brand.logoUrl));
    const res = await c.html(page(title, frameBody(tab, body), { ...brand, homeUrl: deps.storefrontUrl, head: theme.style + STYLE }), status);
    res.headers.set("Content-Security-Policy", withThemeCsp(res.headers.get("Content-Security-Policy") ?? "", theme));
    return res;
  };
  const notFound = (c: Context, ctx: AccountCtx, what: string) => render(c, ctx, "", "Not found", `<h1>Not found</h1><p role="alert">We could not find that ${what} in your account.</p>`, 404);

  // ---- sign-in ------------------------------------------------------------------------------------------

  app.get(`${BASE}/login`, async (c) => {
    headers(c);
    const shop = await resolveShop(c);
    if (shop instanceof Response) return shop;
    return withReadOnlyOrgTx(db, shop.orgId, async () => {
      const disabled = await checkEnabled(c, shop.orgId);
      if (disabled) return disabled;
      if (await signedIn(c, shop.orgId)) return c.redirect(BASE, 303);
      return c.html(emailPage(sealLogin({ org: shop.orgId }), shell(await shopName(shop.orgId))));
    });
  });

  app.get(`${BASE}/login/restart`, async (c) => {
    headers(c);
    const login = openLogin(c.req.query("ctx"));
    if (!login) return message(c, 400, "This sign-in has expired", "Start again.", null, { href: `${BASE}/login`, text: "Sign in" });
    const shop = await resolveShop(c, login.org);
    if (shop instanceof Response) return shop;
    return withReadOnlyOrgTx(db, shop.orgId, async () => {
      const disabled = await checkEnabled(c, shop.orgId);
      if (disabled) return disabled;
      return c.html(emailPage(sealLogin({ org: shop.orgId }), shell(await shopName(shop.orgId))));
    });
  });

  // The two form steps, as the sign-in server's: refused from another site, the seal checked, the shop's setting checked, counted per caller address.
  const guard = async (c: Context) => {
    headers(c);
    if (!fromThisSite(c)) return { refused: refused(c) };
    const form = await formBody(c);
    const login = openLogin(form.ctx);
    if (!login) return { refused: message(c, 400, "This sign-in has expired", "Start again.", null, { href: `${BASE}/login`, text: "Sign in" }) };
    const shop = await open(c, login.org);
    if (shop instanceof Response) return { refused: shop };
    if (shop.orgId !== login.org) return { refused: message(c, 400, "This sign-in has expired", "Start again.", null, { href: loginUrl(shop.orgId), text: "Sign in" }) };
    return { form, login, view: shell(await shopName(login.org)) };
  };

  app.post(`${BASE}/login/email`, async (c) => {
    const g = await guard(c);
    if (g.refused) return g.refused;
    const { form, login, view } = g;
    const client = clientOf(c);
    const fresh = sealLogin({ org: login.org });
    if (client && (await sends.retryAfterSeconds(client)) > 0) return c.html(emailPage(fresh, view, { error: "Too many requests. Wait a few minutes and try again." }), 429);
    const email = normalizeEmail(form.email);
    if (!email) return c.html(emailPage(fresh, view, { error: "Enter a valid email address.", email: (form.email ?? "").slice(0, 254) }), 400);
    if (client) await sends.fail(client);
    try {
      const code = await issueLoginCode(db, deps.secret!, login.org, email, deps.now());
      await sendLoginCode(deps.email, email, renderLoginCode({ shopName: view.shopName ?? "", code }));
    } catch (error) {
      if (error instanceof TooManyCodes) return c.html(emailPage(fresh, view, { error: "Too many codes were sent to that address. Wait a few minutes and try again.", email }), 429);
      if (error instanceof EmailNotConfigured) {
        logger.error("customer.account_portal.login_code.not_configured", error);
        return c.html(messagePage("Sign-in is unavailable", "This shop cannot send the sign-in email right now. Try again later.", view), 503);
      }
      logger.error("customer.account_portal.login_code.send_failed", error);
      return c.html(messagePage("We could not send the code", "The email could not be sent. Try again in a minute.", view), 502);
    }
    return c.html(codePage(sealLogin({ org: login.org, em: email }), email, view));
  });

  app.post(`${BASE}/login/code`, async (c) => {
    const g = await guard(c);
    if (g.refused) return g.refused;
    const { form, login, view } = g;
    const email = login.em;
    if (!email) return c.html(emailPage(sealLogin({ org: login.org }), view, { error: "Enter your email address first." }), 400);
    const client = clientOf(c);
    if (client && (await fails.retryAfterSeconds(client)) > 0) return c.html(codePage(sealLogin(login), email, view, { error: "Too many wrong codes. Wait a few minutes and try again." }), 429);
    const typed = (form.code ?? "").replace(/\s+/g, "");
    const result = /^\d{6}$/.test(typed) ? await checkLoginCode(db, deps.secret!, login.org, email, typed, deps.now()) : "wrong";
    if (result !== "ok") {
      if (client) await fails.fail(client);
      if (result === "expired") return c.html(emailPage(sealLogin({ org: login.org }), view, { error: "That code has expired or was used up. Ask for a new one.", email }), 400);
      return c.html(codePage(sealLogin(login), email, view, { error: "That code is not right. Check it and try again." }), 400);
    }
    if (client) await fails.clear(client);
    // The session is a token row like the sign-in server's, so a sign-out, a revocation and an erasure end it the same way. Its tokens are dropped here.
    const session = await withTx(db, async (tx) => {
      const { customer } = await signInCustomer(tx, login.org, email, deps.now());
      const issued = await issueTokens(tx, login.org, customer.id, PORTAL_CLIENT, deps.now(), "account-portal");
      return { sid: issued.sessionId, cus: customer.id };
    }, { orgId: login.org });
    setCookie(c, PORTAL_COOKIE, seal(deps.secret!, SESSION, { org: login.org, ...session }, SESSION_SECONDS * 1000, nowMs()), {
      httpOnly: true, sameSite: "Lax", path: BASE, maxAge: SESSION_SECONDS, secure: secure(c),
    });
    logger.info("customer.account_portal.signed_in");
    return c.redirect(BASE, 303);
  });

  app.post(`${BASE}/logout`, authed(async (c, ctx) => {
    const { orgId, sessionId } = ctx.principal;
    await withTx(db, (tx) => revokeSession(tx, orgId, sessionId, deps.now()), { orgId });
    clearSession(c);
    return c.redirect(loginUrl(orgId), 303);
  }));

  // ---- overview and orders ------------------------------------------------------------------------------

  app.get(BASE, authed(async (c, ctx) => {
    const { orgId, customerId } = ctx.principal;
    const after = c.req.query("after") ?? null;
    const [customer, history, credit, contracts] = await Promise.all([
      loadCustomer(ctx),
      orderConnection(ctx, { first: PAGE_SIZE, after, reverse: true, sortKey: "PROCESSED_AT" }),
      storeCreditOf(db, orgId, customerId, deps.now(), 0),
      loadContracts(ctx),
    ]);
    const list = await Promise.all(history.nodes.map(async (o) => ({
      number: o.number, name: o.name, placedAt: o.processedAt, financial: o.financialStatus, fulfillment: o.fulfillmentStatus, total: await o.totalPrice(), cancelled: o.cancelledAt !== null,
    })));
    return render(c, ctx, "", "Your account", overviewBody({
      name: [customer?.firstName, customer?.lastName].filter(Boolean).join(" "), email: customer?.email ?? "",
      credit: credit.accounts.map((a) => ({ currency: a.currencyCode, balance: a.balance })),
      activeSubscriptions: contracts.filter((k) => k.status === "active").length,
      orders: list, olderCursor: history.pageInfo.hasNextPage ? history.pageInfo.endCursor : null, paged: after !== null,
    }));
  }));

  /** The signed-in customer's order with this number. Another customer's, or another shop's, is not found. */
  const ownOrder = async (ctx: AccountCtx, number: string) => {
    const [row] = await db.select().from(orders)
      .where(and(eq(orders.orgId, ctx.principal.orgId), eq(orders.customerId, ctx.principal.customerId), eq(orders.number, Number(number)))).limit(1);
    return row;
  };

  const orderPage = async (c: Context, ctx: AccountCtx, order: typeof orders.$inferSelect, notice?: string, status: Status = 200) => {
    const node = orderNode(ctx, order);
    const [lines, shipments, total] = await Promise.all([node.lineItems({}), node.fulfillments({}), node.totalPrice()]);
    const cur = order.currency;
    const shown = shopperPrices(order);
    const link = statusUrl(deps, ctx.secret, order);
    const returnable = order.status !== "cancelled" && (order.financialStatus === "paid" || order.financialStatus === "partially_refunded");
    const view: OrderView = {
      number: order.number, name: displayOrderName(order), placedAt: node.processedAt, financial: node.financialStatus, fulfillment: node.fulfillmentStatus, cancelled: order.status === "cancelled",
      lines: lines.nodes.map((l) => ({ title: l.title, variantTitle: l.variantTitle, sku: l.sku, quantity: l.quantity, price: l.price, total: l.totalPrice })),
      shipTo: addressLines(order.shippingAddress), billTo: addressLines(order.billingAddress),
      shipments: shipments.nodes.map((f) => ({ status: f.status, tracking: f.trackingInformation.map((t) => ({ company: t.company, number: t.number, url: safeUrl(t.url) })) })),
      totals: [
        ["Subtotal", formatMoney(shown.subtotalMinor, cur)], ["Discounts", formatMoney(order.discountMinor, cur)], ["Shipping", formatMoney(shown.shippingMinor, cur)],
        ["Tax", formatMoney(order.taxMinor, cur)], ["Tip", formatMoney(order.tipMinor, cur)], ["Total", amount(total)], ["Refunded", formatMoney(order.refundedMinor, cur)],
      ],
      receiptUrl: signedPath(link, "/receipt"), returnUrl: returnable ? signedPath(link, "/return") : null,
    };
    return render(c, ctx, "", `Order ${view.name}`, orderBody(view, notice), status);
  };

  app.get(`${BASE}/orders/:number{[0-9]{1,9}}`, authed(async (c, ctx) => {
    const order = await ownOrder(ctx, c.req.param("number")!);
    return order ? orderPage(c, ctx, order) : notFound(c, ctx, "order");
  }));

  /**
   * Buy again: a new cart with the order's items whose variant still exists on an active product, then the checkout. An item the cart refuses or
   * holds at zero (sold out) is left out and named; with nothing left, the order page says so and no cart is made.
   */
  app.post(`${BASE}/orders/:number{[0-9]{1,9}}/reorder`, authed(async (c, ctx) => {
    const { orgId } = ctx.principal;
    const order = await ownOrder(ctx, c.req.param("number")!);
    if (!order) return notFound(c, ctx, "order");
    const entries = (await orderLinesForAccount(ctx, order)).map((e) => e.line).filter((l) => (l.editedQuantity ?? l.quantity) > 0);
    const wanted = [...new Set(entries.flatMap((l) => (l.variantId ? [l.variantId] : [])))];
    const sellable = wanted.length ? await db.select({ id: variants.id, legacyId: variants.legacyId }).from(variants)
      .innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId)))
      .where(and(eq(variants.orgId, orgId), inArray(variants.id, wanted), eq(products.status, "active"))) : [];
    const legacyOf = new Map(sellable.map((v) => [v.id, v.legacyId]));
    const title = (l: (typeof entries)[number]) => (l.variantTitle && l.variantTitle !== "Default Title" ? `${l.productTitle} (${l.variantTitle})` : l.productTitle);
    const kept = entries.filter((l) => l.variantId && legacyOf.has(l.variantId));
    const skipped = entries.filter((l) => !kept.includes(l)).map(title);
    const made = kept.length ? await writeCart({ orgId, db, country: null, language: null }, {
      kind: "create",
      input: { lines: kept.map((l) => ({ merchandiseId: gid("ProductVariant", legacyOf.get(l.variantId!)!), quantity: l.editedQuantity ?? l.quantity })), buyerIdentity: { email: order.email } },
    }) : null;
    const held = new Map<string, number>();
    for (const e of made?.cart?.entries ?? []) held.set(e.line.variantId, (held.get(e.line.variantId) ?? 0) + e.line.quantity);
    for (const l of kept) if (!held.get(l.variantId!)) skipped.push(title(l));
    if (!made?.cart || ![...held.values()].some((q) => q > 0)) {
      return orderPage(c, ctx, order, "None of the items in this order are available right now, so nothing was added to a cart.", 409);
    }
    const { token, key } = made.cart.credentials;
    const checkout = checkoutLink("", token, key);
    if (skipped.length) return render(c, ctx, "", "Buy again", reorderPartialBody(displayOrderName(order), skipped, checkout));
    return c.redirect(checkout, 303);
  }));

  // ---- addresses ----------------------------------------------------------------------------------------

  const addressInput = (form: Record<string, string>): AddressValues => Object.fromEntries(ADDRESS_FIELDS.map(([name]) => [name, form[name] ?? null]));
  const addressesPage = async (c: Context, ctx: AccountCtx, failed?: { id: string | null; result: AddressResult; values: AddressValues }) => {
    const rows = await listAddresses(db, ctx.principal.orgId, ctx.principal.customerId);
    return render(c, ctx, "/addresses", "Addresses", addressesBody(rows, failed && { id: failed.id, errors: failed.result.errors, values: failed.values }), failed ? 400 : 200);
  };
  /** The answer to an address change: back to the list, a 404 for an address that is not this customer's, or the form with what was wrong. */
  const afterAddress = (c: Context, ctx: AccountCtx, id: string | null, result: AddressResult, values: AddressValues) => {
    if (!result.errors.length) return c.redirect(`${BASE}/addresses`, 303);
    if (result.errors.some((e) => e.code === "ADDRESS_ID_DOES_NOT_EXIST")) return notFound(c, ctx, "address");
    return addressesPage(c, ctx, { id, result, values });
  };

  app.get(`${BASE}/addresses`, authed((c, ctx) => addressesPage(c, ctx)));

  app.post(`${BASE}/addresses`, authed(async (c, ctx) => {
    const form = await formBody(c);
    const values = addressInput(form);
    const result = await createAddress(db, ctx.principal.orgId, ctx.principal.customerId, values, form.default === "on", deps.now(), { requireZone: true });
    return afterAddress(c, ctx, null, result, values);
  }));

  app.post(`${BASE}/addresses/:id{[0-9]{1,18}}/:action{update|delete|default}`, authed(async (c, ctx) => {
    const { orgId, customerId } = ctx.principal;
    const id = c.req.param("id")!;
    const action = c.req.param("action");
    const form = action === "update" ? await formBody(c) : {};
    const values = addressInput(form);
    const result = action === "delete" ? await deleteAddress(db, orgId, customerId, BigInt(id), deps.now())
      : await updateAddress(db, orgId, customerId, BigInt(id), action === "update" ? values : null, action === "default" ? true : null, deps.now(), { requireZone: true });
    return afterAddress(c, ctx, id, result, values);
  }));

  // ---- profile ------------------------------------------------------------------------------------------

  const profilePage = async (c: Context, ctx: AccountCtx, opts: { errors?: { code: string; field: string[]; message: string }[]; saved?: boolean } = {}) => {
    ctx.memo.delete("customer");
    const customer = (await loadCustomer(ctx))!;
    return render(c, ctx, "/profile", "Profile", profileBody(customer, opts), opts.errors?.length ? 400 : 200);
  };

  app.get(`${BASE}/profile`, authed((c, ctx) => profilePage(c, ctx, { saved: c.req.query("saved") === "1" })));

  app.post(`${BASE}/profile`, authed(async (c, ctx) => {
    const { orgId, customerId } = ctx.principal;
    const form = await formBody(c);
    const { errors } = await updateProfile(db, orgId, customerId, { firstName: form.firstName ?? null, lastName: form.lastName ?? null, phone: form.phone ?? null }, deps.now());
    if (errors.length) return profilePage(c, ctx, { errors });
    const subscribed = form.acceptsMarketing === "on";
    if (subscribed !== (await loadCustomer(ctx))?.acceptsMarketing) await recordEmailConsent(db, orgId, customerId, subscribed ? "subscribed" : "unsubscribed", "account", deps.now());
    return c.redirect(`${BASE}/profile?saved=1`, 303);
  }));

  // ---- store credit -------------------------------------------------------------------------------------

  app.get(`${BASE}/store-credit`, authed(async (c, ctx) => {
    const { accounts } = await storeCreditOf(db, ctx.principal.orgId, ctx.principal.customerId, deps.now());
    return render(c, ctx, "/store-credit", "Store credit", creditBody(accounts));
  }));

  // ---- subscriptions ------------------------------------------------------------------------------------

  const subscriptionsPage = async (c: Context, ctx: AccountCtx, notice?: string, status: Status = 200) => {
    const { orgId, customerId } = ctx.principal;
    const [contracts, externalPortalUrl] = await Promise.all([loadContracts(ctx), subscriptionPortalUrl(db, orgId)]);
    const methodIds = [...new Set(contracts.flatMap((k) => (k.customerPaymentMethodId ? [k.customerPaymentMethodId] : [])))];
    const methods = methodIds.length ? await db.select({ id: customerPaymentMethods.id, brand: customerPaymentMethods.brand, last4: customerPaymentMethods.last4 }).from(customerPaymentMethods)
      .where(and(eq(customerPaymentMethods.orgId, orgId), eq(customerPaymentMethods.customerId, customerId), inArray(customerPaymentMethods.id, methodIds))) : [];
    const delegated = externalPortalUrl !== null;
    const items = await Promise.all(contracts.map(async (k) => {
      const origin = k.originOrderId ? await loadOrderById(ctx, k.originOrderId) : null;
      const method = methods.find((m) => m.id === k.customerPaymentMethodId);
      return {
        id: String(k.legacyId), status: k.status.toUpperCase(), nextBillingAt: k.status === "active" ? k.nextBillingAt : null,
        lines: contractView(k).lineNodes.map((l) => ({ title: l.title, variantTitle: l.variantTitle, quantity: l.quantity, price: l.currentPrice })),
        shipTo: addressLines(contractShipping(k, origin).address), payment: method ? `${method.brand} ending in ${method.last4}` : null,
        canPause: !delegated && k.status === "active", canResume: !delegated && k.status === "paused", canSkip: !delegated && k.status === "active" && cyclesOf(k).some((x) => !x.skipped),
      };
    }));
    return render(c, ctx, "/subscriptions", "Subscriptions", subscriptionsBody(items, notice, externalPortalUrl), status);
  };

  app.get(`${BASE}/subscriptions`, authed((c, ctx) => subscriptionsPage(c, ctx)));

  // A change is one of the Customer Account API's subscription mutations: they read the contract by this customer and run the governed action.
  app.post(`${BASE}/subscriptions/:id{[0-9]{1,18}}/:action{pause|resume|skip}`, authed(async (c, ctx) => {
    const legacyId = BigInt(c.req.param("id")!);
    const contract = (await loadContracts(ctx)).find((k) => k.legacyId === legacyId);
    if (!contract) return notFound(c, ctx, "subscription");
    if (await subscriptionPortalUrl(db, ctx.principal.orgId)) {
      return subscriptionsPage(c, ctx, "Subscription changes are managed in the store's external subscription portal.", 409);
    }
    const contractId = gid("SubscriptionContract", legacyId);
    const action = c.req.param("action");
    let errors: { message: string }[];
    if (action === "skip") {
      const next = cyclesOf(contract).find((x) => !x.skipped);
      errors = next ? (await subscriptionMutations.subscriptionBillingCycleSkip(null, { billingCycleInput: { contractId, selector: { index: next.index } } }, ctx)).userErrors
        : [{ message: "This subscription has no delivery to skip" }];
    } else {
      const mutation = action === "pause" ? subscriptionMutations.subscriptionContractPause : subscriptionMutations.subscriptionContractActivate;
      errors = (await mutation(null, { subscriptionContractId: contractId }, ctx)).userErrors;
    }
    ctx.memo.delete("subscription-contracts");
    if (errors.length) return subscriptionsPage(c, ctx, errors[0].message, 409);
    return c.redirect(`${BASE}/subscriptions`, 303);
  }));

  return app;
}
