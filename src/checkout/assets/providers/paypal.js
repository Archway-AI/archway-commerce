import { hostedCard } from "../hosted-card.js";

export function createAdapter(options) {
  const { root } = options;
  const { sessionId, cspNonce } = root.dataset;
  return hostedCard("paypal", ({ payment, script, grant, hooks }) => {
    const pay = root.querySelector("#pay");
    const params = new URLSearchParams({
      "client-id": grant.clientId, currency: grant.currency, intent: grant.intent, components: "buttons",
    });
    if (grant.merchantId) params.set("merchant-id", grant.merchantId);
    const funding = grant.funding.filter(source => source !== "paypal");
    if (funding.length) params.set("enable-funding", funding.join(","));
    script.src = "https://www.paypal.com/sdk/js?" + params;
    script.nonce = cspNonce;
    script.setAttribute("data-csp-nonce", cspNonce);
    let approved = false, closed = false;
    const buttons = [];
    return {
      async ready() {
        pay.hidden = true;
        for (const fundingSource of grant.funding) {
          if (closed) return;
          const button = window.paypal.Buttons({
            fundingSource,
            createOrder: () => sessionId,
            onApprove(data) {
              if (closed || data.orderID !== sessionId || approved) throw new Error("Invalid PayPal approval");
              approved = true;
              pay.hidden = false;
              pay.form.requestSubmit();
            },
            onError() { hooks.showError?.("PayPal could not complete your payment. Please try again."); },
          });
          if (!button.isEligible()) continue;
          buttons.push(button);
          const slot = document.createElement("div");
          payment.appendChild(slot);
          await button.render(slot);
        }
        if (!buttons.length) throw new Error("No eligible PayPal funding source");
      },
      take() {
        if (!approved || closed) throw new Error("PayPal approval required");
        return { orderID: sessionId };
      },
      destroy() {
        closed = true;
        for (const button of buttons) button.close();
      },
    };
  }, options);
}
