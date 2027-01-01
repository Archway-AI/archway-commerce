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
    let approved = false, closed = false, taken = false, approvalSeq = 0, pendingTimer;
    const buttons = [];
    const reset = () => {
      approvalSeq++;
      clearTimeout(pendingTimer);
      pendingTimer = undefined;
      approved = false;
      taken = false;
      pay.hidden = true;
    };
    const onSubmitAborted = () => { if (approved && !taken) reset(); };
    pay.form?.addEventListener?.("checkout-submit-aborted", onSubmitAborted);
    const hasInvalid = () => Boolean(pay.form?.querySelector?.('[aria-invalid="true"]')) || pay.form?.checkValidity?.() === false;
    return {
      async ready() {
        pay.hidden = true;
        for (const fundingSource of grant.funding) {
          if (closed) return;
          const button = window.paypal.Buttons({
            fundingSource,
            createOrder: () => sessionId,
            onApprove(data) {
              if (closed || data?.orderID !== sessionId || approved) throw new Error("Invalid PayPal approval");
              approved = true;
              taken = false;
              const seq = ++approvalSeq;
              pay.hidden = false;
              try {
                pay.form.requestSubmit();
              } catch (error) {
                reset();
                throw error;
              }
              if (hasInvalid()) {
                reset();
                return;
              }
              clearTimeout(pendingTimer);
              pendingTimer = setTimeout(() => {
                pendingTimer = undefined;
                if (seq === approvalSeq && approved && !taken && pay.form?.dataset?.submitting !== "1" &&
                    (hasInvalid() || (pay.form?.getAttribute && pay.form.getAttribute("aria-busy") !== "true"))) {
                  reset();
                }
              }, 0);
            },
            onCancel() {
              if (closed) return;
              reset();
              hooks.showError?.("");
            },
            onError() {
              if (closed) return;
              reset();
              hooks.showError?.("PayPal could not complete your payment. Please try again.");
            },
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
        taken = true;
        clearTimeout(pendingTimer);
        pendingTimer = undefined;
        return { orderID: sessionId };
      },
      reset,
      destroy() {
        closed = true;
        pay.form?.removeEventListener?.("checkout-submit-aborted", onSubmitAborted);
        clearTimeout(pendingTimer);
        pendingTimer = undefined;
        approved = false;
        taken = false;
        for (const button of buttons) button.close();
      },
    };
  }, options);
}
