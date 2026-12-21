import { hostedCard } from "../hosted-card.js";

function collect({ payment, script, grant }) {
  if (!grant.tokenizationKey) throw new Error();
  script.src = "https://secure.networkmerchants.com/token/Collect.js";
  script.setAttribute("data-tokenization-key", grant.tokenizationKey);
  script.setAttribute("data-variant", "inline");
  const fields = {};
  for (const [name, label] of [["ccnumber", "Card number"], ["ccexp", "Expiration date"], ["cvv", "Security code"]]) {
    const slot = document.createElement("div");
    slot.id = "nmi-" + name;
    slot.className = "hosted-field";
    slot.setAttribute("aria-label", label);
    payment.append(label, slot);
    fields[name] = { selector: "#" + slot.id, title: label };
  }
  let pending;
  return {
    ready() {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(reject, 15_000);
        window.CollectJS.configure({
          variant: "inline", fields,
          fieldsAvailableCallback() { clearTimeout(timer); resolve(); },
          callback(response) {
            const token = response?.token;
            if (typeof token === "string" && token) pending?.resolve({ payment_token: token });
            else pending?.reject();
          },
          timeoutCallback() { pending?.reject(); },
        });
      });
    },
    async take() {
      let timer;
      try {
        return await new Promise((resolve, reject) => {
          pending = { resolve, reject };
          timer = setTimeout(reject, 15_000);
          window.CollectJS.startPaymentRequest();
        });
      } finally { clearTimeout(timer); pending = undefined; }
    },
    destroy() { pending?.reject(); script.remove(); },
  };
}

export const createAdapter = options => hostedCard("nmi", collect, options);
