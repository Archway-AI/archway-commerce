// The checkout page's Adyen adapter: everything on the page that speaks Adyen Web (Drop-in, Sessions flow, redirect 3DS). checkout.js loads it
// from its closed adapter registry, never from a URL a setting or the page could name, and drives it through the same contract as
// providers/stripe.js (see there). It also offers the ADR §7 CheckoutAdapter shape: mount(root, config), update(revision), confirm(), destroy().
//
// What this module keeps:
//   - the SDK: one version-pinned script and stylesheet from Adyen's CDN for the route's mode (test, or one allowlisted live CDN), never both;
//   - the grant: POST to the page's own same-origin grant path for the session's data, checked against this page's session and revision;
//   - the Drop-in: card fields live in Adyen's frames, so no card number or CVC ever reaches this page's DOM, its fields or its logs;
//   - redirect 3DS: the issuer sends the shopper back to this checkout (form-action 'self') at the return address the server gave Adyen, which
//     names the checkout by its random handle (?h=) and never carries the cart's secret key; the redirectResult (or sessionResult) on that
//     return is taken off the address bar and posted to this checkout's own same-origin adyen-confirm path, which hands it to Adyen. The signed
//     webhook settles; the answer only says whether to wait, act again or retry.
//   - the proof: the grant and the confirmation prove this checkout by its handle (data-provider-config), so the same page works whether it
//     was opened from the cart's link (?key=) or from Adyen's return (?h=).
// No inline script, no eval, no tenant data in this file.

const SDK_VERSION = "6.6.0";
const TEST_CDN = "https://checkoutshopper-test.cdn.adyen.com";
const LIVE_CDN = "https://checkoutshopper-live.cdn.adyen.com";
// Adyen's regional live CDNs the policy allows (src/checkout/checkout-page.ts ADYEN_LIVE_CDN): any other origin is refused.
const LIVE_CDNS = /^https:\/\/checkoutshopper-live(?:-(?:us|au|in|apse))?\.cdn\.adyen\.com$/;
const SDK_TIMEOUT_MS = 20_000;
const GRANT_PATH = /^\/checkouts\/cn\/[^/?#]+\/grant$/;
const HANDLE = /^[0-9a-f]{64}$/;

const noop = () => {};
const WALLET_TIMEOUT_MS = 2500;
const WALLETS = [
  { wallet: "apple_pay", type: "applepay", name: "ApplePay" },
  { wallet: "google_pay", type: "googlepay", name: "GooglePay" },
  { wallet: "paypal", type: "paypal", name: "PayPal" },
];

/** The CDN origin for this page: the test CDN for a test route; for a live route, an allowlisted regional CDN the server named, else EU. */
export function sdkOrigin(live, named) {
  if (!live) return TEST_CDN;
  return typeof named === "string" && LIVE_CDNS.test(named) ? named : LIVE_CDN;
}

/** The provider config the server wrote (data-provider-config): only its public fields, and only for Adyen. */
function readConfig(root) {
  let config;
  try { config = JSON.parse(root.dataset.providerConfig || "{}"); } catch { config = {}; }
  if (config.provider !== "adyen" || typeof config.live !== "boolean" || !GRANT_PATH.test(config.grantPath || "")) return null;
  return { live: config.live, locale: typeof config.locale === "string" ? config.locale : "en", grantPath: config.grantPath,
    confirmPath: config.grantPath.replace(/\/grant$/, "/adyen-confirm"), handle: HANDLE.test(config.handle || "") ? config.handle : null };
}

/** The Adyen adapter of one page load. State lives in the adapter, never at module level: a remount makes a fresh one. */
export function createAdapter({ root, loadError, hooks = {} }) {
  const on = { paymentReady: hooks.paymentReady ?? noop, change: hooks.change ?? noop, expressAvailable: hooks.expressAvailable ?? noop };
  const config = readConfig(root);
  const origin = config ? sdkOrigin(config.live, root.dataset.adyenCdn) : null;
  let checkout = null;
  let dropin = null;
  let revision = null;
  let destroyed = false;
  let outcome = null;
  let mountedReady = false;
  let email = "";
  const wallets = new Map();
  let expressConfirm = null;
  let authorization = null;
  let finishConfirm = null;

  const loaded = () => typeof window.AdyenWeb?.AdyenCheckout === "function";

  /** Resolves once Adyen Web is there; rejects with `loadError` on a failed, slow or wrong script. The submit lock stays shut on rejection. */
  function ready(timeoutMs = SDK_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (!config || !origin) return reject(new Error(loadError));
      if (loaded()) return resolve();
      const base = `${origin}/checkoutshopper/sdk/${SDK_VERSION}`;
      const style = document.createElement("link");
      style.rel = "stylesheet";
      style.href = `${base}/adyen.css`;
      style.crossOrigin = "anonymous";
      document.head.appendChild(style);
      const script = document.createElement("script");
      let over = false;
      const lose = () => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        script.remove();
        reject(new Error(loadError));
      };
      const timer = setTimeout(lose, timeoutMs);
      script.addEventListener("load", () => {
        if (over) return;
        if (!loaded()) return lose();
        over = true;
        clearTimeout(timer);
        resolve();
      }, { once: true });
      script.addEventListener("error", lose, { once: true });
      script.crossOrigin = "anonymous";
      script.src = `${base}/adyen.js`;
      document.head.appendChild(script);
    });
  }

  /** This checkout's proof: its handle, else (no handle on the page) the cart's key from the address. */
  const proof = () => (config.handle ? { h: config.handle } : { key: new URLSearchParams(location.search).get("key") ?? "" });

  /** The session grant for this page's own checkout: same origin, no cache, never logged. A grant for another session or mode is refused. */
  async function grant() {
    const sessionId = root.dataset.sessionId ?? "";
    const res = await fetch(config.grantPath, {
      method: "POST", credentials: "same-origin", cache: "no-store", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...proof(), sessionId }),
    });
    if (!res.ok) throw new Error(res.status === 409 ? "This checkout has changed. Reload the page to continue." : loadError);
    const body = await res.json();
    if (body?.provider !== "adyen" || body.sessionId !== sessionId || typeof body.sessionData !== "string" || typeof body.clientKey !== "string" ||
      body.environment !== (config.live ? "live" : "test") || typeof body.revision !== "string") throw new Error(loadError);
    return body;
  }

  /**
   * The shopper came back from an issuer or a redirect method: take the result off the address, then post it to this checkout's own confirm
   * path. Resolves the server's answer ("pending", "action", "open", "refused"), or null when this load is not a return.
   */
  async function finishRedirect() {
    const params = new URLSearchParams(location.search);
    const redirectResult = params.get("redirectResult");
    const sessionResult = params.get("sessionResult");
    if (!redirectResult && !sessionResult) return null;
    params.delete("redirectResult");
    params.delete("sessionResult");
    params.delete("sessionId");
    history.replaceState(null, "", `${location.pathname}${params.size ? `?${params}` : ""}`);
    const res = await fetch(config.confirmPath, {
      method: "POST", credentials: "same-origin", cache: "no-store", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...proof(), sessionId: root.dataset.sessionId ?? "", ...(redirectResult ? { redirectResult } : { sessionResult }) }),
    });
    const body = await res.json().catch(() => null);
    return res.ok && typeof body?.state === "string" ? body.state : "refused";
  }

  /**
   * After a confirmed return, wait for the order the signed webhook makes, then open its confirmation. Both are keyed by this checkout's handle,
   * never by the cart's key or a provider id. Bounded: past the last try the page keeps saying the payment is being confirmed.
   */
  async function awaitOrder() {
    if (!config.handle) return;
    const handle = encodeURIComponent(config.handle);
    for (let attempt = 0; attempt < 20 && !destroyed; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * (attempt + 1), 5000)));
      const res = await fetch(`/orders/status?checkout_handle=${handle}`, { credentials: "same-origin", cache: "no-store" }).catch(() => null);
      const body = res?.ok ? await res.json().catch(() => null) : null;
      if (body?.state === "ready") return location.assign(`/orders/thanks?checkout_handle=${handle}`);
      if (body?.state === "not_completed") { outcome = { kind: "retry" }; on.change(session()); return; }
    }
  }

  async function onAuthorized(_data, actions) {
    if (destroyed || !expressConfirm || authorization || finishConfirm || outcome?.kind === "pending") return actions.reject();
    const event = {};
    authorization = { event, actions };
    try {
      await expressConfirm({ expressCheckoutConfirmEvent: event });
    } catch {
      on.change(session());
    } finally {
      if (authorization?.event === event) {
        authorization = null;
        actions.reject();
      }
    }
  }

  async function mountExpress(methods) {
    const container = document.querySelector?.("#express-element");
    const { cspNonce, expressWallets } = root.dataset;
    if (!cspNonce || !container || !Array.isArray(methods)) return on.expressAvailable(false);
    const available = new Set(methods.map(method => method?.type));
    const allowed = new Set(expressWallets?.split(","));
    const checks = [...allowed].map(async wallet => {
      const entry = WALLETS.find(candidate => candidate.wallet === wallet);
      if (!entry) return;
      const { type, name } = entry;
      const Component = window.AdyenWeb[name];
      if (!available.has(type) || typeof Component !== "function") return;
      const component = new Component(checkout, {
        isExpress: true, onAuthorized,
        ...(type === "paypal" && { cspNonce }),
      });
      let timer;
      try {
        const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(false), WALLET_TIMEOUT_MS); });
        if (await Promise.race([component.isAvailable?.(), timeout]) !== false) return component;
      } finally {
        clearTimeout(timer);
      }
    });
    const results = await Promise.allSettled(checks);
    if (destroyed) return;
    for (const result of results) {
      if (result.status !== "fulfilled" || !result.value) continue;
      const slot = document.createElement("div");
      container.append(slot);
      try {
        result.value.mount(slot);
        wallets.set(result.value, slot);
      } catch {
        slot.remove();
      }
    }
    on.expressAvailable(wallets.size > 0);
  }

  function paymentResult(kind, result) {
    if (destroyed) return;
    outcome = { kind, resultCode: result?.resultCode };
    const resolve = finishConfirm;
    finishConfirm = null;
    resolve?.(kind === "pending" ? {} : { error: { message: "Payment failed. Please try again." } });
    on.change(session());
  }

  async function mount() {
    if (destroyed) throw new Error(loadError);
    // A return is confirmed before anything else: an authorised session has no Drop-in to show, only the wait for the webhook.
    const returned = await finishRedirect();
    if (returned === "pending") {
      outcome = { kind: "pending" };
      on.paymentReady();
      on.change(session());
      void awaitOrder();
      return;
    }
    if (returned === "refused") outcome = { kind: "retry" };
    const granted = await grant();
    revision = granted.revision;
    const { AdyenCheckout, Dropin } = window.AdyenWeb;
    checkout = await AdyenCheckout({
      session: { id: granted.sessionId, sessionData: granted.sessionData },
      clientKey: granted.clientKey, environment: granted.environment, locale: config.locale,
      // The Drop-in reports; settlement waits for the signed webhook. A redirect leaves this page and comes back to it.
      onPaymentCompleted: (result) => paymentResult("pending", result),
      onPaymentFailed: (result) => paymentResult("retry", result),
      onError: () => paymentResult("retry"),
    });
    if (destroyed) throw new Error(loadError);
    // Keep the complete session list for accelerated buttons. Drop-in consumes a separate
    // placement, including saved instruments, and must not restore a payment-only hide.
    const response = checkout.paymentMethodsResponse;
    const expressMethods = response?.paymentMethods ?? checkout.paymentMethods;
    if (root.dataset.dropinMethods !== undefined && response) {
      const types = { card: "scheme", apple_pay: "applepay", google_pay: "googlepay", paypal: "paypal" };
      const order = root.dataset.dropinMethods.split(",").map(key => types[key]).filter(Boolean);
      const known = new Set(Object.values(types));
      const rank = method => known.has(method.type) ? order.indexOf(method.type) : order.length;
      for (const list of ["paymentMethods", "storedPaymentMethods"]) {
        if (Array.isArray(response[list])) {
          response[list] = response[list].filter(method => rank(method) >= 0).sort((a, b) => rank(a) - rank(b));
        }
      }
    }
    dropin = new Dropin(checkout, {
      showPayButton: false,
      onReady: () => { mountedReady = true; on.paymentReady(); },
    }).mount("#payment-element");
    void mountExpress(expressMethods);
  }

  function session() {
    return { email, total: null, shippingOptions: [], canConfirm: mountedReady && outcome?.kind !== "pending" };
  }

  return {
    provider: "adyen",
    handle: config?.handle,
    loaded,
    ready,
    async mount(rootArg, configArg) {
      if (rootArg && rootArg !== root) throw new Error(loadError);
      if (configArg && (configArg.provider !== "adyen" || configArg.live !== config?.live)) throw new Error(loadError);
      await mount();
      return { onExpressConfirm(callback) { expressConfirm = callback; } };
    },
    /** A newer revision of the checkout (a total or shipping change) makes this grant stale: the page must reload for a fresh session. */
    async update(next) {
      if (typeof next !== "string" || next !== revision) throw new Error("This checkout has changed. Reload the page to continue.");
    },
    hasActions: () => mountedReady && outcome?.kind !== "pending",
    session,
    updateEmail: async (value) => { email = typeof value === "string" ? value : ""; return {}; },
    updatePhoneNumber: async () => ({}),
    updateShippingOption: async () => ({ type: "error", error: { message: "Shipping cannot change after payment details are entered. Reload the page." } }),
    async updateShippingAddress() { throw new Error("Shipping cannot change after payment details are entered. Reload the page."); },
    addressElementMounted: () => false,
    addressElementReady: () => false,
    releaseAddressElement: noop,
    /** Submits the Drop-in and waits for Adyen's completion/failure callback (or browser redirect for 3DS). */
    async confirm(extra) {
      if (destroyed || finishConfirm || outcome?.kind === "pending") return { error: { message: loadError } };
      if (extra?.expressCheckoutConfirmEvent) {
        if (authorization?.event !== extra.expressCheckoutConfirmEvent) return { error: { message: loadError } };
        const { actions } = authorization;
        authorization = null;
        outcome = null;
        return new Promise(resolve => {
          finishConfirm = resolve;
          actions.resolve();
        });
      }
      if (authorization || !dropin || !mountedReady) return { error: { message: loadError } };
      if (dropin.isValid === false) {
        dropin.submit();
        return { error: { message: "Please check your payment details and try again." } };
      }
      outcome = null;
      return new Promise(resolve => {
        finishConfirm = resolve;
        try {
          dropin.submit();
        } catch {
          finishConfirm = null;
          resolve({ error: { message: "Payment failed. Please try again." } });
        }
      });
    },
    outcome: () => outcome?.kind ?? null,
    destroy() {
      destroyed = true;
      authorization?.actions.reject();
      authorization = null;
      const resolve = finishConfirm;
      finishConfirm = null;
      resolve?.({ error: { message: loadError } });
      expressConfirm = null;
      for (const [component, slot] of wallets) {
        try { component.unmount(); } catch {}
        slot.remove();
      }
      wallets.clear();
      try { dropin?.unmount?.(); } catch { /* already gone */ }
      dropin = null;
      checkout = null;
      revision = null;
      email = "";
      mountedReady = false;
    },
  };
}
