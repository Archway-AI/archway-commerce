// All Braintree components must run the same version. Only the SDK owns card inputs.
const SDK = "https://js.braintreegateway.com/web/3.147.0/js/";
const MODULES = { client: "client", card: "hosted-fields", paypal: "paypal-checkout", venmo: "venmo", fastlane: "fastlane", dataCollector: "data-collector" };
const STALE = "This checkout session is no longer active. Reload checkout.";
const FAILURE = "Payment could not be confirmed. Check your order status before trying again.";

function loadScript(name, nonce) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SDK + MODULES[name] + ".min.js";
    if (nonce) {
      script.nonce = nonce;
      script.setAttribute("data-csp-nonce", nonce);
    }
    const timer = setTimeout(() => { script.remove(); reject(); }, 20_000);
    script.onload = () => { clearTimeout(timer); resolve(); };
    script.onerror = () => { clearTimeout(timer); script.remove(); reject(); };
    document.head.appendChild(script);
  });
}

function venmoOptions(grant) {
  const venmo = grant?.venmo ?? {};
  return {
    paymentMethodUsage: venmo.usage === "multi_use" ? "multi_use" : "single_use",
    ...(typeof venmo.totalAmount === "string" && /^\d{1,10}\.\d{2}$/.test(venmo.totalAmount) ? { totalAmount: venmo.totalAmount } : {}),
    ...(typeof venmo.profileId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(venmo.profileId) ? { profileId: venmo.profileId } : {}),
  };
}

function venmoUsername(payload) {
  const name = payload?.details?.username;
  if (typeof name !== "string") return;
  const bare = name.trim().replace(/^@/, "");
  return /^[A-Za-z0-9_-]{1,64}$/.test(bare) ? bare : undefined;
}

function release(component) {
  Promise.resolve().then(() => (component.teardown ?? component.close ?? component.destroy)?.call(component)).catch(() => {});
}

async function createCollector(sdk, client) {
  const pending = Promise.resolve(sdk.dataCollector.create({ client, paypal: true }));
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      pending.then(release, () => {});
      reject();
    }, 5_000);
  });
  try { return await Promise.race([pending, timeout]); }
  finally { clearTimeout(timer); }
}

function billingFields(guest, initial) {
  const title = document.createElement("h3");
  title.textContent = "Billing address";
  guest.append(title);
  const inputs = {};
  for (const [key, label, autocomplete] of [
    ["cardholderName", "Name on card", "cc-name"],
    ["streetAddress", "Street address", "address-line1"], ["extendedAddress", "Apartment or suite (optional)", "address-line2"],
    ["locality", "City", "address-level2"], ["region", "State or province", "address-level1"],
    ["postalCode", "Postal code", "postal-code"], ["countryCodeAlpha2", "Country code (two letters)", "country"],
  ]) {
    const field = document.createElement("label");
    field.className = "field";
    field.textContent = label;
    const input = document.createElement("input");
    input.autocomplete = "billing " + autocomplete;
    input.value = initial?.[key] ?? "";
    field.append(input);
    guest.append(field);
    inputs[key] = input;
  }
  return () => Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, input.value.trim()]));
}

function fastlaneProfile({ identity, profile }, guest, controls, form, check) {
  let lookupSeq = 0, memberToken, pending, selectors, cancelLookup;
  const populated = new Map();
  const clear = () => {
    lookupSeq++;
    cancelLookup?.();
    cancelLookup = undefined;
    for (const [field, saved] of populated) {
      if (field.value === saved.filled) field.value = saved.original;
    }
    populated.clear();
    selectors?.abort();
    selectors = undefined;
    memberToken = pending = undefined;
    guest.hidden = false;
    controls.replaceChildren();
  };

  async function lookup(email, seq) {
    const active = () => { check(); return seq === lookupSeq; };
    if (!active()) return;
    const { customerContextId } = await identity.lookupCustomerByEmail(email);
    if (!active() || !customerContextId) return;
    const auth = await identity.triggerAuthenticationFlow(customerContextId);
    if (!active() || !auth?.profileData || (auth.authenticationState && auth.authenticationState !== "succeeded")) return;

    selectors = new AbortController();
    const summary = document.createElement("p");
    const delivery = document.createElement("p");
    controls.append(summary, delivery);
    function selectCard(card) {
      if (!card?.id) return;
      memberToken = card.id;
      guest.hidden = true;
      const last = card.paymentSource?.card?.lastDigits;
      summary.textContent = last ? `Fastlane card ending in ${last}` : "Pay with your saved Fastlane card";
    }
    function selectAddress(address) {
      if (!address) return;
      const { streetAddress, extendedAddress, locality, region, postalCode, countryCodeAlpha2 } = address;
      const fields = form.elements;
      if (fields?.address1) {
        const values = { firstName: address.firstName, lastName: address.lastName, address1: streetAddress, address2: extendedAddress,
          city: locality, province: region, postalCode, country: countryCodeAlpha2, phone: address.phoneNumber };
        for (const [name, value] of Object.entries(values)) {
          const field = fields[name];
          if (!field) continue;
          const original = populated.get(field)?.original ?? field.value;
          field.value = typeof value === "string" ? value : "";
          populated.set(field, { original, filled: field.value });
        }
      } else {
        // Braintree checkouts with frozen totals ship to the cart's address.
        const label = [streetAddress, extendedAddress, locality, region, postalCode, countryCodeAlpha2].filter(Boolean).join(", ");
        delivery.textContent = `Fastlane address: ${label}. To change delivery, update your cart before paying.`;
      }
    }
    function selector(label, select, apply) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "button";
      button.textContent = label;
      button.addEventListener("click", async () => {
        button.disabled = true;
        try {
          if (!active()) return;
          const result = await select();
          if (active() && result?.selectionChanged) apply(result);
        } catch { /* A dismissed selector leaves the previous choice intact. */ }
        finally { button.disabled = false; }
      }, { signal: selectors.signal });
      controls.append(button);
    }
    selectCard(auth.profileData.card);
    selectAddress(auth.profileData.shippingAddress);
    if (profile?.showCardSelector) selector("Change card", () => profile.showCardSelector(), result => selectCard(result.selectedCard));
    if (profile?.showShippingAddressSelector) {
      selector("Choose Fastlane address", () => profile.showShippingAddressSelector(), result => selectAddress(result.selectedAddress));
    }
  }

  return {
    clear,
    update(email) {
      clear();
      if (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
        const seq = lookupSeq;
        pending = new Promise(resolve => {
          const timer = setTimeout(() => lookup(email, seq).then(resolve, () => resolve()), 200);
          cancelLookup = () => { clearTimeout(timer); resolve(); };
        });
      }
    },
    get pending() { return pending; },
    get memberToken() { return memberToken; },
    get sequence() { return lookupSeq; },
  };
}

async function verifyCard(config, post, current, signal, inputs) {
  const { startPath, challengeOrigin } = config;
  const prefix = challengeOrigin + startPath.replace(/-start$/, "") + "?c=";
  for (const mode of ["iframe", "popup"]) {
    const response = await post(startPath, { nonce: inputs.nonce, ...(mode === "popup" && { mode }) });
    if (!response.ok) throw new Error(STALE);
    const grant = await response.json();
    const { challengeToken, challengeUrl, checkoutOrigin, amount, bin } = grant;
    if (checkoutOrigin !== location.origin || grant.mode !== mode || typeof challengeUrl !== "string" ||
        !challengeUrl.startsWith(prefix) || challengeUrl.length === prefix.length || new URL(challengeUrl).origin !== challengeOrigin ||
        ![challengeToken, amount, bin].every(value => typeof value === "string" && value.trim())) throw new Error(STALE);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(challengeToken));
    const channel = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    current();
    const verifiedNonce = await exchange({
      challengeOrigin, challengeUrl, mode, channel, current, signal,
      message: { type: "archway:3ds:start", ...inputs, challengeToken, checkoutOrigin, amount, bin },
    });
    current();
    if (verifiedNonce) return { nonce: verifiedNonce, originalNonce: inputs.nonce, challengeToken };
  }
  throw new Error();
}

function exchange({ challengeOrigin, challengeUrl, mode, channel, current, signal, message }) {
  const dialog = document.createElement("dialog");
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = "Cancel card verification";
  let peer, readyTimer, deadline, watch;
  function check() {
    current();
    if (signal.aborted || peer?.closed) throw new Error();
  }
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  return new Promise((resolve, reject) => {
    let started = false;
    const fail = () => reject(new Error());
    signal.addEventListener("abort", fail, options);
    window.addEventListener("pagehide", fail, options);
    dialog.addEventListener("cancel", fail, options);
    cancel.addEventListener("click", fail, options);
    window.addEventListener("message", event => {
      if (!peer || event.origin !== challengeOrigin || event.source !== peer) return;
      try {
        check();
        const data = event.data;
        if (!started) {
          if (data?.type !== "archway:3ds:ready" || data.channel !== channel) return;
          started = true;
          clearTimeout(readyTimer);
          peer.postMessage(message, challengeOrigin);
        } else if (data?.challengeToken === message.challengeToken) {
          if (data.type === "archway:3ds:error") fail();
          if (data.type === "archway:3ds:result" && typeof data.verifiedNonce === "string" && data.verifiedNonce.trim()) resolve(data.verifiedNonce);
        }
      } catch (error) { reject(error); }
    }, options);
    watch = setInterval(() => {
      try {
        check();
        if (!started) peer?.postMessage({ type: "archway:3ds:hello" }, challengeOrigin);
      } catch (error) { reject(error); }
    }, 200);
    deadline = setTimeout(fail, 240_000);
    document.body.append(dialog);
    if (mode === "iframe") {
      const frame = document.createElement("iframe");
      frame.title = "Verify your card";
      frame.setAttribute("sandbox", "allow-scripts allow-forms allow-same-origin allow-popups");
      frame.referrerPolicy = "no-referrer";
      frame.src = challengeUrl;
      frame.addEventListener("error", () => started ? fail() : resolve(), options);
      readyTimer = setTimeout(resolve, 3000);
      dialog.append(frame);
      peer = frame.contentWindow;
    } else {
      const open = document.createElement("button");
      open.type = "button";
      open.textContent = "Verify your card in a new window";
      open.addEventListener("click", () => {
        try {
          check();
          open.disabled = true;
          peer = window.open("about:blank", "_blank", "popup");
          if (!peer) return fail();
          const link = peer.document.createElement("a");
          link.referrerPolicy = "no-referrer";
          link.href = challengeUrl;
          link.click();
          readyTimer = setTimeout(fail, 15_000);
        } catch (error) { reject(error); }
      }, options);
      dialog.append(open);
    }
    dialog.append(cancel);
    dialog.showModal();
  }).finally(() => {
    listeners.abort();
    clearInterval(watch);
    clearTimeout(deadline);
    clearTimeout(readyTimer);
    dialog.remove();
    if (mode === "popup") peer?.close();
  });
}

export function createAdapter({ root, hooks = {}, loadError, loader = loadScript, request = fetch }) {
  const config = JSON.parse(root.dataset.providerConfig);
  const { methods, methodLabels, grantPath, handle } = config;
  const { sessionId, revision, cspNonce, amount, currency } = root.dataset;
  const key = new URLSearchParams(location.search).get("key");
  const wallet = methods.some((m) => m === "paypal" || m === "venmo");
  let ready = false, mounted = false, generation = 0, email = "", walletNonce;
  const resources = [];
  const pay = root.querySelector("#pay");
  const form = root.querySelector("#checkout-form");
  const express = root.querySelector("#express-element");
  const payment = root.querySelector("#payment-element");
  const secure = config.threeDSecure?.required === true;
  const accelerated = !secure && methods.includes("fastlane");
  let clientToken, challenge;
  // Braintree asks for collector data on every Venmo sale. It is best effort: without it, checkout continues.
  const collects = accelerated || methods.includes("venmo");
  let fields, fastlane, card, billingAddress, deviceData, walletMethod, fastlaneLoaded = false, collectorLoaded = false, confirming = false;

  function destroy() {
    generation++;
    challenge?.abort();
    challenge = clientToken = undefined;
    mounted = false;
    pay.disabled = true;
    fastlane?.clear();
    walletNonce = walletMethod = fields = fastlane = card = billingAddress = deviceData = undefined;
    email = "";
    confirming = false;
    for (const component of resources.splice(0).reverse()) {
      release(component);
    }
    payment.replaceChildren();
    express.replaceChildren();
    hooks.expressAvailable?.(false);
  }

  function current(epoch, version = revision) {
    if (generation !== epoch || !revision || revision !== version || revision !== root.dataset.revision || sessionId !== root.dataset.sessionId) {
      throw new Error(STALE);
    }
  }

  async function post(path, data) {
    return request(path, {
      method: "POST", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
      headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ key, sessionId, revision, ...data }),
    });
  }

  async function mount() {
    destroy();
    const epoch = generation;
    const keep = (component) => {
      try { current(epoch); }
      catch (error) { release(component); throw error; }
      resources.push(component);
      return component;
    };
    // A wallet follows the same submit lock, validation and consent checks as a card.
    const approved = ({ nonce }, method) => {
      current(epoch);
      if (!nonce) throw new Error(FAILURE);
      walletNonce = nonce;
      walletMethod = method;
      form.requestSubmit();
    };
    const failWallet = () => hooks.showError?.("The wallet did not complete. Please try again.");
    const response = await post(grantPath, accelerated ? { fastlane: true } : {});
    if (!response.ok) throw new Error(STALE);
    const grant = await response.json();
    if (!grant.revision) throw new Error(STALE);
    current(epoch, grant.revision);
    if (grant.provider !== "braintree" || !grant.clientToken || !grant.merchantAccountId) throw new Error(STALE);
    if (secure) clientToken = grant.clientToken;
    const sdk = window.braintree;
    const client = keep(await sdk.client.create({ authorization: grant.clientToken }));
    if (fastlaneLoaded && grant.fastlane !== false) {
      const start = resources.length;
      try {
        const collector = keep(await createCollector(sdk, client));
        const instance = keep(await sdk.fastlane.create({ authorization: grant.clientToken, client, deviceData: collector.deviceData }));
        const component = keep(await instance.FastlaneCardComponent({}));
        const guest = document.createElement("div");
        const slot = document.createElement("div");
        slot.id = "fastlane-card";
        const controls = document.createElement("div");
        guest.append(slot);
        payment.append(guest, controls);
        await component.render("#fastlane-card");
        current(epoch);
        billingAddress = billingFields(guest, config.billingAddress);
        fastlane = fastlaneProfile(instance, guest, controls, form, () => current(epoch));
        card = component;
        deviceData = collector.deviceData;
      } catch {
        current(epoch);
        for (const component of resources.splice(start).reverse()) release(component);
        payment.replaceChildren();
      }
    }
    if (!deviceData && collectorLoaded && methods.includes("venmo")) {
      try {
        const collector = keep(await createCollector(sdk, client));
        if (typeof collector.deviceData === "string") deviceData = collector.deviceData;
      } catch { current(epoch); }
    }
    if (!card && methods.includes("card")) {
      if (methodLabels?.card) payment.append(methodLabels.card);
      const slots = {};
      for (const [name, label] of [["number", "Card number"], ["expirationDate", "Expiration date"], ["cvv", "Security code"]]) {
        const field = document.createElement("div");
        field.className = "field";
        const heading = document.createElement("label");
        heading.id = `bt-label-${name}`;
        heading.setAttribute("for", `bt-field-${name}`);
        heading.textContent = label;
        const container = document.createElement("div");
        container.id = `bt-field-${name}`;
        container.className = "hosted-field";
        container.setAttribute("aria-label", label);
        container.setAttribute("aria-labelledby", heading.id);
        field.append(heading, container);
        payment.append(field);
        slots[name] = { container };
      }
      fields = keep(await sdk.hostedFields.create({ client, fields: slots }));
    }
    if (methods.includes("paypal")) {
      const intent = grant.intent === "authorize" || config.intent === "authorize" ? "authorize" : "capture";
      const checkout = keep(await sdk.paypalCheckout.create({ client }));
      await checkout.loadPayPalSDK({ intent, currency, dataAttributes: { "csp-nonce": cspNonce } });
      current(epoch);
      const buttons = keep(window.paypal.Buttons({
        fundingSource: window.paypal.FUNDING.PAYPAL,
        createOrder: () => checkout.createPayment({ flow: "checkout", amount, currency, intent }),
        onApprove: (data) => checkout.tokenizePayment(data).then(approved).catch(failWallet),
        onError: failWallet,
      }));
      if (buttons.isEligible()) {
        hooks.expressAvailable?.(true);
        if (methodLabels?.paypal) express.append(methodLabels.paypal);
        await buttons.render(express);
      }
    }
    let returned;
    if (methods.includes("venmo")) {
      const venmo = keep(await sdk.venmo.create({ client, allowDesktop: true, mobileWebFallBack: true, ...venmoOptions(grant) }));
      if (venmo.isBrowserSupported()) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "button";
        button.textContent = methodLabels?.venmo || "Pay with Venmo";
        const account = document.createElement("p");
        account.setAttribute("aria-live", "polite");
        const paid = (payload) => {
          approved(payload, "venmo");
          const username = venmoUsername(payload);
          account.textContent = username ? `Venmo (@${username})` : "";
        };
        button.addEventListener("click", async () => {
          button.disabled = true;
          const back = new URL(location.href);
          back.searchParams.set("wallet_return", handle);
          history.replaceState(null, "", back);
          try { paid(await venmo.tokenize()); } catch { failWallet(); }
          finally {
            back.searchParams.delete("wallet_return");
            history.replaceState(null, "", back);
            button.disabled = false;
          }
        });
        if (methods.indexOf("venmo") < methods.indexOf("paypal")) express.prepend(button, account);
        else express.append(button, account);
        hooks.expressAvailable?.(true);
        if (venmo.hasTokenizationResult()) {
          if (new URLSearchParams(location.search).get("wallet_return") !== handle) throw new Error(STALE);
          const payload = await venmo.tokenize();
          returned = () => paid(payload);
        }
      }
    }
    current(epoch);
    mounted = true;
    hooks.paymentReady?.();
    return { onExpressConfirm() { returned?.(); } };
  }

  return {
    provider: "braintree", handle,
    loaded: () => ready,
    async ready() {
      pay.disabled = true;
      try {
        if (config.provider !== "braintree" || !key || !sessionId || !revision || !handle ||
            !/^\/checkouts\/cn\/[A-Za-z0-9_-]+\/grant$/.test(grantPath) ||
            !methods.length || methods.some((m) => !Object.hasOwn(MODULES, m) || m === "dataCollector") ||
            (accelerated && !methods.includes("card")) || ((wallet || accelerated) && !cspNonce)) throw new Error();
        if (secure) {
          const { challengeOrigin, startPath } = config.threeDSecure;
          if (startPath !== grantPath.replace(/grant$/, "3ds-start") || new URL(challengeOrigin).origin !== challengeOrigin ||
              challengeOrigin === location.origin) throw new Error();
        }
        await loader("client", cspNonce);
        await Promise.all(methods.filter(method => method !== "fastlane").map(method => loader(method, cspNonce)));
        const collector = collects ? loader("dataCollector", cspNonce).then(() => true, () => false) : false;
        if (accelerated) {
          const [collected, accelerator] = await Promise.all([collector, loader("fastlane", cspNonce).then(() => true, () => false)]);
          fastlaneLoaded = collected && accelerator;
        }
        collectorLoaded = await collector;
        ready = true;
      } catch { throw new Error(loadError); }
    },
    async mount() {
      const epoch = generation + 1;
      try { return await mount(); }
      catch (error) { if (generation === epoch) destroy(); throw new Error(error?.message === STALE ? STALE : loadError); }
    },
    async update(version) {
      if (!mounted || !version || version !== revision) { destroy(); throw new Error(STALE); }
      current(generation, version);
    },
    hasActions: () => mounted,
    session: () => ({ email, canConfirm: mounted }),
    resetEmail: accelerated ? () => {
      email = "";
      fastlane?.clear();
    } : undefined,
    async updateEmail(value) {
      if (accelerated && !mounted) throw new Error(STALE);
      if (email !== value) {
        email = value;
        fastlane?.update(email);
      }
      return fastlane?.pending;
    },
    addressElementMounted: () => false,
    addressElementReady: () => false,
    releaseAddressElement() {},
    async confirm() {
      const epoch = generation;
      if (!mounted) throw new Error(STALE);
      current(epoch);
      if (confirming) throw new Error(FAILURE);
      if (!walletNonce && !fastlane && !fields) throw new Error("Choose a wallet to complete payment.");
      confirming = true;
      const seq = fastlane?.sequence;
      let verifying = false;
      try {
        let nonce = walletNonce, proof;
        const method = nonce && walletMethod;
        walletNonce = walletMethod = undefined;
        if (!nonce && fastlane) {
          await fastlane.pending;
          current(epoch);
          if (seq !== fastlane.sequence) throw new Error(STALE);
          nonce = fastlane.memberToken;
          if (!nonce) {
            const token = await card.getPaymentToken({ billingAddress: billingAddress() });
            nonce = typeof token === "string" ? token : token?.id;
          }
        } else if (!nonce) {
          nonce = (await fields.tokenize()).nonce;
          current(epoch);
          if (secure && nonce) {
            verifying = true;
            challenge = new AbortController();
            proof = await verifyCard(config.threeDSecure, post, () => current(epoch), challenge.signal,
              { clientToken, nonce, email, billingAddress: config.billingAddress });
            verifying = false;
          }
        }
        current(epoch);
        if (seq !== fastlane?.sequence) throw new Error(STALE);
        if (!nonce) throw new Error();
        const result = await post(grantPath.replace(/grant$/, "confirm"),
          { nonce, ...proof, email, ...(deviceData ? { deviceData } : {}), ...(method === "venmo" ? { method } : {}) });
        current(epoch);
        if (!result.ok) {
          const body = typeof result.json === "function" ? await result.json().catch(() => null) : null;
          current(epoch);
          if (result.status === 402 || body?.code === "payment_declined") {
            const declined = new Error(typeof body?.error === "string" && body.error.trim()
              ? body.error
              : "Your payment was declined. Try another payment method.");
            declined.declined = true;
            throw declined;
          }
          throw new Error(STALE);
        }
        return "pending";
      } catch (error) {
        if (error?.message === STALE || error?.declined) throw error;
        throw new Error(verifying ? "Card verification did not finish. Try again or choose a wallet." : FAILURE);
      } finally {
        if (generation === epoch) {
          confirming = false;
          challenge = undefined;
        }
      }
    },
    destroy,
  };
}
