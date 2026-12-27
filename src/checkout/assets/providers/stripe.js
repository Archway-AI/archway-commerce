// The checkout page's Stripe adapter: everything on the page that speaks Stripe.js. checkout.js (the provider-agnostic shell) loads this module
// from its closed adapter registry, never from a URL a setting or the page could name, and drives it through the adapter contract below. The
// shell keeps the page's own fields, totals, shipping rates, discounts, blocks, consent, analytics, the watchdog, Try again, the submit lock, the
// error banner and order status polling. This module keeps:
//   - stripeReady: the Stripe.js script, inserted after its deadline and its load and error listeners exist, tried twice;
//   - start (mount): initCheckoutElementsSdk, the Express Checkout Element, the Payment Element and the optional Address Element;
//   - the Address Element's ownership of shipping, and its guard: never call updateShippingAddress while the Address Element is mounted;
//   - confirm, with `redirect: "if_required"`.
// No tenant data lives here: the publishable key and the client secret come from the page, read once by the shell and handed over.
//
// Adapter contract (the same for every provider module beside this one):
//   createAdapter({ root, publishableKey, clientSecret, loadError, addressAutocomplete, hooks }) → adapter
//   adapter.ready()                         resolves once the provider SDK is there; rejects with `loadError` when it cannot be loaded
//   adapter.loaded()                        whether the SDK is there now (the watchdog's report says which part stalled)
//   adapter.mount()                         mounts the payment form; resolves once the session's actions are loaded; throws on a start error
//   adapter.session()                       the session as the shell reads it: email, total.{total,shippingRate,taxExclusive}, shippingOptions,
//                                           shipping.shippingOption, canConfirm
//   adapter.updateEmail/updatePhoneNumber/updateShippingOption/updateShippingAddress(value)   the provider's answer ({ type: "error" } or not)
//   adapter.confirm(extra)                  the provider's confirm result
//   adapter.addressElementMounted()/addressElementReady()/releaseAddressElement()
//   adapter.destroy()                       unmounts everything it mounted; a remount starts from a fresh adapter
// hooks: paymentReady(), expressAvailable(any), change(session), addressTyped() → boolean, addressChange(event), ownAddressFields()

// The script URL is the one Stripe's docs give for Checkout Sessions with Elements (initCheckoutElementsSdk), e.g.
// https://docs.stripe.com/checkout/quickstart: "endive" is the current release train. Stripe says to load Stripe.js from js.stripe.com
// and never bundle or self-host it. Inserting the script tag from code is how Stripe's own loader (@stripe/stripe-js `loadStripe`)
// does it, and the page's Content-Security-Policy allows script-src https://js.stripe.com, so no inline script is needed.
const STRIPE_JS = "https://js.stripe.com/endive/stripe.js";
const FAKE_STRIPE_JS = "/checkout-assets/fake-stripe.js";
// Stripe's own loader has no short deadline, so neither does this one: a slow connection gets 20 s per attempt, and two attempts.
const STRIPE_TIMEOUT_MS = 20_000;
const STRIPE_ATTEMPTS = 2;

const DEFAULT_APPEARANCE = {
  theme: "stripe",
  variables: {
    colorPrimary: "#1d4b3c",
    colorText: "#1b1f1d",
    colorDanger: "#b3261e",
    fontFamily: "system-ui, -apple-system, 'Segoe UI', sans-serif",
    borderRadius: "8px",
    spacingUnit: "4px",
  },
};

const noop = () => {};

/**
 * Whether the Express Checkout Element has a button to show. Stripe's availablepaymentmethodschange event names each wallet in `paymentMethods`
 * as { available: boolean } (https://docs.stripe.com/js/custom_checkout/express_checkout_element/available_payment_methods_change_event), and
 * sends undefined when no button renders; the Elements `ready` event's `availablePaymentMethods` names each with a plain boolean. Every wallet
 * unavailable is no button: the row and its "or pay another way" divider stay hidden rather than show an empty box.
 */
// A wallet named as an object without `available: false` (even `{}`) counts as available. Failing open is deliberate: hiding a live wallet
// costs sales, while showing the row with no button is benign.
const walletAvailable = (value) => value !== null && typeof value === "object" ? value.available !== false : Boolean(value);
const anyWallet = (methods) => methods !== null && typeof methods === "object" ? Object.values(methods).some(walletAvailable) : Boolean(methods);

/** The Stripe adapter of one page load. Module state is kept per adapter, never at module level: a page that remounts makes a fresh one. */
export function createAdapter({ root, publishableKey, clientSecret, loadError, addressAutocomplete = false, hooks = {} }) {
  const on = {
    paymentReady: hooks.paymentReady ?? noop, expressAvailable: hooks.expressAvailable ?? noop, change: hooks.change ?? noop,
    addressTyped: hooks.addressTyped ?? (() => false), addressChange: hooks.addressChange ?? noop, ownAddressFields: hooks.ownAddressFields ?? noop,
  };
  // Only the load test's own shim may stand in for Stripe.js, and only by its one fixed path: nothing else the page says is a script URL.
  const scriptSrc = root.dataset.stripeSrc === FAKE_STRIPE_JS ? FAKE_STRIPE_JS : STRIPE_JS;
  let actions = null;
  let mounted = [];

  /**
   * Resolves once `window.Stripe` exists. Each attempt is a fresh script tag with `timeoutMs` to finish; an attempt that fails, finishes
   * without defining `Stripe`, or is too slow has its tag removed and hands over to the next one. The promise rejects when the last attempt
   * fails. A script that finishes late, after the next attempt began, still counts: whichever defines `Stripe` first resolves it, once.
   * Order matters: the deadline and both listeners come first and the script goes into the page last, so no event or stall can
   * happen before they are there, and the deadline measures the download itself.
   */
  function ready(timeoutMs = STRIPE_TIMEOUT_MS, attempts = STRIPE_ATTEMPTS) {
    return new Promise((resolve, reject) => {
      if (typeof window.Stripe === "function") return resolve();
      let done = false;
      const attempt = (left) => {
        const script = document.createElement("script");
        let over = false;
        const lose = () => {
          if (over || done) return;
          over = true;
          clearTimeout(timer);
          script.remove();
          if (left > 1) attempt(left - 1);
          else reject(new Error(loadError));
        };
        const timer = setTimeout(lose, timeoutMs);
        script.addEventListener("load", () => {
          if (typeof window.Stripe !== "function") return lose();
          clearTimeout(timer);
          done = true;
          resolve();
        }, { once: true });
        script.addEventListener("error", lose, { once: true });
        script.src = scriptSrc;
        document.head.appendChild(script);
      };
      attempt(attempts);
    });
  }

  // ---- the Address Element: it owns shipping while it is mounted -----------------------------------------------------------------------
  // Stripe rejects confirm if updateShippingAddress was ever called while an Address Element is still mounted.
  // Once the native form takes over, it owns shipping for the rest of this checkout.
  let addressElement = null;
  let addressElementMounted = false;
  let shippingAddressUpdatedViaAction = false;
  function releaseAddressElement() {
    try { addressElement?.unmount?.(); } catch { /* A failed frame may already be gone. */ }
    addressElement = null;
    addressElementMounted = false;
    const slot = document.querySelector("#address-element");
    if (slot) slot.hidden = true;
    delete root.dataset.addressElement;
  }
  function mountAddressElement(checkout) {
    const slot = document.querySelector("#address-element");
    if (!slot || !addressAutocomplete) return;
    if (on.addressTyped() || typeof checkout.createShippingAddressElement !== "function") return on.ownAddressFields();
    try {
      const element = checkout.createShippingAddressElement();
      addressElement = element;
      element.mount("#address-element");
      addressElementMounted = true;
      const useElement = () => {
        if (addressElement !== element) return false;
        if (root.dataset.addressElement === "ready") return true;
        if (on.addressTyped()) { on.ownAddressFields(); return false; } // The shopper started typing while the frame loaded.
        root.dataset.addressElement = "ready";
        return true;
      };
      element.on("ready", useElement);
      element.on("change", (event) => { if (useElement()) on.addressChange(event); });
      element.on("loaderror", () => on.ownAddressFields());
      mounted.push(element);
    } catch {
      on.ownAddressFields();
    }
  }

  async function mount() {
    const { stripeAccount } = root.dataset;
    const stripe = stripeAccount ? window.Stripe(publishableKey, { stripeAccount }) : window.Stripe(publishableKey);
    const checkout = stripe.initCheckoutElementsSdk({
      clientSecret,
      elementsOptions: { appearance: root.dataset.stripeAppearance ? JSON.parse(root.dataset.stripeAppearance) : DEFAULT_APPEARANCE },
    });

    const order = root.dataset.expressWallets?.split(",").filter(key => ["apple_pay", "google_pay", "link"].includes(key));
    const hidden = {};
    if (order) {
      if (!order.includes("apple_pay")) hidden.applePay = "never";
      if (!order.includes("google_pay")) hidden.googlePay = "never";
      if (!order.includes("link")) hidden.link = "never";
    }
    const express = checkout.createExpressCheckoutElement({
      buttonHeight: 48, layout: { maxColumns: 2, overflow: "auto" },
      ...(order && { paymentMethods: hidden }), ...(order?.length && { paymentMethodOrder: order }),
    });
    express.mount("#express-element");
    mounted.push(express);
    // Stripe has named this event's payload both ways; either one that is there decides whether the express row shows.
    express.on("availablepaymentmethodschange", ({ availablePaymentMethods, paymentMethods }) => {
      on.expressAvailable(anyWallet(availablePaymentMethods) || anyWallet(paymentMethods));
    });

    // Contact is this page's own email field, so the payment form does not ask for the email again (Link's "Save my information" box, which also
    // wants a mobile number before it lets the payment through). Link stays available as a button in the express row.
    const payment = checkout.createPaymentElement({ wallets: { ...hidden, link: "never" } });
    payment.mount("#payment-element");
    mounted.push(payment);
    payment.on?.("ready", () => on.paymentReady());
    mountAddressElement(checkout);

    const loaded = await checkout.loadActions();
    if (loaded.type === "error") throw new Error(loaded.error.message);
    actions = loaded.actions;
    checkout.on("change", (session) => on.change(session));
    return { express };
  }

  return {
    provider: "stripe",
    loaded: () => typeof window.Stripe === "function",
    ready,
    async mount() {
      const { express } = await mount();
      return {
        /** An express wallet's confirm event, handed to the shell, which runs the same confirm as Pay. */
        onExpressConfirm: (fn) => express.on("confirm", (event) => fn({ expressCheckoutConfirmEvent: event })),
      };
    },
    hasActions: () => actions !== null,
    session: () => actions.getSession(),
    updateEmail: (value) => actions.updateEmail(value),
    updatePhoneNumber: (value) => actions.updatePhoneNumber(value),
    updateShippingOption: (id) => actions.updateShippingOption(id),
    /** Never while the Address Element is mounted: the element owns the address then, and Stripe refuses confirm after both. */
    async updateShippingAddress(address) {
      if (addressElementMounted) throw new Error("The address form owns the delivery address.");
      shippingAddressUpdatedViaAction = true;
      return actions.updateShippingAddress(address);
    },
    addressElementMounted: () => addressElementMounted,
    addressElementReady: () => root.dataset.addressElement === "ready",
    releaseAddressElement,
    // Stripe's own default is to always send the browser to the session's return_url, which would show the "confirming your payment" page even for
    // a card. `redirect: "if_required"` (https://docs.stripe.com/js/custom_checkout/confirm, `redirect`) sends it there only for a payment method
    // that needs a bank or wallet page; a card payment that needs no 3-D Secure step comes back here instead, with the form still locked.
    // Without the session id the page cannot show the way on by itself, so it keeps Stripe's default.
    async confirm(extra, { inPlace }) {
      if (shippingAddressUpdatedViaAction && addressElementMounted) releaseAddressElement();
      return actions.confirm({ ...extra, ...(inPlace ? { redirect: "if_required" } : {}) });
    },
    destroy() {
      for (const element of mounted.splice(0)) { try { element.unmount?.(); } catch { /* already gone */ } }
      addressElement = null;
      addressElementMounted = false;
      actions = null;
    },
  };
}
