// Checkout analytics, first party only. Builds Shopify-shaped customer events and hands them to the page:
//   (a) a DOM CustomEvent "archway:analytics" on window, with the event as `detail`;
//   (b) window.dataLayer.push({ event: name, ...event }) when window.dataLayer exists.
// With consent, each funnel step is also sent by beacon to this engine's own collector (POST /checkouts/collect, collectBody); no third-party
// script and no other request. Pixel code written for Shopify's customer events can subscribe to either.
// An event is built from an allow-list of fields, so nothing else on the page (a client secret, card details) can enter it.
//
// Consent comes first. Until the shopper has granted analytics consent the tracker sets no cookie, builds no event and tells no listener.
// Consent is read, first answer wins, from window.archwayConsent ({ analytics, marketing }, set by the merchant's consent banner), from
// window.Shopify.customerPrivacy as on Shopify, from the first-party archway_consent or Shopify _cmp_a cookie, and last from the shop's
// privacy.defaultConsentMode (the page's data-consent-mode: opt_out tracks until the shopper says no, opt_in or unset waits for a yes).
// A change arrives as a window "archway:consent" event with the banner's detail. Only a boolean true is consent. Global Privacy Control
// turns marketing off. The shopper's email, addresses and phone are added to an event only with marketing consent. Withdrawing analytics
// consent deletes the client id unless the server manages it.

export const EVENT_NAMES = [
  "checkout_started",
  "checkout_contact_info_submitted",
  "checkout_address_info_submitted",
  "checkout_shipping_info_submitted",
  "payment_info_submitted",
  "checkout_completed",
  "checkout_block_viewed",
  "checkout_block_interacted",
  "checkout_error",
];

const COOKIE = "_archway_cid";
const LEGACY_COOKIE = "archway_cid";

/**
 * What the shopper has agreed to. Missing, unknown or anything but `true` is no. Marketing consent counts only together with analytics consent.
 * `assume` (the page's data-assume-consent, set only by ARCHWAY_DEV_ASSUME_CONSENT off a live deployment): a value no signal gives counts as yes.
 * A value the banner gives (true or false) still decides, and Shopify's customer privacy API, when the page has it, is a signal and is asked.
 */
export function consentFrom(win = globalThis, assume = false, policy = {}) {
  // Global Privacy Control (navigator.globalPrivacyControl === true) is the shopper saying no to sale and sharing: marketing is off, whatever says yes.
  const gpc = win.navigator?.globalPrivacyControl === true;
  const answer = ({ analytics, marketing }) => ({ analytics, marketing: analytics && marketing && !gpc });
  const given = win.archwayConsent;
  const privacy = win.Shopify?.customerPrivacy;
  if (assume && !privacy) {
    const pick = (value) => (typeof value === "boolean" ? value : true);
    return answer({ analytics: pick(given?.analytics), marketing: pick(given?.marketing) });
  }
  if (given) return answer({ analytics: given.analytics === true, marketing: given.marketing === true });
  if (privacy) {
    const ask = (name) => { try { return typeof privacy[name] === "function" ? privacy[name]() === true : false; } catch { return false; } };
    return answer({ analytics: ask("analyticsProcessingAllowed"), marketing: ask("marketingAllowed") });
  }
  const stored = cookieConsent(policy.cookie ?? "");
  if (stored) return answer(stored);
  // No signal at all: the shop's default. opt_out tracks until the shopper says no; anything else (opt_in, unset) waits for a yes.
  return answer(policy.mode === "opt_out" ? { analytics: true, marketing: true } : { analytics: false, marketing: false });
}

const NO_CONSENT = Object.freeze({ analytics: false, marketing: false, preferences: false, saleOfData: false });

/**
 * The consent a first-party cookie holds, purpose by purpose, or null when there is no consent cookie. archway_consent is the banner's answer as
 * URL-encoded JSON ({ analytics, marketing, preferences, saleOfData }, as window.archwayConsent); _cmp_a is Shopify's, whose `purposes` name
 * analytics `a`, marketing `m`, preferences `p` and the sale of data `s`. Only a boolean true is a yes. A consent cookie that is there but cannot be
 * read (bad encoding, not JSON, no purposes) is a no for every purpose, never "no answer": the shop's default must not stand in for it.
 */
export function cookieConsent(cookie) {
  // undefined: no such cookie; null: the cookie is there but holds no object.
  const read = (name) => {
    const found = new RegExp(`(?:^|; )${name}=([^;]*)`).exec(cookie);
    if (!found) return undefined;
    try { const value = JSON.parse(decodeURIComponent(found[1])); return value && typeof value === "object" && !Array.isArray(value) ? value : null; } catch { return null; }
  };
  const own = read("archway_consent");
  if (own === null) return { ...NO_CONSENT };
  if (own) return { analytics: own.analytics === true, marketing: own.marketing === true, preferences: own.preferences === true, saleOfData: own.saleOfData === true };
  const shopify = read("_cmp_a");
  if (shopify === undefined) return null;
  const purposes = shopify?.purposes;
  if (!purposes || typeof purposes !== "object" || Array.isArray(purposes)) return { ...NO_CONSENT };
  return { analytics: purposes.a === true, marketing: purposes.m === true, preferences: purposes.p === true, saleOfData: purposes.s === true };
}

/**
 * What the shopper has agreed to, purpose by purpose, for the custom pixels (assets/pixels.js). The same sources in the same order as consentFrom:
 * the banner (window.archwayConsent), Shopify's customer privacy API, the consent cookie, then the shop's default mode. Global Privacy Control turns
 * marketing and the sale of data off. No purpose counts without analytics: the pages build no event at all without it.
 */
export function consentPurposes(win = globalThis, assume = false, policy = {}) {
  const gpc = win.navigator?.globalPrivacyControl === true;
  const answer = (c) => (c.analytics === true
    ? { analytics: true, marketing: c.marketing === true && !gpc, preferences: c.preferences === true, saleOfData: c.saleOfData === true && !gpc }
    : { ...NO_CONSENT });
  const given = win.archwayConsent;
  const privacy = win.Shopify?.customerPrivacy;
  if (assume && !privacy) {
    const pick = (value) => (typeof value === "boolean" ? value : true);
    return answer({ analytics: pick(given?.analytics), marketing: pick(given?.marketing), preferences: pick(given?.preferences), saleOfData: pick(given?.saleOfData) });
  }
  if (given) return answer(given);
  if (privacy) {
    const ask = (name) => { try { return typeof privacy[name] === "function" ? privacy[name]() === true : false; } catch { return false; } };
    return answer({ analytics: ask("analyticsProcessingAllowed"), marketing: ask("marketingAllowed"), preferences: ask("preferencesProcessingAllowed"), saleOfData: ask("saleOfDataAllowed") });
  }
  const stored = cookieConsent(policy.cookie ?? "");
  if (stored) return answer(stored);
  return policy.mode === "opt_out" ? answer({ analytics: true, marketing: true, preferences: true, saleOfData: true }) : { ...NO_CONSENT };
}

function clientCookie(cookie, name) {
  const value = cookie.split(/;\s*/).find((pair) => pair.startsWith(name + "="))?.slice(name.length + 1);
  if (!value) return value;
  try { return decodeURIComponent(value); } catch { return ""; }
}

/** On withdrawal /api/consent clears the server-managed ID. Always clear the legacy ID locally. */
export function clearClientId(doc, win = globalThis) {
  const cookie = doc.cookie || "";
  const secure = win.location?.protocol === "https:" ? "; Secure" : "";
  const expires = `=; Path=/; Max-Age=0; SameSite=Lax${secure}`;
  if (clientCookie(cookie, "_archway_cid_server") !== "1") doc.cookie = COOKIE + expires;
  if (clientCookie(cookie, LEGACY_COOKIE) !== undefined) doc.cookie = LEGACY_COOKIE + expires;
}

/** Keep the shopper's existing id when upgrading the legacy cookie. */
export function clientIdFrom(doc, win = globalThis) {
  const cookie = doc.cookie || "";
  const current = clientCookie(cookie, COOKIE);
  if (current) return current;
  const id = clientCookie(cookie, LEGACY_COOKIE) || win.crypto.randomUUID();
  const secure = win.location?.protocol === "https:" ? "; Secure" : "";
  doc.cookie = `${COOKIE}=${encodeURIComponent(id)}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
  return id;
}

/** The address of the page without its query or fragment: the checkout URL's query holds the cart's secret key. */
export const publicHref = (location) => `${location.origin}${location.pathname}`;

/**
 * Why a checkout_error happened, as one short line of Stripe's or the browser's own words. Keys (cs_test_..., pk_live_...) and email
 * addresses are taken out first, because Stripe's messages can quote the value that was wrong.
 */
const errorReason = (reason) => String(reason ?? "")
  .replace(/\b[a-z]{2,3}_(?:test|live)_\w+|\b\w*_secret_\w+|[^\s@]+@[^\s@]+/gi, "[removed]")
  .slice(0, 200);

const text = (value) => (value == null ? null : String(value));
const ADDRESS_KEYS = ["firstName", "lastName", "address1", "address2", "city", "province", "provinceCode", "zip", "country", "countryCode", "phone"];
const address = (a) => (a && typeof a === "object" ? Object.fromEntries(ADDRESS_KEYS.map((key) => [key, text(a[key])])) : null);
const attributes = (list) => (Array.isArray(list) ? list.map((a) => ({ key: String(a.key), value: String(a.value) })) : []);
const discountApplication = (d) => ({
  title: String(d.title),
  type: String(d.type),
  allocationMethod: String(d.allocationMethod),
  targetSelection: String(d.targetSelection),
  targetType: String(d.targetType),
  value: "percentage" in d.value
    ? { percentage: Number(d.value.percentage) }
    : { amount: Number(d.value.amount), currencyCode: String(d.value.currencyCode) },
});

const identifier = (value) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value) && !Object.hasOwn(Object.prototype, value);

/** Only short assigned identifiers can cross into events or custom pixels. */
export function blockFields(name, checkout, block) {
  if (name === "checkout_completed" && checkout.checkout_experiments) {
    const pairs = Object.entries(checkout.checkout_experiments).filter(([id, key]) => identifier(id) && identifier(key)).slice(0, 10);
    return pairs.length ? { checkout_experiments: Object.fromEntries(pairs) } : {};
  }
  if (!["checkout_block_viewed", "checkout_block_interacted"].includes(name) || !block) return {};
  const { blockId, blockType, slot, sourceApp, cartToken, experimentId, variantKey } = block;
  if (![blockId, blockType, slot, sourceApp].every(identifier) || typeof cartToken !== "string" || !/^[a-f0-9]{32}$/.test(cartToken)) return {};
  return { block: {
    blockId, blockType, slot, sourceApp, cartToken,
    ...(identifier(experimentId) && identifier(variantKey) ? { experimentId, variantKey } : {}),
    currencyCode: String(checkout.currencyCode), subtotal: Number(checkout.subtotalPrice?.amount ?? 0),
  } };
}

/**
 * One customer event. `checkout` is the server's data.checkout; `email` is set only after the shopper has entered it. Every amount is Shopify's
 * MoneyV2, with the checkout's currency. The addresses and phone go in only with `marketing` consent, as the email does.
 */
export function buildEvent(name, { checkout, email, marketing = false, clientId, href, id, now, reason, block }) {
  if (!EVENT_NAMES.includes(name)) throw new Error(`Unknown checkout event: ${name}`);
  const currencyCode = String(checkout.currencyCode);
  const amount = (price) => ({ amount: Number(price?.amount ?? 0), currencyCode });
  const order = checkout.order;
  const data = {
    token: String(checkout.token),
    ...(email ? { email: String(email) } : {}),
    currencyCode,
    subtotalPrice: amount(checkout.subtotalPrice),
    shippingLine: { price: amount(checkout.shippingLine?.price) },
    totalTax: amount(checkout.totalTax),
    totalPrice: amount(checkout.totalPrice),
    discountsAmount: amount(checkout.discountsAmount),
    discountApplications: (checkout.discountApplications || []).map(discountApplication),
    attributes: attributes(checkout.attributes),
    lineItems: (checkout.lineItems || []).map((l) => ({
      ...(l.id == null ? {} : { id: String(l.id) }),
      quantity: Number(l.quantity),
      title: String(l.title),
      ...(l.finalLinePrice ? { finalLinePrice: amount(l.finalLinePrice) } : {}),
      ...(Array.isArray(l.discountAllocations) ? { discountAllocations: l.discountAllocations.map((a) => ({ amount: amount(a.amount), discountApplication: discountApplication(a.discountApplication) })) } : {}),
      ...(l.properties ? { properties: attributes(l.properties) } : {}),
      variant: {
        id: String(l.variant.id),
        title: String(l.variant.title),
        sku: l.variant.sku == null ? null : String(l.variant.sku),
        price: amount(l.variant.price),
        ...("image" in l.variant ? { image: l.variant.image?.src ? { src: String(l.variant.image.src) } : null } : {}),
        product: {
          id: String(l.variant.product.id),
          title: String(l.variant.product.title),
          ...(l.variant.product.url == null ? {} : { url: String(l.variant.product.url), type: String(l.variant.product.type ?? ""), vendor: String(l.variant.product.vendor ?? "") }),
        },
      },
    })),
    ...(marketing ? { shippingAddress: address(checkout.shippingAddress), billingAddress: address(checkout.billingAddress), phone: text(checkout.phone) } : {}),
    ...blockFields(name, checkout, block),
    ...(name === "checkout_completed" && order ? { order: { id: String(order.id), ...("customer" in order ? { customer: order.customer ? { id: String(order.customer.id), isFirstOrder: order.customer.isFirstOrder === true } : null } : {}) } } : {}),
  };
  return {
    name,
    id,
    timestamp: now.toISOString(),
    clientId,
    context: { document: { location: { href } } },
    data: { checkout: data, ...(name === "checkout_error" ? { reason: errorReason(reason) } : {}) },
  };
}

/**
 * A Stripe amount in minor units as the number an event carries, by placing the decimal point in the digits (no division, as src/format.ts
 * decimal()). `divisor` is the session's minorUnitsAmountDivisor: 100 for USD, 1 for JPY. Null when either is not a whole number.
 */
export function majorOf(minor, divisor) {
  if (!Number.isSafeInteger(minor) || !/^10*$/.test(String(divisor))) return null;
  const digits = String(divisor).length - 1;
  const text = String(Math.abs(minor)).padStart(digits + 1, "0");
  const whole = digits ? text.slice(0, -digits) : text;
  return Number(`${minor < 0 ? "-" : ""}${whole}${digits ? `.${text.slice(-digits)}` : ""}`);
}

/**
 * What Stripe's session says the order costs now: its shipping rate, tax and total, in the event's shape. A figure the session does not give is left
 * out, so the page's own value stands. Tax is the tax added to the prices, or the tax included in them when none is added.
 */
export function totalsOf(session) {
  const divisor = session?.minorUnitsAmountDivisor;
  const total = session?.total ?? {};
  const figure = (money) => majorOf(money?.minorUnitsAmount, divisor);
  const out = {};
  const shipping = figure(total.shippingRate);
  if (shipping !== null) out.shippingLine = { price: { amount: shipping } };
  const added = figure(total.taxExclusive);
  const tax = added ? added : figure(total.taxInclusive) ?? added;
  if (tax !== null) out.totalTax = { amount: tax };
  const sum = figure(total.total);
  if (sum !== null) out.totalPrice = { amount: sum };
  return out;
}

/**
 * The figures an event should take from Stripe's session, given what the page is (its data-gift-card and data-subscription): totalsOf for a plain
 * checkout, none otherwise, so the order's own figures the server drew stand. A gift card's share is in the session's coupon, so the session's total
 * is only what the card is charged; a subscription charges shipping as a line (the session's shipping rate is not the order's), and a trial's
 * session total is what is due at signup. No figure is worked out here: adding a gift card back would be money arithmetic outside src/money.
 */
export function liveFigures(session, page = {}) {
  return page.giftCard || page.subscription ? {} : totalsOf(session);
}

/**
 * The shipping rate the session has selected, as "<rate id>:<amount in minor units>", or "" while it has none (Stripe passes through such a state
 * while it applies a new rate). The rate is Stripe's own answer, never the radio the page drew: the page draws the first rate as checked when the
 * session has none, which would count one click as three choices.
 */
export function shippingKey(session) {
  const option = session?.shipping?.shippingOption ?? session?.shippingOption;
  if (!option?.id) return "";
  const minor = option.amount?.minorUnitsAmount ?? session?.total?.shippingRate?.minorUnitsAmount;
  return `${option.id}:${Number.isSafeInteger(minor) ? minor : ""}`;
}

/**
 * The event's id. checkout_completed of an order is `purchase_<order id>`, the id the server reports the same purchase with (packages/pixel ids.ts
 * purchaseEventId), so the platforms and cm__events count it once and the server's report finds this browser's client id. Every other step is random.
 */
export const eventIdFor = (name, checkout, win = globalThis) =>
  name === "checkout_completed" && checkout.order?.id ? `purchase_${checkout.order.id}` : win.crypto.randomUUID();

/** Delivers an event on window: the DOM event, then dataLayer when the page has one. */
export function emit(event, win = window) {
  win.dispatchEvent(new win.CustomEvent("archway:analytics", { detail: event }));
  if (Array.isArray(win.dataLayer)) win.dataLayer.push({ event: event.name, ...event });
}

/** The funnel steps the engine's collector stores (Shopify's standard checkout events). checkout_error stays on the page. */
const COLLECTED = EVENT_NAMES.filter((name) => name !== "checkout_error");

/**
 * The ad platforms' click cookies, for the server's report of the same purchase: Meta's _fbp and _fbc, and the click id of Google's _gcl_aw
 * (GCL.<time>.<gclid>). Read only with marketing consent; the collector checks each value again and adds nothing the page says of itself.
 */
export function matchSignals(cookie) {
  // Any script on the shop's domain can write these cookies: one that is not valid URL encoding is treated as absent, never thrown.
  const read = (name) => {
    const found = new RegExp(`(?:^|; )${name}=([^;]*)`).exec(cookie);
    if (!found) return "";
    try { return decodeURIComponent(found[1]); } catch { return ""; }
  };
  const gclid = /^GCL\.\d+\.(.+)$/.exec(read("_gcl_aw"))?.[1] ?? "";
  const out = { fbp: read("_fbp"), fbc: read("_fbc"), gclid };
  return Object.fromEntries(Object.entries(out).filter(([, value]) => value));
}

/**
 * The batch the collector takes (src/collect/validate.ts) for one event: the same id and client id as the page's event, and its checkout without
 * the email, addresses, phone, checkout attributes and line properties. Those never leave for the collector: the attributes and properties are
 * text the shopper typed (a name for a gift, a note), which the collector cannot recognise as personal, and an event that outlives the shopper's
 * erasure keeps its data. The page's own events (archway:analytics, dataLayer) still carry them for the shop's own scripts.
 */
export function collectBody(event, { sessionId, consent, cookie }) {
  const { email: _email, shippingAddress: _shipping, billingAddress: _billing, phone: _phone, attributes: _attributes, ...rest } = event.data.checkout;
  const checkout = { ...rest, lineItems: (rest.lineItems || []).map(({ properties: _properties, ...line }) => line) };
  const signals = consent.marketing ? matchSignals(cookie) : {};
  return {
    sessionId,
    consent: { analytics: true, marketing: consent.marketing },
    ...(Object.keys(signals).length ? { match: signals } : {}),
    events: [{ event_id: event.id, name: event.name, timestamp: event.timestamp, clientId: event.clientId, context: event.context, data: { checkout } }],
  };
}

/** Sends one batch by beacon, or by a keepalive fetch where the browser has no beacon. A failure is silent: analytics never stands in the way. */
function send(url, body, win) {
  const text = JSON.stringify(body);
  try {
    if (typeof win.navigator?.sendBeacon === "function" && win.navigator.sendBeacon(url, text)) return;
    if (typeof win.fetch === "function") void win.fetch(url, { method: "POST", body: text, keepalive: true, credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer" }).catch(() => {});
  } catch { /* the page carries on */ }
}

/**
 * Binds one page's checkout data to a `track(name)` function. Nothing happens, and nothing is stored, until analytics consent is granted.
 * `setEmail` records the email once the shopper has typed it, but it reaches an event only with marketing consent.
 */
export function createTracker(checkout, win = window, doc = document, opts = {}) {
  try {
    return trackerFor(checkout, win, doc, opts);
  } catch {
    return QUIET;
  }
}

/** A tracker that does nothing: what a page gets when its tracker cannot be made. */
const QUIET = Object.freeze({ setEmail() {}, update() {}, track() {}, interact() {} });

/**
 * Runs `work` and swallows anything it throws. Analytics runs inside the checkout and thank-you pages' own scripts (track("checkout_started") runs
 * before Stripe is loaded): an error in it must never stop the shopper paying or the page carrying on.
 */
const quietly = (work) => { try { work(); } catch { /* analytics never stands in the way */ } };

function trackerFor(checkout, win, doc, opts) {
  const assume = opts.assumeConsent === true;
  const policy = () => ({ mode: opts.consentMode, cookie: doc.cookie || "" });
  let consent = consentFrom(win, assume, policy());
  let clientId = "";
  let email = "";
  const blocks = Array.isArray(checkout.blockPlacements) ? checkout.blockPlacements.slice(0, 10) : [];
  const viewed = new Set();
  win.addEventListener?.("archway:consent", (e) => quietly(() => {
    const detail = e?.detail;
    consent = detail ? consentFrom({ navigator: win.navigator, archwayConsent: detail }) : consentFrom(win, assume, policy());
    if (!consent.analytics) { clientId = ""; clearClientId(doc, win); }
    if (!consent.marketing) email = "";
    reportViews();
  }));
  let current = checkout;

  // The invisible control has no DOM node. Count it on the same page visit as the corresponding treatment.
  function reportViews() {
    if (!consent.analytics) return;
    for (const block of blocks) {
      const key = `archway:block:${checkout.token}:${block.slot}:${block.blockId}`;
      if (viewed.has(key)) continue;
      let sent = false;
      quietly(() => { sent = win.sessionStorage?.getItem(key) === "1"; });
      if (sent) continue;
      viewed.add(key);
      trackNow("checkout_block_viewed", { block });
      quietly(() => win.sessionStorage?.setItem(key, "1"));
    }
  }

  function interact(id) {
    const block = blocks.find((b) => b.blockId === id && b.blockType !== "control_holdout");
    if (block) quietly(() => trackNow("checkout_block_interacted", { block }));
  }

  if (blocks.length) {
    doc.addEventListener?.("click", (event) => interact(event.target?.closest?.("[data-checkout-block]")?.dataset.checkoutBlock));
  }
  return {
    interact,
    setEmail(value) { email = consent.marketing ? value || "" : ""; },
    /** The order's figures changed (a new rate, a tax quote): later events carry these (totalsOf's shape) instead of the page's first ones. */
    update(figures) { quietly(() => { current = { ...current, ...figures }; }); },
    track(name, detail) {
      quietly(() => {
        trackNow(name, detail);
        if (name === "checkout_started" || name === "checkout_completed") reportViews();
      });
    },
  };

  function trackNow(name, { reason, block } = {}) {
    if (!consent.analytics) return;
    clientId ||= clientIdFrom(doc, win);
    const event = buildEvent(name, { checkout: current, email: consent.marketing ? email : "", marketing: consent.marketing, clientId, href: publicHref(win.location), id: eventIdFor(name, current, win), now: new Date(), reason, block });
    emit(event, win);
    // opts.collect ({ url, sessionId }): the engine's collector stores the funnel step too (cm__events), so the server's report of the purchase
    // finds this browser's client id. The page's own Stripe session id names the checkout.
    if (opts.collect?.sessionId && COLLECTED.includes(name)) {
      const body = collectBody(event, { sessionId: opts.collect.sessionId, consent, cookie: doc.cookie || "" });
      if (block?.receipt) body.placementReceipt = block.receipt;
      send(opts.collect.url, body, win);
    }
  }
}
