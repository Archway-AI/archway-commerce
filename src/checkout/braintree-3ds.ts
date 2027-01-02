import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { isCountryCode } from "../customer/zones.ts";
import type { Db } from "../db/client.ts";
import { carts, checkouts, shops } from "../db/schema.ts";
import { fromMinor } from "../money/money.ts";
import type { CommerceBraintree } from "../payments/braintree-adapter.ts";
import { acceptedThreeDSecure, authenticationId, issuerCountry, scaCountries } from "../payments/braintree-sdk.ts";
import { fastlaneRoot } from "../shop/fastlane-domains.ts";
import { assetUrl } from "./asset-names.ts";
import { braintreeMethods } from "./payment-methods.ts";
import type { CheckoutDeps } from "./config.ts";

type Checkout = typeof checkouts.$inferSelect;
type Policy = NonNullable<CheckoutDeps["braintreeThreeDSecure"]>;
export type BraintreeCardGeography = {
  shopCountry?: string | null; shippingCountry?: string | null; billingCountry?: string | null;
  buyerCountry?: string | null; currency: string;
};
type Geography = BraintreeCardGeography;
const currencies = new Set("EUR GBP SEK DKK NOK PLN CZK HUF RON BGN ISK".split(" "));
export const BRAINTREE_UNPROVEN_3DS_COUNTRIES: ReadonlySet<string> = new Set(["US", "CA"]);

export function isBraintreeUnproven3dsCountry(country?: string | null): boolean {
  const code = country?.trim().toUpperCase();
  return Boolean(code && isCountryCode(code) && BRAINTREE_UNPROVEN_3DS_COUNTRIES.has(code));
}

export function isBraintreeUnproven3dsMarket(
  geography: Pick<Geography, "shopCountry" | "shippingCountry" | "buyerCountry">,
): boolean {
  const destination = geography.shippingCountry ?? geography.buyerCountry;
  return isBraintreeUnproven3dsCountry(geography.shopCountry) && isBraintreeUnproven3dsCountry(destination);
}

function scaMarket(g: Geography, unknown: boolean) {
  const shop = g.shopCountry?.toUpperCase();
  const buyer = g.buyerCountry?.toUpperCase();
  const shipping = g.shippingCountry?.toUpperCase();
  const valid = (code?: string) => !!code && isCountryCode(code);
  const codes = [shop, buyer, shipping];
  if ("billingCountry" in g) {
    const billing = g.billingCountry?.toUpperCase();
    if (unknown && !valid(billing)) return true;
    codes.push(billing);
  }
  return currencies.has(g.currency.toUpperCase()) || codes.some(code => code && scaCountries.has(code)) ||
    (unknown && (!valid(shop) || (!valid(buyer) && !valid(shipping))));
}

export function requiresBraintreeThreeDSecure(policy: Policy, geography: Geography) {
  return policy === "required" || (policy === "sca_only" && scaMarket(geography, true));
}

export function isolatedOrigin(deps: Pick<CheckoutDeps, "challengeOrigin" | "checkoutOrigin" | "tag">, live: boolean, origin = deps.checkoutOrigin) {
  const raw = deps.challengeOrigin;
  const url = raw && URL.parse(raw);
  if (!url || url.origin !== raw || raw === origin || raw === deps.checkoutOrigin ||
      !/^[a-z0-9.-]+$/i.test(url.hostname) || url.hostname.endsWith(".") ||
      /(^|\.)cardinal(commerce|trusted)\.com$/.test(url.hostname)) return;
  const challengeSite = fastlaneRoot(url.hostname);
  for (const checkout of [origin, deps.checkoutOrigin]) {
    const host = URL.parse(checkout)?.hostname;
    if (!host || !/^[a-z0-9.-]+$/i.test(host)) return;
    const site = fastlaneRoot(host);
    if ((live && (!site || !challengeSite)) || (site && challengeSite === site)) return;
  }
  if (url.protocol === "https:" || (url.protocol === "http:" && !live && ["test", "local", "development", "dev"].includes(deps.tag.env) &&
      ["localhost", "127.0.0.1"].includes(url.hostname))) return raw;
}

export type BraintreeCardPolicyInput = {
  policy: Policy;
  geography: Geography;
  threeDSecureLinkageProven: boolean;
  challengeOrigin?: string;
};

export type BraintreeCardPolicyDecision = {
  required: boolean;
  blocked: boolean;
  challengeOrigin?: string;
  checkIssuer: boolean;
};

/**
 * Pure card policy decision for Braintree checkouts.
 * Until 3DS2 linkage is proven, cards are restricted to US/CA shop + destination markets regardless of policy.
 */
export function evaluateBraintreeCardPolicy(input: BraintreeCardPolicyInput): BraintreeCardPolicyDecision {
  const { policy, geography, threeDSecureLinkageProven } = input;
  const required = requiresBraintreeThreeDSecure(policy, geography);
  const challengeOrigin = required && threeDSecureLinkageProven ? input.challengeOrigin : undefined;
  const unprovenMarketRestricted = !threeDSecureLinkageProven && !isBraintreeUnproven3dsMarket(geography);
  const blocked = unprovenMarketRestricted || (required ? !challengeOrigin : policy === "off" && scaMarket(geography, false));
  const checkIssuer = policy === "sca_only" && !required && !blocked;
  return { required, blocked, challengeOrigin, checkIssuer };
}

export async function cardPolicy(db: Db, deps: CheckoutDeps, checkout: Checkout, gateway: CommerceBraintree, origin = deps.checkoutOrigin) {
  const [market] = await db.select({ shopCountry: shops.country, buyerCountry: carts.buyerCountry,
    billingAddress: carts.billingAddress, buyerEmail: carts.buyerEmail })
    .from(carts).innerJoin(shops, eq(shops.orgId, carts.orgId))
    .where(and(eq(carts.orgId, checkout.orgId), eq(carts.id, checkout.cartId),
      eq(carts.status, "checking_out"), eq(carts.version, checkout.cartVersion + 1)));
  if (!market) throw new Error("Inactive cart");
  const policy = deps.braintreeThreeDSecure ?? "off";
  const { billingAddress, buyerEmail, ...countries } = market;
  const geography = { ...countries, shippingCountry: checkout.giftDeliveryAddress?.countryCode, currency: checkout.currency,
    ...(billingAddress && { billingCountry: billingAddress.countryCode }) };
  const threeDSecureLinkageProven = gateway.threeDSecureLinkageProven === true;
  const candidateChallengeOrigin = threeDSecureLinkageProven && gateway.verifyChallenge && deps.threeDSecureSecret
    ? isolatedOrigin(deps, gateway.route.live, origin)
    : undefined;
  const decision = evaluateBraintreeCardPolicy({
    policy,
    geography,
    threeDSecureLinkageProven,
    challengeOrigin: candidateChallengeOrigin,
  });
  return { ...decision, shopCountry: market.shopCountry, billingAddress: buyerEmail ? billingAddress : null };
}

export type CardPolicy = Awaited<ReturnType<typeof cardPolicy>>;
type Mode = "iframe" | "popup";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const mac = (secret: string, domain: string, payload: string) =>
  createHmac("sha256", secret).update(domain).update(payload).digest("base64url");
const grantDomain = "braintree-3ds.v1.";
const documentDomain = "braintree-3ds-doc.v1.";
const cardDigest = (secret: string, bin: string, lastTwo: string) => mac(secret, "braintree-3ds-card.v1.", `${bin}|${lastTwo}`);
const matches = (expected: string, value: unknown) => typeof value === "string" &&
  /^[\w-]{43}$/.test(value) && timingSafeEqual(Buffer.from(expected), Buffer.from(value));

function sign(secret: string, domain: string, data: object) {
  const payload = Buffer.from(JSON.stringify(data)).toString("base64url");
  return payload + "." + mac(secret, domain, payload);
}

function verified(secret: string, domain: string, token: string): Record<string, unknown> | undefined {
  const [payload, signature, extra] = token.split(".");
  if (extra !== undefined || !matches(mac(secret, domain, payload), signature)) return;
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
}

const now = () => Math.floor(Date.now() / 1000);

function facts(row: Checkout, checkoutOrigin: string, challengeOrigin: string, nonce: string) {
  return { v: 1, orgId: row.orgId, checkoutId: row.id, sessionId: row.providerSessionId,
    revision: `${row.providerSessionId}.${row.version}`, nonceSha256: digest(nonce), amountMinor: row.totalMinor?.toString(),
    currency: row.currency, checkoutOrigin, challengeOrigin, accountId: row.providerAccountId, merchantAccountId: row.merchantAccountId };
}

export async function startChallenge(gateway: CommerceBraintree, row: Checkout, handle: string, nonce: string,
  checkoutOrigin: string, challengeOrigin: string, secret: string, mode: Mode) {
  const card = await gateway.findNonce(nonce);
  const { bin, lastTwo } = card?.details ?? {};
  if (!row.totalMinor || card?.type !== "CreditCard" ||
      typeof bin !== "string" || !/^(?:\d{6}|\d{8})$/.test(bin) || typeof lastTwo !== "string" || !/^\d{2}$/.test(lastTwo)) return;
  const grant = { ...facts(row, checkoutOrigin, challengeOrigin, nonce), cardDigest: cardDigest(secret, bin, lastTwo), mode,
    jti: randomBytes(24).toString("base64url"), exp: now() + 300 };
  const challengeToken = sign(secret, grantDomain, grant);
  const context = sign(secret, documentDomain, { v: 1, checkoutOrigin, challengeOrigin, mode,
    live: gateway.route.live, channel: digest(challengeToken), exp: grant.exp });
  const challengeUrl = challengeOrigin + "/checkouts/cn/" + encodeURIComponent(handle) + "/3ds?c=" + encodeURIComponent(context);
  return { challengeToken, challengeUrl,
    checkoutOrigin, amount: fromMinor(row.totalMinor, row.currency), bin, mode };
}

export function challengeDocument(origin: string, token: string, secret: string) {
  const doc = verified(secret, documentDomain, token);
  if (!doc || doc.v !== 1 || doc.challengeOrigin !== origin || doc.checkoutOrigin === origin ||
      typeof doc.checkoutOrigin !== "string" || typeof doc.exp !== "number" || doc.exp <= now() ||
      typeof doc.live !== "boolean" || typeof doc.channel !== "string" || !/^[a-f0-9]{64}$/.test(doc.channel) ||
      (doc.mode !== "iframe" && doc.mode !== "popup")) return;
  const { checkoutOrigin, live, channel } = doc;
  const nonce = randomBytes(24).toString("base64");
  const centinel = live ? "https://centinelapi.cardinalcommerce.com" : "https://centinelapistag.cardinalcommerce.com";
  const songbird = live ? "https://songbird.cardinalcommerce.com" : "https://songbirdstag.cardinalcommerce.com";
  const trusted = live ? "https://static.client.cardinaltrusted.com" : "https://cas.static.client.cardinaltrusted.com";
  const domain = live ? "braintreegateway.com" : "sandbox.braintreegateway.com";
  const graphql = live ? "https://payments.braintree-api.com" : "https://payments.sandbox.braintree-api.com";
  const csp = [
    "default-src 'none'", `script-src 'self' https://js.braintreegateway.com ${songbird} ${trusted} 'nonce-${nonce}'`,
    `style-src 'self' 'nonce-${nonce}'`,
    `connect-src 'self' https://api.${domain} https://client-analytics.${domain} ${graphql} ${centinel} ${songbird} ${trusted}`,
    "frame-src https:", "form-action https:", "frame-ancestors " + (doc.mode === "popup" ? "'none'" : checkoutOrigin),
    "object-src 'none'", "base-uri 'none'",
  ].join("; ");
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Verify card</title><body><script nonce="${nonce}" src="${assetUrl("providers/braintree-3ds.js")}" data-origin-hash="${digest(checkoutOrigin)}" data-channel="${channel}"></script></body></html>`;
  return { csp, html };
}

export async function verifyInstrument(gateway: CommerceBraintree, row: Checkout, policy: CardPolicy, origin: string,
  secret: string | undefined, nonce: string, body: Record<string, unknown>) {
  const unrestrictedCards = !policy.required && !policy.blocked && !policy.checkIssuer;
  const methods = row.paymentSelection?.paymentMethods;
  if (unrestrictedCards && !methods) return { method: body.method === "venmo" ? "venmo" as const : undefined };
  const instrument = await gateway.findNonce(nonce);
  if (methods) {
    // A submitted wallet label is optional and untrusted. Bind the grant to the provider's nonce type.
    const wallet = instrument?.type === "ApplePayCard" ? "apple_pay" :
      instrument?.type === "AndroidPayCard" || instrument?.type === "GooglePayCard" ? "google_pay" : undefined;
    if (wallet) {
      if (unrestrictedCards && !body.method && methods.some(method =>
        method.key === wallet && method.placements?.includes("ACCELERATED_CHECKOUT"))) return {};
      return;
    }
    const method = instrument?.type === "PayPalAccount" ? "paypal" : instrument?.type === "VenmoAccount" ? "venmo"
      : instrument?.type === "CreditCard" ? "card" : undefined;
    if (!method || !braintreeMethods(row.currency, policy.shopCountry, policy.blocked, methods).includes(method)) return;
    if (unrestrictedCards && method === "card" && !body.method) return {};
  }
  if (instrument?.type === "VenmoAccount" && (!body.method || body.method === "venmo")) return { method: "venmo" as const };
  if (instrument?.type === "PayPalAccount" && (!body.method || body.method === "paypal")) return {};
  if (!policy.blocked && policy.checkIssuer && instrument?.type === "CreditCard" && !body.method && !scaCountries.has(issuerCountry(instrument) ?? "")) return {};
  const { challengeToken, originalNonce } = body;
  if (policy.blocked || !policy.challengeOrigin || !secret || instrument?.type !== "CreditCard" || body.method ||
      typeof originalNonce !== "string" || !originalNonce.trim() || originalNonce === nonce || typeof challengeToken !== "string") return;
  const grant = verified(secret, grantDomain, challengeToken);
  if (!grant || typeof grant.jti !== "string" || !grant.jti || typeof grant.exp !== "number" || typeof grant.amountMinor !== "string") return;
  const { bin, lastTwo } = instrument.details;
  if (!bin || !lastTwo || !matches(cardDigest(secret, bin, lastTwo), grant.cardDigest)) return;
  const expected = facts(row, origin, policy.challengeOrigin, originalNonce);
  const id = authenticationId(instrument.threeDSecureInfo);
  if (!id || !acceptedThreeDSecure(instrument.threeDSecureInfo) || grant.exp <= now() ||
      Object.entries(expected).some(([k, v]) => grant[k] !== v) ||
      !await gateway.verifyChallenge?.({
        jti: grant.jti, originalNonce, verifiedNonce: nonce, amountMinor: grant.amountMinor, currency: row.currency, authenticationId: id,
      }) || grant.exp <= now()) return;
  return { threeDSecureRequired: true, threeDSecureAuthenticationId: id };
}
