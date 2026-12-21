// Served only by a simulator-enabled checkout. All calls stay on the checkout origin.
(() => {
  const failure = (message) => ({ type: "error", error: { message } });

  function events() {
    const listeners = new Map();
    return {
      on(name, fn) { listeners.set(name, fn); },
      emit(name, value) { listeners.get(name)?.(value); },
    };
  }

  function field(slot, labelText) {
    const label = document.createElement("label");
    label.className = "field";
    const input = document.createElement("input");
    input.autocomplete = "off";
    label.append(labelText, input);
    slot.append(label);
    return input;
  }

  function initCheckoutElementsSdk({ clientSecret }) {
    const sessionId = /^(cs_fakestripe_[a-zA-Z0-9_-]+)_secret_fakestripe$/.exec(clientSecret)?.[1];
    if (!sessionId) throw new Error("Expected a simulator session.");
    const checkout = events();
    let card, expiration, cvc;
    let addressMounted = false;
    let updatedAddress = false;
    let session = {};
    const complete = () => Boolean(card?.value && expiration?.value && cvc?.value);
    const getSession = () => ({ ...session, canConfirm: complete() });

    // A slow address update must never overwrite a newer one or arrive after confirm.
    let pending = Promise.resolve();
    function send(op, fields) {
      pending = pending.then(async () => {
        const reply = await fetch(`/checkout-assets/fake-stripe-${op}`, {
          method: "POST", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
          headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId, ...fields }),
        });
        const data = await reply.json();
        if (!reply.ok) return failure(data.error?.message || "Simulator request failed.");
        session = data;
        checkout.emit("change", getSession());
        return { type: "success" };
      }).catch(() => failure("Unable to reach the payment simulator."));
      return pending;
    }
    const actions = {
      getSession,
      updateEmail: (email) => send("update", { email }),
      updatePhoneNumber: (phone) => send("update", { phone }),
      updateShippingOption: (shippingOptionId) => send("update", { shippingOptionId }),
      updateShippingAddress(shipping) {
        updatedAddress = true;
        return send("update", { shipping });
      },
      async confirm({ redirect } = {}) {
        if (updatedAddress && addressMounted) throw new Error("Unmount the Address Element after calling updateShippingAddress.");
        if (!complete()) return failure("Complete the test card details.");
        const cardNumber = card.value.replace(/[ -]/g, "");
        if (!/^(4242424242424242|4000000000000002|4000000000009995)$/.test(cardNumber)) return failure("Use a simulator test card.");
        const result = await send("confirm", { cardNumber });
        if (result.type === "success" && redirect !== "if_required") location.assign(`/orders/thanks?session_id=${sessionId}`);
        return result;
      },
    };

    return {
      on: checkout.on,
      createExpressCheckoutElement() {
        const express = events();
        return { on: express.on, mount() { queueMicrotask(() => express.emit("availablepaymentmethodschange", {})); } };
      },
      createPaymentElement() {
        const payment = events();
        return {
          on: payment.on,
          mount(selector) {
            const slot = document.querySelector(selector);
            slot.replaceChildren("Payment simulator. Use test cards only.");
            card = field(slot, "Card number");
            expiration = field(slot, "Expiration");
            cvc = field(slot, "CVC");
            queueMicrotask(() => payment.emit("ready"));
          },
        };
      },
      createShippingAddressElement() {
        const element = events();
        let slot;
        return {
          on: element.on,
          mount(selector) {
            slot = document.querySelector(selector);
            addressMounted = true;
            const name = field(slot, "Full name");
            const country = field(slot, "Country code");
            country.value = document.querySelector("#f-country")?.value ?? "";
            const line1 = field(slot, "Address");
            const city = field(slot, "City");
            const state = field(slot, "State or province");
            const postal = field(slot, "Postal code");
            slot.onchange = async () => {
              const value = { name: name.value, address: { country: country.value.toUpperCase(), line1: line1.value,
                city: city.value, state: state.value, postal_code: postal.value } };
              const complete = Boolean(name.value && country.value && line1.value && city.value && postal.value);
              if (complete && (await send("update", { shipping: value })).type === "error") return element.emit("loaderror");
              element.emit("change", { complete, value });
            };
            queueMicrotask(() => { if (addressMounted) element.emit("ready"); });
          },
          unmount() {
            addressMounted = false;
            if (slot) { slot.onchange = null; slot.replaceChildren(); }
          },
        };
      },
      async loadActions() {
        const result = await send("update", {});
        return result.type === "error" ? result : { type: "success", actions };
      },
    };
  }

  window.Stripe = (key) => {
    if (!/^pk_fakestripe_[a-zA-Z0-9_-]{16,}$/.test(key)) throw new Error("Expected a simulator key.");
    return { initCheckoutElementsSdk };
  };
})();
