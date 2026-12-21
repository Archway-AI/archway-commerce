import { hostedCard } from "../hosted-card.js";

// AcceptUI binds the button when its script loads. The hosted iframe returns a
// single-use opaque credential. Do not retain the rest of the callback payload.
let sequence = 0;
function acceptUI({ payment, script, grant, hooks }) {
  if (!grant.apiLoginId || !grant.clientKey) throw new Error();
  const host = grant.live ? "https://js.authorize.net" : "https://jstest.authorize.net";
  script.src = host + "/v3/AcceptUI.js";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "button AcceptUI";
  button.textContent = "Enter card details";
  const handler = "archwayAcceptResponse" + ++sequence;
  let token;
  window[handler] = response => {
    token = undefined;
    const { dataDescriptor, dataValue } = response?.opaqueData ?? {};
    if (response?.messages?.resultCode !== "Ok" || dataDescriptor !== "COMMON.ACCEPT.INAPP.PAYMENT" ||
        typeof dataValue !== "string" || !dataValue) {
      hooks.showError?.("Card details were not accepted. Please try again.");
      return;
    }
    token = { dataDescriptor, dataValue };
    button.textContent = "Card received. Change card";
    hooks.showError?.("");
  };
  button.setAttribute("data-apiLoginID", grant.apiLoginId);
  button.setAttribute("data-clientKey", grant.clientKey);
  button.setAttribute("data-responseHandler", handler);
  button.setAttribute("data-paymentOptions", JSON.stringify({ showCreditCard: true, showBankAccount: false }));
  payment.append(button);
  return {
    ready() {},
    take() {
      if (!token) throw new Error();
      const opaqueData = token;
      token = undefined;
      button.textContent = "Enter card details";
      return { opaqueData };
    },
    destroy() { token = undefined; delete window[handler]; script.remove(); },
  };
}

export const createAdapter = options => hostedCard("authorizenet", acceptUI, options);
