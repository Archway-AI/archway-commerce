// The custom pixels' host on the checkout and thank-you pages. A page with connected pixels names them in data-pixels and loads this
// module before its own script. Each pixel runs in its own <iframe sandbox="allow-scripts"> (an opaque origin: see src/pixels/custom.ts), and this
// module is its only way to the page:
//   * it mounts a pixel's frame only while the shopper's consent covers every purpose the pixel asks for (consentPurposes), and removes it when
//     consent is withdrawn;
//   * it sends each checkout event (the page's archway:analytics event) to each pixel, built again from the field list in pixelEvent: never the
//     page's markup, a client secret or card data, never what the shopper typed (checkout attributes, line properties), and the shopper's email,
//     phone and addresses only to a pixel that asks for marketing consent when the shopper gave it;
//   * it answers the pixel's browser.cookie and browser.localStorage / sessionStorage calls from fixed lists: cookies only from the allowlist and
//     within a budget (cookieBudget), storage only under the pixel's own key prefix, with size and rate limits. It makes no request for a pixel.
// The frame's messages are taken only from the port this module gave it, after a handshake from that frame's own window; a frame that navigates
// away (a second load) is removed.
import { blockFields, consentPurposes, EVENT_NAMES } from "./analytics.js";

export const STANDARD_EVENTS = EVENT_NAMES.filter((name) => name !== "checkout_error");

/** Marketing and attribution cookies any pixel may read. A pixel's own cookieNames add to it. */
const READABLE = ["_fbp", "_fbc", "cje", "_archway_cid", "archway_cid", "archwayai_uid", "_ttp", "_scid", "_pin_unauth", "_uetsid", "_uetvid"];
const READABLE_PREFIXES = ["_ga", "_gcl_", "ajs_"];
/** As src/pixels/custom.ts isProtectedCookie: never set by a pixel; never read unless on the fixed list above. */
export const isProtectedCookie = (name) =>
  /^(?:archway|_archway_cid(?:_server)?$|_cmp_|_tracking_consent|_shopify|__stripe|stripe|__host-|__secure-)/i.test(name) || /(?:session|token|csrf|xsrf|auth|secret|sid$)/i.test(name);

const COOKIE_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
/** RFC 6265 cookie-octets: no space, quote, comma, semicolon or backslash. At most 256 characters. */
const COOKIE_VALUE = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]{0,256}$/;
const MAX_COOKIE_AGE = 400 * 24 * 3600;
/** The cookie budget (cookieBudget): new names one pixel may write on one page, and the pixel-writable cookies and their bytes the host may hold. */
const COOKIES_PER_PIXEL = 10;
const PIXEL_COOKIES = 20;
const PIXEL_COOKIE_BYTES = 4096;
const STORAGE_KEYS = 50;
const STORAGE_KEY_CHARS = 128;
const STORAGE_VALUE_CHARS = 4096;
const MESSAGE_CHARS = 8192;
const CALLS_PER_SECOND = 50;
const STRIKES = 3;
const BUFFER = 20;
const FRAME_SRC = /^\/checkouts\/pixels\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/;

const ownName = (name, extra) => extra.some((n) => (n.endsWith("*") ? name.startsWith(n.slice(0, -1)) : name === n));

/** Whether a pixel may read this cookie: the fixed list, or one of its own names that is not protected. */
export const readableCookie = (name, extra = []) =>
  READABLE.includes(name) || READABLE_PREFIXES.some((p) => name.startsWith(p)) || (!isProtectedCookie(name) && ownName(name, extra));

/** Whether a pixel may set this cookie: readable, and not protected (so not archway_cid or a consent cookie). */
export const writableCookie = (name, extra = []) => readableCookie(name, extra) && !isProtectedCookie(name);

const cookiePairs = (cookie) => String(cookie || "").split(/;\s*/).filter(Boolean).map((pair) => {
  const at = pair.indexOf("=");
  return at < 0 ? [pair, ""] : [pair.slice(0, at), pair.slice(at + 1)];
});

/** browser.cookie.get(name?): the named cookie's value ("" when it is missing or not allowed), or every allowed cookie joined as document.cookie. */
export function cookieGet(cookie, args, extra = []) {
  const pairs = cookiePairs(cookie).filter(([name]) => readableCookie(name, extra));
  if (!args.length) return pairs.map(([name, value]) => `${name}=${value}`).join("; ");
  const name = String(args[0]);
  return pairs.find(([n]) => n === name)?.[1] ?? "";
}

/**
 * browser.cookie.set(name, value) or set("name=value; max-age=…"): the cookie line to write, or null when it is refused. Only a writable name and
 * a plain value; the path, SameSite and Secure are this page's, a domain is never taken, and the lifetime is at most 400 days.
 */
export function cookieSetLine(args, { extra = [], secure = true, now = Date.now() } = {}) {
  let name;
  let value;
  let maxAge = null;
  if (args.length >= 2) {
    name = String(args[0]);
    value = String(args[1]);
  } else {
    const [pair, ...attributes] = String(args[0] ?? "").split(";");
    const at = pair.indexOf("=");
    if (at < 0) return null;
    name = pair.slice(0, at).trim();
    value = pair.slice(at + 1).trim();
    for (const attribute of attributes) {
      const [key, ...rest] = attribute.split("=");
      const k = key.trim().toLowerCase();
      const v = rest.join("=").trim();
      if (k === "max-age" && /^-?\d{1,12}$/.test(v)) maxAge = Number(v);
      else if (k === "expires" && maxAge === null) {
        const when = Date.parse(v);
        if (Number.isFinite(when)) maxAge = Math.round((when - now) / 1000);
      }
    }
  }
  if (!COOKIE_NAME.test(name) || !COOKIE_VALUE.test(value) || !writableCookie(name, extra)) return null;
  const age = maxAge === null ? "" : `; Max-Age=${Math.max(0, Math.min(maxAge, MAX_COOKIE_AGE))}`;
  return `${name}=${value}; Path=/; SameSite=Lax${age}${secure ? "; Secure" : ""}`;
}

const cookieValue = (jar, name) => cookiePairs(jar).find(([n]) => n === name)?.[1] ?? null;

/**
 * Whether a cookie line from cookieSetLine fits the budget: null when it does, or why not. `jar` is document.cookie now, `written` the names this
 * pixel has written on this page, `extra` every name the page's pixels added. A pixel writes at most 10 new names a page. The host's cookies a
 * pixel could write, wherever they came from, stay at most 20 and 4,096 bytes: counted from the jar, not from this page, so page after page of
 * writes cannot fill the browser's per-site limit and make it evict the shop's own cookies (the consent cookie first). The count includes the
 * shop's own tracking cookies of those names. Replacing a cookie the host already has adds no name, replacing it with a value no longer than
 * its own always fits, and removing one (Max-Age=0) is always allowed.
 */
export function cookieBudget(jar, line, written, extra = []) {
  const name = line.slice(0, line.indexOf("="));
  if (/; Max-Age=0(?:;|$)/.test(line)) return null;
  const value = line.slice(name.length + 1, line.indexOf(";"));
  const held = cookiePairs(jar).filter(([n]) => writableCookie(n, extra) && n !== name);
  const current = cookieValue(jar, name);
  if (!written.has(name) && written.size >= COOKIES_PER_PIXEL) return "This pixel has set as many cookies as it may on this page";
  if (current !== null && value.length <= current.length) return null;
  if (current === null && held.length >= PIXEL_COOKIES) return "The page holds as many pixel cookies as it may";
  const bytes = held.reduce((sum, [n, v]) => sum + n.length + v.length + 1, name.length + value.length + 1);
  if (bytes > PIXEL_COOKIE_BYTES) return "The page's pixel cookies would be too large";
  return null;
}


/** browser.localStorage / sessionStorage for one pixel: its own keys only, under `archway-pixel:<id>:`, with size limits. */
export function storageCall(store, pixelId, op, args) {
  const prefix = `archway-pixel:${pixelId}:`;
  const own = () => {
    const keys = [];
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (key !== null && key.startsWith(prefix)) keys.push(key);
    }
    return keys.sort();
  };
  const key = (k) => {
    const text = String(k);
    if (text.length > STORAGE_KEY_CHARS) throw new Error("The key is too long");
    return prefix + text;
  };
  switch (op) {
    case "getItem": return store.getItem(key(args[0]));
    case "setItem": {
      const value = String(args[1]);
      if (value.length > STORAGE_VALUE_CHARS) throw new Error("The value is too long");
      const k = key(args[0]);
      if (store.getItem(k) === null && own().length >= STORAGE_KEYS) throw new Error("Too many keys");
      store.setItem(k, value);
      return undefined;
    }
    case "removeItem": store.removeItem(key(args[0])); return undefined;
    case "key": {
      const index = Number(args[0]);
      const found = Number.isInteger(index) ? own()[index] : undefined;
      return found === undefined ? null : found.slice(prefix.length);
    }
    case "length": return own().length;
    case "clear": for (const k of own()) store.removeItem(k); return undefined;
    default: throw new Error("Unknown storage call");
  }
}

/** Whether the shopper's consent covers what the pixel asks for. Analytics always: the pages build no event without it. */
export const allowedFor = (privacy, consent) => consent.analytics === true
  && (!privacy.marketing || consent.marketing === true) && (!privacy.preferences || consent.preferences === true) && (!privacy.saleOfData || consent.saleOfData === true);

/** Shopify's customerPrivacy shape of a consent. */
export const customerPrivacyOf = (consent) => ({
  analyticsProcessingAllowed: consent.analytics === true, marketingAllowed: consent.marketing === true,
  preferencesProcessingAllowed: consent.preferences === true, saleOfDataAllowed: consent.saleOfData === true,
});

const str = (value) => (value == null ? null : String(value));
const num = (value) => { const n = Number(value); return Number.isFinite(n) ? n : 0; };
const money = (m) => ({ amount: num(m?.amount), currencyCode: String(m?.currencyCode ?? "") });
const ADDRESS_KEYS = ["firstName", "lastName", "address1", "address2", "city", "province", "provinceCode", "zip", "country", "countryCode", "phone"];
const address = (a) => (a && typeof a === "object" ? Object.fromEntries(ADDRESS_KEYS.map((k) => [k, str(a[k])])) : null);
const discountApplication = (d) => ({
  title: String(d?.title ?? ""), type: String(d?.type ?? ""), allocationMethod: String(d?.allocationMethod ?? ""), targetSelection: String(d?.targetSelection ?? ""), targetType: String(d?.targetType ?? ""),
  value: d?.value && "percentage" in d.value ? { percentage: num(d.value.percentage) } : money(d?.value),
});
const list = (value) => (Array.isArray(value) ? value : []);

/**
 * The event one pixel receives: Shopify's customer event envelope, every field taken by name from the page's event (assets/analytics.js
 * buildEvent). The field table:
 *   always:    id, name, type, seq, timestamp, clientId, context (built by the host), and of data.checkout: token, currencyCode, the amounts,
 *              discountApplications, and each line's id, quantity, title, finalLinePrice, discountAllocations and variant (id, title, sku, price,
 *              image.src, product id, title, url, type, vendor); order.id on checkout_completed.
 *   marketing: email, phone, shippingAddress, billingAddress and order.customer, only when the pixel asks for marketing consent and has it.
 *   never:     checkout attributes and line properties (what the shopper typed), an error's reason, anything else on the page.
 * Null for an event outside the recognized checkout events.
 */
export function pixelEvent(event, { privacy, consent, seq, context }) {
  if (!event || !STANDARD_EVENTS.includes(event.name)) return null;
  const c = event.data?.checkout ?? {};
  const personal = privacy.marketing === true && consent.marketing === true;
  const order = c.order && typeof c.order === "object" ? c.order : null;
  const checkout = {
    token: str(c.token),
    currencyCode: String(c.currencyCode ?? ""),
    subtotalPrice: money(c.subtotalPrice),
    shippingLine: { price: money(c.shippingLine?.price) },
    totalTax: money(c.totalTax),
    totalPrice: money(c.totalPrice),
    discountsAmount: money(c.discountsAmount),
    discountApplications: list(c.discountApplications).map(discountApplication),
    lineItems: list(c.lineItems).map((l) => ({
      id: str(l?.id),
      quantity: num(l?.quantity),
      title: String(l?.title ?? ""),
      finalLinePrice: money(l?.finalLinePrice),
      discountAllocations: list(l?.discountAllocations).map((a) => ({ amount: money(a?.amount), discountApplication: discountApplication(a?.discountApplication) })),
      variant: {
        id: str(l?.variant?.id),
        title: str(l?.variant?.title),
        sku: str(l?.variant?.sku),
        price: money(l?.variant?.price),
        image: l?.variant?.image?.src ? { src: String(l.variant.image.src) } : null,
        product: {
          id: str(l?.variant?.product?.id), title: str(l?.variant?.product?.title), url: str(l?.variant?.product?.url),
          type: str(l?.variant?.product?.type), vendor: str(l?.variant?.product?.vendor),
        },
      },
    })),
    ...blockFields(event.name, c, c.block),
    ...(event.name === "checkout_completed" && order ? { order: { id: str(order.id), ...(personal && order.customer ? { customer: { id: str(order.customer.id), isFirstOrder: order.customer.isFirstOrder === true } } : {}) } } : {}),
    ...(personal ? { email: str(c.email), phone: str(c.phone), shippingAddress: address(c.shippingAddress), billingAddress: address(c.billingAddress) } : {}),
  };
  return { id: String(event.id ?? ""), name: event.name, type: "standard", seq, timestamp: String(event.timestamp ?? ""), clientId: String(event.clientId ?? ""), context, data: { checkout } };
}

/** The page as a pixel sees it (Shopify's context): the address without its query (it holds the cart's key), no referrer. */
export function pageContext(win, doc) {
  const loc = win.location;
  const location = { href: `${loc.origin}${loc.pathname}`, origin: loc.origin, host: loc.host, hostname: loc.hostname, pathname: loc.pathname, protocol: loc.protocol, port: loc.port, search: "", hash: "" };
  const nav = win.navigator ?? {};
  return {
    document: { location, referrer: "", title: String(doc.title ?? ""), characterSet: String(doc.characterSet ?? "UTF-8") },
    navigator: { language: str(nav.language), languages: list(nav.languages).map(String), userAgent: str(nav.userAgent), cookieEnabled: nav.cookieEnabled === true },
    window: { innerHeight: num(win.innerHeight), innerWidth: num(win.innerWidth), outerHeight: num(win.outerHeight), outerWidth: num(win.outerWidth), pageXOffset: num(win.pageXOffset), pageYOffset: num(win.pageYOffset), screenX: num(win.screenX), screenY: num(win.screenY), scrollX: num(win.scrollX), scrollY: num(win.scrollY), origin: loc.origin, location, screen: { height: num(win.screen?.height), width: num(win.screen?.width) } },
  };
}

/** Reads data-pixels: { shop: { name, currencyCode }, pixels: [{ id, src, privacy, cookieNames }] }, keeping only well-formed entries. */
export function readConfig(text) {
  let raw;
  try { raw = JSON.parse(text || "{}"); } catch { return { shop: { name: "", currencyCode: "" }, pixels: [] }; }
  const pixels = list(raw?.pixels).filter((p) => p && typeof p.id === "string" && /^[0-9a-f-]{36}$/.test(p.id) && typeof p.src === "string" && FRAME_SRC.test(p.src)).map((p) => ({
    id: p.id, src: p.src,
    privacy: { analytics: p.privacy?.analytics === true, marketing: p.privacy?.marketing === true, preferences: p.privacy?.preferences === true, saleOfData: p.privacy?.saleOfData === true },
    cookieNames: list(p.cookieNames).filter((n) => typeof n === "string" && /^[A-Za-z0-9_.-]{1,64}\*?$/.test(n) && !isProtectedCookie(n.replace(/\*$/, ""))),
  }));
  return { shop: { name: String(raw?.shop?.name ?? ""), currencyCode: String(raw?.shop?.currencyCode ?? "") }, pixels };
}

/** Starts the pixels the page names. Returns the host, for tests. */
export function bootPixels(win, doc, root) {
  const config = readConfig(root?.dataset?.pixels);
  if (!config.pixels.length) return null;
  const assume = root.dataset.assumeConsent === "1";
  const policy = () => ({ mode: root.dataset.consentMode, cookie: doc.cookie || "" });
  let consent = consentPurposes(win, assume, policy());
  const context = pageContext(win, doc);
  const secure = win.location.protocol === "https:";
  /** The events so far, each with the consent it was sent under, so a pixel that boots late gets the ones it was entitled to. */
  const buffer = [];
  const state = new Map(config.pixels.map((p) => [p.id, { pixel: p, frame: null, port: null, started: false, seq: 0, window: 0, calls: 0, strikes: 0, written: new Set() }]));
  const pixelCookieNames = config.pixels.flatMap((p) => p.cookieNames);
  /** Set once a pixel's cookie write changed or removed the consent cookie (a browser evicting it): no pixel writes a cookie on this page again. */
  let cookiesStopped = false;

  const send = (s, record) => {
    if (!allowedFor(s.pixel.privacy, record.consent) || !allowedFor(s.pixel.privacy, consent)) return;
    const event = pixelEvent(record.event, { privacy: s.pixel.privacy, consent: record.consent, seq: ++s.seq, context });
    if (event) s.port.postMessage({ type: "event", event });
  };

  const unmount = (s) => {
    try { s.port?.close(); } catch { /* already closed */ }
    s.frame?.remove();
    Object.assign(s, { frame: null, port: null, started: false });
  };

  const mount = (s) => {
    const frame = doc.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("referrerpolicy", "no-referrer");
    frame.setAttribute("aria-hidden", "true");
    frame.setAttribute("tabindex", "-1");
    frame.setAttribute("title", "");
    frame.hidden = true;
    let loads = 0;
    // A sandbox that navigates itself away loads again: it is no longer the page this server sent, so it is removed.
    frame.addEventListener("load", () => { if (++loads > 1 && s.frame === frame) unmount(s); });
    frame.src = s.pixel.src;
    s.frame = frame;
    doc.body.appendChild(frame);
  };

  const answer = (s, op, args) => {
    if (op === "cookie.get") return cookieGet(doc.cookie, args, s.pixel.cookieNames);
    if (op === "cookie.set") {
      const line = cookieSetLine(args, { extra: s.pixel.cookieNames, secure });
      if (!line || cookiesStopped) throw new Error("This cookie may not be set");
      const over = cookieBudget(doc.cookie, line, s.written, pixelCookieNames);
      if (over) throw new Error(over);
      const consentBefore = cookieValue(doc.cookie, "archway_consent");
      doc.cookie = line;
      if (cookieValue(doc.cookie, "archway_consent") !== consentBefore) {
        cookiesStopped = true;
        unmount(s);
        throw new Error("This cookie may not be set");
      }
      if (!/; Max-Age=0(?:;|$)/.test(line)) s.written.add(line.slice(0, line.indexOf("=")));
      return line.slice(line.indexOf("=") + 1, line.indexOf(";"));
    }
    const [area, call] = op.split(".");
    if (area === "localStorage" || area === "sessionStorage") return storageCall(win[area], s.pixel.id, call, args);
    throw new Error("Unknown call");
  };

  const onPort = (s, e) => {
    const m = e.data;
    // Every message counts, a dropped one too (too large, not an object, refused): a pixel cannot flood with messages the host throws away.
    const now = Date.now();
    if (now - s.window >= 1000) { s.window = now; s.calls = 0; }
    if (++s.calls > CALLS_PER_SECOND) {
      // Answered, so the pixel's promise settles, but not done. A pixel that floods in three separate seconds is removed.
      if (s.calls === CALLS_PER_SECOND + 1 && ++s.strikes >= STRIKES) return unmount(s);
      if (m && typeof m === "object" && m.type === "call" && Number.isSafeInteger(m.id)) s.port.postMessage({ type: "result", id: m.id, ok: false, error: "Too many calls" });
      return;
    }
    let size = MESSAGE_CHARS + 1;
    try { size = JSON.stringify(m).length; } catch { /* not plain data */ }
    if (size > MESSAGE_CHARS || !m || typeof m !== "object") return;
    if (m.type === "started" && !s.started) {
      s.started = true;
      for (const record of buffer) send(s, record);
      return;
    }
    if (m.type !== "call" || !Number.isSafeInteger(m.id) || typeof m.op !== "string" || !Array.isArray(m.args) || m.args.length > 2) return;
    try {
      const value = answer(s, m.op, m.args.map((a) => (typeof a === "number" ? a : String(a))));
      s.port.postMessage({ type: "result", id: m.id, ok: true, value: value === undefined ? null : value });
    } catch (error) {
      s.port.postMessage({ type: "result", id: m.id, ok: false, error: String(error?.message ?? "Refused").slice(0, 200) });
    }
  };

  // The one message taken from a frame's window: its runtime saying it is ready. The init and the port go back to that window only.
  win.addEventListener("message", (e) => {
    if (e.origin !== "null" || e.data?.type !== "archway:pixel:ready") return;
    for (const s of state.values()) {
      if (!s.frame || s.port || e.source !== s.frame.contentWindow) continue;
      const channel = new win.MessageChannel();
      s.port = channel.port1;
      s.port.onmessage = (event) => { try { onPort(s, event); } catch { /* the page carries on */ } };
      const init = { context, data: { customer: null, cart: null, shop: { name: config.shop.name, paymentSettings: { currencyCode: config.shop.currencyCode } } }, customerPrivacy: customerPrivacyOf(consent) };
      s.frame.contentWindow.postMessage({ type: "archway:pixel:init", init }, "*", [channel.port2]);
    }
  });

  const reconcile = () => {
    for (const s of state.values()) {
      const allowed = allowedFor(s.pixel.privacy, consent);
      if (!allowed && s.frame) unmount(s);
      else if (allowed && !s.frame) mount(s);
      else if (allowed && s.started) s.port.postMessage({ type: "consent", customerPrivacy: customerPrivacyOf(consent) });
    }
  };

  win.addEventListener("archway:analytics", (e) => {
    const record = { event: e?.detail, consent };
    buffer.push(record);
    if (buffer.length > BUFFER) buffer.shift();
    for (const s of state.values()) if (s.started) send(s, record);
  });
  win.addEventListener("archway:consent", (e) => {
    const detail = e?.detail;
    consent = detail ? consentPurposes({ navigator: win.navigator, archwayConsent: detail }) : consentPurposes(win, assume, policy());
    reconcile();
  });
  reconcile();
  return { state, buffer, get consent() { return consent; } };
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  try {
    bootPixels(window, document, document.getElementById("checkout-root") ?? document.getElementById("thanks-root"));
  } catch { /* pixels never stand in the way of paying */ }
}
