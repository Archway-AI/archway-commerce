// The checkout page's script: the provider-agnostic shell around one payment provider's adapter. It keeps the pay button and the totals in step
// with the session, and confirms the payment through the adapter. No framework or inline script.
// The page owns Contact and Delivery unless the provider's optional address form (Stripe's Address Element) takes over shipping.
// A watchdog reports when the payment form has not mounted in 10 s.
import { createTracker, liveFigures, shippingKey } from "./analytics.js";
import { pollOrderStatus, settled } from "./order-status.js";
import { deliveryProblems, isEmail, phoneOf, problem, stripeAddress } from "./fields.js";

// The address keeps the cart's secret key (?key=) so a reload or Back reopens this checkout. It is not sent onward: checkout
// responses carry Referrer-Policy: no-referrer. Moving the key into a cookie handed off by the route is a later change.

const root = document.getElementById("checkout-root");
const { publishableKey, clientSecret, shipping, sessionId, phone: phoneSetting } = root.dataset;
root.removeAttribute("data-client-secret"); // the secret is read once, then leaves the DOM
// The provider is the one the server froze on this checkout (data-payment-provider); a page from before it names none, which is Stripe.
const providerId = root.dataset.paymentProvider || "stripe";
const needsShipping = shipping === "1";
// What the page is, for which of Stripe's figures an event may take (analytics.js liveFigures).
const pageKind = { giftCard: root.dataset.giftCard === "1", subscription: root.dataset.subscription === "1" };
// Analytics never stands in the way of paying: a tracker that cannot be made (unreadable page data) is a quiet one, and createTracker's
// functions swallow their own errors.
const { track, setEmail, update: updateFigures } = (() => {
  try {
    return createTracker(JSON.parse(root.dataset.analytics), window, document, {
      assumeConsent: root.dataset.assumeConsent === "1", consentMode: root.dataset.consentMode, collect: { url: "/checkouts/collect", sessionId },
    });
  } catch {
    return { track() {}, setEmail() {}, update() {} };
  }
})();
track("checkout_started");

const $ = (selector) => document.querySelector(selector);
const errorBox = $("#checkout-error");
const payButton = $("#pay");
const payStatus = $("#pay-status");
const methods = $("#shipping-options");

const form = $("#checkout-form");
const payLabel = payButton.querySelector(".label");
const idlePayLabel = payLabel.textContent;
const overlay = $("#pay-overlay");
const overlayText = $("#pay-overlay-text");

// Keep the ordinary policy links visible until the browser can open them in a modal.
const policyDialog = document.getElementById("policy-dialog");
const showPolicies = document.getElementById("show-policies");
if (showPolicies && typeof policyDialog?.showModal === "function") {
  policyDialog.prepend($(".policies nav"));
  showPolicies.hidden = false;
  showPolicies.addEventListener("click", () => policyDialog.showModal());
}

// Stripe's answer when this page's session has ended (expired, or replaced by a newer tab). The banner then offers the two ways on: the cart
// (the page’s Return to cart, from urls.cartUrl) and this page again, whose load starts a fresh session from the cart.
const STALE_SESSION = /checkout session is no longer active/i;
const recoveryLink = (href, text) => {
  const link = document.createElement("a");
  link.className = "recover";
  link.href = href;
  link.textContent = text;
  return link;
};
const showError = (message) => {
  errorBox.textContent = message || "";
  if (!message || !STALE_SESSION.test(message)) return;
  const cartUrl = document.querySelector(".site-header .back, #checkout-root .back")?.getAttribute?.("href");
  errorBox.append?.(" ", ...(cartUrl ? [recoveryLink(cartUrl, "Return to cart"), " "] : []), recoveryLink(location.pathname + location.search, "Start a fresh checkout"));
};

// ---- Contact and Delivery: the page's own fields (rendered by the server, src/checkout/address-format.ts) -----------------------------
const emailInput = $("#f-email");
const countrySelect = $("#f-country");
const marketingBox = $("#f-marketing");
const marketingCountries = root.dataset.marketingCountries?.split(" ");
let marketingChosen = false;
const deliveryBox = $("#delivery-fields");
const FIELD_KEYS = ["firstName", "lastName", "company", "address1", "address2", "city", "province", "postalCode", "phone"];
const fieldValue = (name) => form.elements?.[name]?.value ?? "";
const deliveryValues = () => Object.fromEntries(["country", ...FIELD_KEYS].map((key) => [key, fieldValue(key)]));
const requiredKeys = () => (deliveryBox?.dataset.required ?? "").split(" ").filter(Boolean);
const patterns = () => { const p = form.elements?.postalCode?.dataset.pattern; return p ? { postalCode: p } : {}; };
const setFieldError = (key, message) => {
  if (key === "phone") {
    phoneInvalid = Boolean(message);
    updatePay();
  }
  const slot = document.getElementById(`e-${key}`);
  if (slot) slot.textContent = message || "";
  const input = key === "email" ? emailInput : form.elements?.[key];
  input?.setAttribute?.("aria-invalid", message ? "true" : "false");
};
/** The country changed: show the new country's layout, keeping what was typed in the fields both layouts have. */
function swapLayout() {
  if (marketingBox && marketingCountries && !marketingChosen) marketingBox.checked = marketingCountries.includes(countrySelect.value);
  const key = countrySelect.selectedOptions?.[0]?.dataset.format;
  const template = key ? document.getElementById(`format-${key}`) : null;
  if (!template || deliveryBox.dataset.format === key) return;
  const kept = deliveryValues();
  deliveryBox.replaceChildren(template.content.cloneNode(true));
  deliveryBox.dataset.format = key;
  deliveryBox.dataset.required = template.dataset.required ?? "";
  for (const name of FIELD_KEYS) if (kept[name] && form.elements[name] && name !== "province") form.elements[name].value = kept[name];
}

// From Pay until the payment fails, the form is locked: its steps are inert (no typing, no second Pay), the button says what is happening, and a
// veil over the form says it too. The button stays focusable and only says aria-disabled, so a screen reader keeps its place and hears the
// label change; #pay-status is the live region that announces it. A payment that succeeds never unlocks: the next thing is the thank-you page.
let paying = false;
const setBusy = (busy, message = "Processing payment\u2026") => {
  paying = busy;
  if (!busy) updatePay();
  payButton.classList.toggle("busy", busy);
  payButton.setAttribute("aria-busy", String(busy));
  payButton.setAttribute("aria-disabled", String(busy));
  payLabel.textContent = busy ? message : idlePayLabel;
  form.setAttribute("aria-busy", String(busy));
  for (const step of document.querySelectorAll("#checkout-root .step, #checkout-root .summary")) step.inert = busy;
  overlay.hidden = !busy;
  overlayText.textContent = message;
  payStatus.textContent = busy ? message : "";
  if (busy) payButton.focus({ preventScroll: true }); // focus inside a step is lost when the step goes inert
};

// ---- the payment provider's adapter ----------------------------------------------------------------

const money = (amount) => (amount && typeof amount === "object" ? amount.amount : amount);

const LOAD_ERROR = "The secure payment form could not be loaded. Check your connection and try again.";

// The closed adapter registry: a provider this page can mount, and the one module that mounts it. A provider not listed here is refused, never
// looked up. The server may name this release's content-hashed copy of the same module (data-provider-src, from src/checkout/asset-names.ts):
// it is used only when it is exactly that provider's own hashed path on this server, so neither a setting nor the page can point it anywhere else.
const ADAPTERS = {
  paypal: { hashed: /^\/checkout-assets\/providers\/paypal\.[0-9a-f]{12}\.js$/, load: (src) => import(src) },
  braintree: { hashed: /^\/checkout-assets\/providers\/braintree\.[0-9a-f]{12}\.js$/, load: (src) => import(src) },
  nmi: { hashed: /^\/checkout-assets\/providers\/nmi\.[0-9a-f]{12}\.js$/, load: (src) => import(src) },
  authorizenet: { hashed: /^\/checkout-assets\/providers\/authorizenet\.[0-9a-f]{12}\.js$/, load: (src) => import(src) },
  stripe: { hashed: /^\/checkout-assets\/providers\/stripe\.[0-9a-f]{12}\.js$/, load: (src) => (src ? import(src) : import("./providers/stripe.js")) },
  adyen: { hashed: /^\/checkout-assets\/providers\/adyen\.[0-9a-f]{12}\.js$/, load: (src) => (src ? import(src) : import("./providers/adyen.js")) },
};
async function adapterModule() {
  // Only the Stripe build sets this compile-time flag. Bundle our adapter, leaving
  // the external SDK under its normal deadline, listeners and retry policy.
  if (import.meta.stripeOnly) {
    if (providerId !== "stripe") throw new Error(LOAD_ERROR);
    return import("./providers/stripe.js");
  }
  const entry = Object.hasOwn(ADAPTERS, providerId) ? ADAPTERS[providerId] : null;
  if (!entry) throw new Error(LOAD_ERROR);
  const src = root.dataset.providerSrc;
  if (providerId !== "stripe" && providerId !== "adyen" && !entry.hashed.test(src)) throw new Error(LOAD_ERROR);
  // A module that cannot be fetched is the same to the shopper as an SDK that cannot: the plain load message, never the loader's own words.
  return entry.load(typeof src === "string" && entry.hashed.test(src) ? src : null);
}

async function loadAdapter() {
  const module = await adapterModule().catch(() => { throw new Error(LOAD_ERROR); });
  return module.createAdapter({
    root, publishableKey, clientSecret, loadError: LOAD_ERROR,
    addressAutocomplete: needsShipping && root.dataset.addressAutocomplete === "1",
    hooks: {
      paymentReady: () => paymentReady(),
      showError,
      expressAvailable: (any) => { $("#express").hidden = !any; },
      change: (session) => onSessionChange?.(session),
      addressTyped: () => addressTyped(),
      addressChange: (event) => {
        addressComplete = !!event?.complete;
        if (addressComplete) fillFromAddressElement(event.value);
      },
      ownAddressFields: () => showOwnAddressFields(),
    },
  });
}

// The page starts with the loading note shown, Try again hidden and Pay now disabled. Only a failed load shows the button, and only the
// load is repeated: once the SDK is there, start() runs at most once (`booting` never clears), because a second start would mount the
// elements twice. A start() that throws shows the provider's own message and is recorded; the shopper has to reload for that one.
//
// The watchdog: from the first boot the payment form has MOUNT_DEADLINE_MS to report `ready`. If it does not (a blocked or stalled SDK, a
// frame that never mounts), the shopper reads a plain message with Try again and a checkout_error is recorded, once. The wait is not abandoned:
// a form that turns up late clears the message by itself. Try again reloads the page when a download or a start is still in flight, because a
// second start would mount twice, and repeats the load in place when the load had failed.
const MOUNT_DEADLINE_MS = 10_000;
const SLOW_MESSAGE = "The secure payment form is taking too long to load. Check your connection, then try again. Your details on this page are kept.";
const loadingNote = $("#stripe-loading");
const retryButton = $("#stripe-retry");
let booting = false;
let paymentIsReady = false;
let discountRefused = false;
let tipInvalid = false;
let phoneInvalid = false;
const updatePay = () => {
  if (!paying) payButton.disabled = !paymentIsReady || discountRefused || tipInvalid || phoneInvalid;
};
form.addEventListener("tipvalidation", (event) => {
  tipInvalid = event.detail;
  updatePay();
});
let watchdog;
let reported = false;
/** This page load's adapter, made once: Try again after a failed download reuses it, so nothing is mounted twice. */
let adapter = null;
const reportOnce = (reason) => { if (!reported) { reported = true; track("checkout_error", { reason }); } };
const armWatchdog = () => {
  clearTimeout(watchdog);
  watchdog = setTimeout(() => {
    if (paymentIsReady) return;
    loadingNote.hidden = true;
    retryButton.hidden = false;
    showError(SLOW_MESSAGE);
    reportOnce(adapter?.loaded() ? "payment form did not mount in 10 s" : "payment script did not load in 10 s");
  }, MOUNT_DEADLINE_MS);
};
function paymentReady() {
  paymentIsReady = true;
  clearTimeout(watchdog);
  loadingNote.hidden = true;
  retryButton.hidden = true;
  if ([SLOW_MESSAGE, LOAD_ERROR].includes(errorBox.textContent)) showError("");
  updatePay();
}
async function boot() {
  if (booting) return;
  booting = true;
  showError("");
  retryButton.hidden = true;
  loadingNote.hidden = false;
  armWatchdog();
  try {
    adapter ??= await loadAdapter();
    await adapter.ready();
  } catch (error) {
    // The adapter module or its SDK did not load: Pay now stays disabled (the submit lock never opens without a mounted form).
    clearTimeout(watchdog);
    loadingNote.hidden = true;
    retryButton.hidden = false;
    showError(error?.message || LOAD_ERROR);
    reportOnce("payment script did not load");
    booting = false;
    return;
  }
  loadingNote.hidden = true;
  try {
    await start();
  } catch (error) {
    clearTimeout(watchdog);
    showError(error?.message || "Something went wrong while loading checkout. Please reload the page.");
    track("checkout_error", { reason: error?.message || "start failed" });
  }
}
retryButton.addEventListener("click", () => {
  if (retryButton.hidden) return;
  if (booting) location.reload();
  else boot();
});
boot();

// The fields work without Stripe: the country list swaps the layout, a field is checked when the shopper leaves it, and what is typed is kept
// whatever happens to the payment form. `actions()` is null until the adapter has mounted and loaded the session's actions; the values then go to
// the Session (see commitEmail, commitDelivery).
const actions = () => (adapter?.hasActions() ? adapter : null);
/** The session's change listener, set once the payment form is mounted (start). */
let onSessionChange = null;
let addressDone = false;
let shippingSeen = "";
let submitHook = null;

// The shipping step counts as submitted once the address is complete and the session has a rate; again when the session's rate changes. The rate is
// the session's (shippingKey), never the radio drawn on the page, so the states Stripe passes through while it applies a choice count once.
function noteShipping(session = actions()?.session()) {
  const selected = addressDone ? shippingKey(session) : "";
  if (!selected || selected === shippingSeen) return;
  shippingSeen = selected;
  updateFigures(liveFigures(session, pageKind));
  track("checkout_shipping_info_submitted");
}


// ---- Contact and Delivery: this page's own fields, handed to the Session -----------------------

const committed = { email: "", address: "", phone: null };
/** The address the session last refused (its answer, not a failed call) and why: the same address is not sent again until the shopper changes it. */
let refusedAddress = null;
const guard = async (call) => {
  try {
    const result = await call();
    return result?.type === "error" ? result.error?.message || "Stripe could not use that value." : "";
  } catch (error) {
    return error?.message || "Stripe could not use that value.";
  }
};
async function commitEmail(show = false) {
  if (!actions()) return false;
  const value = (emailInput?.value ?? "").trim();
  const message = problem("email", value);
  if (show || message === "") setFieldError("email", message);
  if (message) return false;
  if (value === committed.email) return true;
  const failure = await guard(() => actions().updateEmail(value));
  if (failure) { setFieldError("email", failure); return false; }
  if (adapter.resetEmail && (value !== emailInput.value.trim() || value !== adapter.session().email)) return false;
  committed.email = value;
  setFieldError("email", "");
  return true;
}
async function commitDelivery() {
  if (!needsShipping) return true;
  if (!actions()) return false;
  const values = deliveryValues();
  if (Object.keys(deliveryProblems(values, requiredKeys(), patterns())).length) return false;
  const address = stripeAddress(values);
  const signature = JSON.stringify(address);
  if (adapter.addressElementMounted() && !adapter.addressElementReady()) showOwnAddressFields();
  // Never updateShippingAddress while the provider's address form is mounted: it owns the address then (providers/stripe.js).
  if (!adapter.addressElementMounted() && signature !== committed.address) {
    if (refusedAddress?.signature === signature) {
      // Still the address the session refused: the fields and the message stay in view, and the session is not asked again.
      showOwnAddressFields();
      if (errorBox.textContent !== refusedAddress.message) showError(refusedAddress.message);
      form.elements?.address1?.focus?.();
      return false;
    }
    let refused = false;
    const failure = await guard(async () => {
      const result = await actions().updateShippingAddress(address);
      refused = result?.type === "error";
      return result;
    });
    if (failure) {
      refusedAddress = refused ? { signature, message: failure } : null;
      showError(failure);
      showOwnAddressFields(); // the address the session refused is the shopper's to see and fix
      return false;
    }
    refusedAddress = null;
  }
  if (signature !== committed.address) {
    committed.address = signature;
    // The Session has the address now, so its tax is no longer an estimate.
    const taxLabel = $('[data-label="tax"]');
    if (taxLabel) taxLabel.textContent = "Taxes";
    if (!addressDone) { addressDone = true; track("checkout_address_info_submitted"); }
    noteShipping();
  }
  // Settings > Checkout: REQUIRED hands the phone to the Session, which collects it; OPTIONAL keeps it on this server (Stripe cannot make its own
  // collection optional, and a session that does not collect refuses updatePhoneNumber); DONT_INCLUDE renders no phone field.
  const phone = phoneOf(values);
  if (phone !== committed.phone && phoneSetting !== "DONT_INCLUDE") {
    if (phoneSetting === "OPTIONAL") savePhone(phone);
    else {
      const failure = await guard(() => actions().updatePhoneNumber(phone));
      if (failure) { setFieldError("phone", failure); return false; }
    }
    committed.phone = phone;
  }
  return true;
}
const showDeliveryProblems = () => {
  if (!needsShipping) return {};
  const found = deliveryProblems(deliveryValues(), requiredKeys(), patterns());
  for (const key of ["country", ...FIELD_KEYS]) if (form.elements[key]) setFieldError(key, found[key] ?? "");
  return found;
};
const focusFirstProblem = () => {
  const first = document.querySelector('#checkout-form [aria-invalid="true"]');
  first?.focus?.();
};
if (form.addEventListener) {
  form.addEventListener("input", event => {
    if (phoneInvalid && event.target.name === "phone" && !problem("phone", event.target.value, { required: requiredKeys().includes("phone") })) {
      setFieldError("phone", "");
    }
    if (event.target === emailInput && adapter?.resetEmail) {
      committed.email = "";
      adapter.resetEmail();
    }
  });
  form.addEventListener("change", async (event) => {
    const target = event.target;
    // A subscription's rate is priced into its Stripe session when the session starts, so a pick loads the link again with it (the key stays).
    if (target?.name === "shipping-method" && root.dataset.subscription === "1") {
      if (paying) return;
      saveFields();
      const params = new URLSearchParams(location.search);
      params.set("shipping_rate", target.value);
      location.search = `?${params}`;
      return;
    }
    // Each shipment's rate is picked on this page and priced into the session when it starts (SHIP-14, split shipping): a pick loads the link
    // again with every shipment's pick (the key stays).
    if (target?.dataset?.group) {
      if (paying) return;
      saveFields();
      const params = new URLSearchParams(location.search);
      const picks = [...form.querySelectorAll("input[data-group]:checked")].map((input) => `${encodeURIComponent(input.dataset.group)}:${encodeURIComponent(input.value)}`);
      params.set("shipping_rates", picks.join(","));
      location.search = `?${params}`;
      return;
    }
    if (target === countrySelect) swapLayout();
    saveFields();
    if (target === marketingBox) return saveMarketing();
    if (target === emailInput) { await commitEmail(); return; }
    if (target === countrySelect || target?.closest?.("#delivery-fields, .field-phone")) await commitDelivery();
  });
  // A field is checked when the shopper leaves it, never while they type.
  form.addEventListener("focusout", (event) => {
    const target = event.target;
    if (target === emailInput) return void setFieldError("email", problem("email", emailInput.value));
    const key = target?.name;
    if (target?.closest?.("#delivery-fields, .field-phone") && FIELD_KEYS.includes(key)) {
      setFieldError(key, problem(key, target.value, { required: requiredKeys().includes(key), pattern: patterns()[key] }));
    }
  });
}


// What the shopper typed survives the reload that Try again or a discount code needs (a payment form that never mounted cannot be started a second
// time in place). It is kept for this tab only (sessionStorage), under this checkout's token, and removed once the payment is made. Only what the
// shopper typed over the page's own value is kept, so it wins on the reload; a value the server put in the field (the cart's own email or
// address) that the shopper left alone is not saved, and stays.
const SAVE_KEY = `archway-checkout:${location.pathname.split("/").pop()}`;
const SAVED_NAMES = ["email", "country", ...FIELD_KEYS];
const pageValue = (field) => field?.defaultValue ?? [...(field?.options ?? [])].find((o) => o.defaultSelected)?.value ?? "";
const originalDefaults = Object.fromEntries(SAVED_NAMES.map((name) => [name, pageValue(form.elements?.[name])]));
function saveFields() {
  try {
    const saved = {};
    const countryChanged = fieldValue("country") !== originalDefaults.country;
    for (const name of SAVED_NAMES) {
      const field = form.elements?.[name];
      if (field && (field.value !== originalDefaults[name] || (name === "province" && countryChanged))) saved[name] = field.value;
    }
    sessionStorage.setItem(SAVE_KEY, JSON.stringify(saved));
  } catch { /* storage can be off or full: the page works without it */ }
}
function forgetFields() {
  try { sessionStorage.removeItem(SAVE_KEY); } catch { /* as above */ }
}
function restoreFields() {
  let saved;
  try { saved = JSON.parse(sessionStorage.getItem(SAVE_KEY) ?? "null"); } catch { return; }
  if (!saved || typeof saved !== "object") return;
  if (countrySelect && typeof saved.country === "string" && countrySelect.value !== saved.country) { countrySelect.value = saved.country; swapLayout(); }
  for (const name of SAVED_NAMES) {
    const field = form.elements?.[name];
    if (field && name !== "country" && typeof saved[name] === "string") field.value = saved[name];
  }
}
restoreFields();
form.addEventListener("input", saveFields);

// Save explicit choices in order. Leave untouched defaults to the server, which knows the final delivery country.
let marketingSaved = Promise.resolve(true);
function saveMarketing() {
  if (!marketingBox || !sessionId) return;
  const token = location.pathname.split("/").pop();
  marketingChosen = true;
  const acceptsMarketing = marketingBox.checked;
  marketingSaved = marketingSaved.then(() => fetch(`/checkouts/cn/${token}`, {
    method: "POST", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId, acceptsMarketing }),
  })).then((response) => response?.ok, () => false);
}
// An optional phone, kept on the checkout the same way (src/checkout/consent.ts setPagePhone); the order takes it from there. Pay waits for it too.
let phoneSaved = Promise.resolve();
function savePhone(phone) {
  if (!sessionId) return;
  const token = location.pathname.split("/").pop();
  phoneSaved = fetch(`/checkouts/cn/${token}`, {
    method: "POST", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId, phone }),
  }).then(() => {}, () => {});
}

// The discount code box of the order summary (src/checkout/discount.ts). The server changes the cart's codes; this page then loads again, which
// ends this Stripe session and starts one priced from the cart. What the shopper typed is saved first, so the reload puts it back.
const discountForm = $("#discount-form");
const discountInput = $("#f-discount");
const discountError = $("#e-discount");
const DISCOUNT_FAILED = "Your discount could not be changed. Please try again.";
let discountBusy = false;
const discountApply = $("#discount-apply");
function updateDiscountButton() {
  if (discountApply) discountApply.disabled = discountBusy || !discountInput?.value?.trim();
}
discountForm?.addEventListener?.("input", () => {
  if (discountRefused) {
    discountRefused = false;
    discountError.textContent = "";
    discountInput.removeAttribute?.("aria-invalid");
    updatePay();
  }
  updateDiscountButton();
});
updateDiscountButton();
async function changeDiscount(code, remove) {
  const key = new URLSearchParams(location.search).get("key");
  if (paying || discountBusy || !sessionId || !key || !code.trim()) return;
  discountBusy = true;
  updateDiscountButton();
  discountError.textContent = "";
  discountInput.removeAttribute?.("aria-invalid");
  const token = location.pathname.split("/").pop();
  try {
    const response = await fetch(`/checkouts/cn/${token}/discount`, {
      method: "POST", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key, sessionId, code, remove }),
    });
    if (response.ok) {
      saveFields();
      location.reload();
      return;
    }
    const body = response.status === 422 ? await response.json().catch(() => null) : null;
    discountError.textContent = typeof body?.error === "string" ? body.error : DISCOUNT_FAILED;
  } catch {
    discountError.textContent = DISCOUNT_FAILED;
  }
  discountBusy = false;
  updateDiscountButton();
  if (!remove) {
    discountRefused = true;
    updatePay();
    discountInput.setAttribute("aria-invalid", "true");
    discountInput.focus();
  }
}
discountForm?.addEventListener?.("submit", (event) => {
  event.preventDefault();
  changeDiscount(discountInput?.value ?? "", false);
});
discountForm?.addEventListener?.("click", (event) => {
  const code = event.target?.dataset?.removeCode;
  if (code) changeDiscount(code, true);
});

const storeCreditToggle = $("#store-credit-toggle");
const storeCreditError = $("#e-store-credit");
storeCreditToggle?.addEventListener?.("click", async () => {
  const key = new URLSearchParams(location.search).get("key");
  if (paying || discountBusy || !sessionId || !key) return;
  discountBusy = true;
  storeCreditToggle.disabled = true;
  if (storeCreditError) storeCreditError.textContent = "";
  const token = location.pathname.split("/").pop();
  const apply = storeCreditToggle.dataset.apply === "1";
  try {
    const response = await fetch(`/checkouts/cn/${token}/store-credit`, {
      method: "POST", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key, sessionId, apply }),
    });
    if (response.ok) {
      saveFields();
      location.reload();
      return;
    }
    const body = response.status === 422 ? await response.json().catch(() => null) : null;
    if (storeCreditError) storeCreditError.textContent = typeof body?.error === "string" ? body.error : "Store credit could not be updated. Please try again.";
  } catch {
    if (storeCreditError) storeCreditError.textContent = "Store credit could not be updated. Please try again.";
  }
  discountBusy = false;
  storeCreditToggle.disabled = false;
});

// Like a discount, a new line invalidates the quoted amount. Do not allow Pay or
// wallet confirm until the replacement checkout has repriced the entire cart.
for (const button of document.querySelectorAll("[data-offer]")) {
  button.addEventListener("click", async () => {
    const key = new URLSearchParams(location.search).get("key");
    if (paying || discountBusy || !sessionId || !key) return;
    discountBusy = true;
    updateDiscountButton();
    button.disabled = true;
    const status = button.closest("[data-checkout-block]").querySelector('[role="status"]');
    status.textContent = "Updating order…";
    try {
      const response = await fetch("/checkouts/blocks", {
        method: "POST", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ proof: button.dataset.offer, sessionId, token: location.pathname.split("/").pop(), key }),
      });
      if (response.ok) {
        saveFields();
        location.reload();
        return;
      }
    } catch { /* The cart may have changed. Reload before another attempt. */ }
    // A lost response may mean the cart changed. Never submit the old payment after an ambiguous add.
    status.textContent = "Refresh checkout to see the current order and availability. ";
    const refresh = document.createElement("button");
    refresh.type = "button";
    refresh.textContent = "Refresh checkout";
    refresh.addEventListener("click", () => { saveFields(); location.reload(); });
    status.append(refresh);
    payButton.setAttribute("aria-disabled", "true");
  });
}

// Pay checks this page's own fields first and says what is missing, in the field. Only then does it ask Stripe whether the session can be paid.
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (paying || discountBusy || discountRefused || tipInvalid || phoneInvalid || !actions()) return;
  const emailOk = await commitEmail(true);
  const problems = showDeliveryProblems();
  if (Object.keys(problems).some((key) => key !== "phone" && key !== "company")) showOwnAddressFields(); // the shopper must see what to fix
  if (!emailOk || Object.keys(problems).length) return focusFirstProblem();
  // The hidden fields hold the element's last complete address. One the shopper has started replacing and not finished is not the one to pay
  // with: show the fields, with the address they hold, and ask.
  if (adapter?.addressElementReady() && !addressComplete) {
    showOwnAddressFields();
    showError(UNFINISHED_ADDRESS);
    return;
  }
  if (!(await commitDelivery())) return;
  await phoneSaved;
  submitHook?.();
});

// The provider's address form (Stripe's Address Element) is the adapter's: it mounts it, owns shipping while it is mounted, and guards
// updateShippingAddress (providers/stripe.js). The page decides when the shopper's own fields take over, and from then on they own shipping for
// the rest of this checkout.
function showOwnAddressFields() {
  if (adapter?.addressElementMounted()) committed.address = ""; // A mirrored value still needs its first native update.
  if (adapter) return void adapter.releaseAddressElement();
  const slot = $("#address-element");
  if (slot) slot.hidden = true;
  delete root.dataset.addressElement;
}
const ADDRESS_KEYS = ["firstName", "lastName", "address1", "address2", "city", "province", "postalCode"];
const addressTyped = () => ADDRESS_KEYS.some((key) => String(form.elements?.[key]?.value ?? "").trim() !== "");
const UNFINISHED_ADDRESS = "Finish the delivery address you started, or check the address below.";
/** Whether the element's last change was a complete address. */
let addressComplete = false;
/** A complete address from the element, into the page's fields. A country the list does not offer changes nothing (the checkout does not ship there) and shows the fields again, with their own country list. */
function fillFromAddressElement(value) {
  const address = value?.address;
  if (!address || !countrySelect) return showOwnAddressFields();
  const country = String(address.country ?? "").toUpperCase();
  if (!Array.from(countrySelect.options ?? [], (option) => option.value).includes(country)) return showOwnAddressFields();
  if (countrySelect.value !== country) { countrySelect.value = country; swapLayout(); }
  const [first = "", ...rest] = String(value.name ?? "").trim().split(/\s+/);
  const values = {
    firstName: value.firstName ?? first, lastName: value.lastName ?? rest.join(" "),
    address1: address.line1, address2: address.line2, city: address.city, province: address.state, postalCode: address.postal_code,
  };
  for (const [name, text] of Object.entries(values)) {
    const field = form.elements?.[name];
    if (field) field.value = typeof text === "string" ? text : ""; // a part the new address lacks does not keep the old one's
  }
  saveFields();
  // A part the shop requires that the element did not give (a last name, from a name of one word) is the shopper's to fill in, in the fields.
  const missing = Object.keys(deliveryProblems(deliveryValues(), requiredKeys(), patterns())).some((key) => key !== "phone" && key !== "company");
  if (missing) return showOwnAddressFields();
  commitDelivery();
}

async function start() {
  const mounted = await adapter.mount();
  let emailSeen = "";
  // What the cart already knows (its email and delivery address) is in the fields from the first paint: tell the Session now.
  if (isEmail(emailInput?.value)) commitEmail();
  commitDelivery();

  const sync = (session) => {
    updateFigures(liveFigures(session, pageKind)); // later events carry what the session costs now, where that is the order's cost
    if (session.email && session.email !== emailSeen) {
      emailSeen = session.email;
      setEmail(emailSeen);
      track("checkout_contact_info_submitted");
    }
    // Reading the total is also what Stripe requires before confirm, so the page shows exactly what will be charged.
    const total = money(session.total?.total);
    if (total) for (const node of document.querySelectorAll("[data-total]")) node.textContent = total;
    // A gift card session and a subscription charge shipping as a line: Stripe has no shipping rate or methods for them, and the server's row stands.
    const shippingIsLine = root.dataset.giftCard === "1" || root.dataset.subscription === "1";
    const selectedRate = session.shipping?.shippingOption ?? session.shippingOption;
    const shippingAmount = selectedRate?.amount?.minorUnitsAmount === 0 && session.total?.shippingRate?.minorUnitsAmount === 0 ? "Free" : money(session.total?.shippingRate);
    if (!shippingIsLine && shippingAmount) $('[data-row="shipping"]').textContent = shippingAmount;
    const taxAmount = money(session.total?.taxExclusive);
    if (root.dataset.giftCard !== "1" && taxAmount) $('[data-row="tax"]').textContent = taxAmount;
    if (needsShipping && !shippingIsLine) {
      renderMethods(session);
      noteShipping(session);
    }
    updatePay();
  };

  const renderMethods = (session) => {
    const options = session.shippingOptions || [];
    if (!options.length || !methods) return;
    const selected = session.shipping?.shippingOption?.id ?? session.shippingOption?.id ?? options[0].id;
    methods.replaceChildren(...options.map((option) => {
      const label = document.createElement("label");
      label.className = "method";
      const input = document.createElement("input");
      input.type = "radio";
      input.name = "shipping-method";
      input.value = option.id;
      input.checked = option.id === selected;
      input.addEventListener("change", async () => {
        const result = await actions().updateShippingOption(option.id);
        if (result?.type === "error") showError(result.error.message);
        else noteShipping();
      });
      const name = document.createElement("span");
      name.className = "method-name";
      name.textContent = option.displayName;
      const price = document.createElement("span");
      price.className = "method-price";
      price.textContent = option.amount?.minorUnitsAmount === 0 ? "Free" : money(option.amount) ?? "Not known";
      label.append(input, name, price);
      return label;
    }));
  };

  onSessionChange = (session) => { showError(""); sync(session); };
  sync(adapter.session());

  // The payment failed or was refused: unlock the form first (an inert field cannot take focus), then say why.
  const fail = (message) => {
    setBusy(false);
    showError(message);
    errorBox.focus?.();
    sync(adapter.session());
  };

  // With the session id this page shows the way on by itself, so the adapter confirms in place where the method allows (Stripe: `redirect:
  // "if_required"`); without it the provider's own redirect stands.
  const confirm = async (extra) => {
    if (paying || discountBusy || discountRefused || tipInvalid || phoneInvalid) return;
    showError("");
    if (adapter.session().canConfirm) track("payment_info_submitted"); // an incomplete form is answered by the provider, not counted as a submission
    setBusy(true);
    try {
      // A wallet can deliver to a different country without changing the visible box. Pin an unchecked
      // default before paying. A checked default stays conditional on the final country and shop settings.
      if (extra?.expressCheckoutConfirmEvent && marketingCountries && !marketingChosen && marketingBox && !marketingBox.checked) {
        saveMarketing();
      }
      // Both Pay and express wallets must wait for a decline. Never let a failed save turn a no into a yes.
      if (!(await marketingSaved) && !marketingBox.checked) {
        saveMarketing();
        if (!(await marketingSaved)) return fail("We couldn't save your email preference. Please try again.");
      }
      if (root.dataset.ddp === "1" && (providerId === "stripe" || providerId === "adyen")) {
        const params = new URLSearchParams(location.search);
        const proof = params.has("h") ? { h: params.get("h") } : { key: params.get("key") };
        const token = location.pathname.split("/").pop();
        const ready = await fetch(`/checkouts/cn/${token}/confirm`, {
          method: "POST", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...proof, sessionId }),
        });
        if (!ready.ok || (await ready.json()).state !== "ready") return fail("Duties could not be confirmed. This checkout session is no longer active.");
      }
      const result = await adapter.confirm(extra, { inPlace: Boolean(sessionId) });
      const error = result?.error ?? (result?.type === "error" ? result.error : null);
      if (error) return fail(error.message);
      if (sessionId) await showOrder();
    } catch (error) {
      fail(error?.message || "We could not confirm your payment. Check your payment status before trying again.");
    }
  };

  // The payment is made. The order comes from Stripe's webhook a moment later: wait for it here, with the form locked, so the next page shown
  // is the thank-you page itself. A bank that is still confirming, or a slow webhook, ends the wait; the thank-you page tells what is known.
  async function showOrder() {
    setBusy(true, providerId === "stripe" ? "Payment received. Preparing your order\u2026" : "Confirming your payment\u2026");
    forgetFields();
    const receipt = adapter.handle || sessionId;
    await pollOrderStatus(receipt, { stop: (state) => settled(state) || state === "processing", deadlineMs: 20_000 });
    const successUrl = root.dataset.successUrl;
    if (successUrl && /^https?:\/\//i.test(successUrl)) {
      location.assign(successUrl);
      return;
    }
    location.assign(`/orders/thanks?${adapter.handle ? "checkout_handle" : "session_id"}=${encodeURIComponent(receipt)}`);
  }

  // A page restored from the browser's back-forward cache (Back from a bank's page) comes back as it was left: locked. Unlock it.
  window.addEventListener("pageshow", (event) => {
    if (event.persisted && paying) { setBusy(false); sync(adapter.session()); }
  });

  // Pay: the page's own fields are checked first (see the handler above start()); only then is the provider asked.
  // The provider answers an incomplete payment form itself: it marks the fields in its own frame and returns the message shown by fail().
  submitHook = () => confirm();
  mounted.onExpressConfirm((extra) => confirm(extra));
}
