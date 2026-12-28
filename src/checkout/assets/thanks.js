// The thank-you page's script: tells the page's analytics that the checkout completed, once per order.
import { createTracker } from "./analytics.js";

const root = document.getElementById("thanks-root");
function trackCompletion() {
  if (!root.dataset.analytics) return;
  const checkout = JSON.parse(root.dataset.analytics);
  const seen = `archway:completed:${checkout.order.id}`;
  if (sessionStorage.getItem(seen)) return;
  const tracker = createTracker(checkout, window, document, {
    assumeConsent: root.dataset.assumeConsent === "1", consentMode: root.dataset.consentMode,
    // The session id in this page's address is its key, and names the checkout to the engine's collector (src/checkout/collect.ts).
    collect: { url: "/checkouts/collect", sessionId: new URLSearchParams(location.search).get("session_id") ?? "" },
  });
  tracker.setEmail(root.dataset.email);
  tracker.track("checkout_completed");
  sessionStorage.setItem(seen, "1");
}
try { trackCompletion(); } catch { /* Storage or analytics may be unavailable. */ }

// Thank-you actions are independent of analytics consent and run on a return visit too.
async function submitAction(button, data) {
  const block = button.closest("[data-checkout-block]");
  const status = block.querySelector('[role="status"]');
  button.disabled = true;
  status.textContent = "One moment…";
  try {
    const sessionId = new URLSearchParams(location.search).get("session_id");
    const response = await fetch("/checkouts/blocks", {
      method: "POST", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...data, sessionId }),
    });
    const result = await response.json();
    if (response.ok && result.saved) {
      if (block.dataset.survey) return surveySaved(block, button, status, result);
      block.reset();
      status.textContent = "You’re signed up for texts.";
      return;
    }
    if (response.ok && result.status === "charged") {
      status.textContent = result.message;
      button.remove();
      return;
    }
    if (response.ok && result.checkoutUrl) {
      const target = new URL(result.checkoutUrl);
      if (target.origin === location.origin && target.pathname.startsWith("/checkouts/cn/")) {
        location.assign(target.href);
        return;
      }
    }
    if (block.hasAttribute("data-sms") && response.status === 422) {
      const phone = block.querySelector('[type="tel"]');
      phone.setAttribute("aria-invalid", "true");
      phone.focus();
    }
    status.textContent = result.error || "Please try again.";
  } catch {
    status.textContent = block.hasAttribute("data-sms") ? "Text signup could not be confirmed. Your order is unchanged." : "Please try again.";
  }
  button.disabled = false;
}
for (const button of document.querySelectorAll("[data-offer]")) {
  // A one-click offer charges the saved card: every click of one button sends the same key, so a double click is one charge.
  button.addEventListener("click", () => submitAction(button, "oneClick" in button.dataset
    ? { proof: button.dataset.offer, idempotencyKey: (button.dataset.key ||= crypto.randomUUID()) } : { proof: button.dataset.offer }));
}
for (const form of document.querySelectorAll("form[data-sms]")) {
  form.querySelector('[type="tel"]').addEventListener("input", event => event.target.removeAttribute("aria-invalid"));
  form.addEventListener("submit", event => {
    event.preventDefault();
    const button = form.querySelector("button");
    if (!button.disabled && form.querySelector('[type="checkbox"]').checked) {
      submitAction(button, { proof: form.dataset.sms, phone: form.querySelector('[type="tel"]').value, consent: true });
    }
  });
}

function surveySaved(form, button, status, { incentive, followUp }) {
  form.querySelector("fieldset").remove();
  status.textContent = "Thanks for your feedback!";
  if (incentive) {
    const badge = document.createElement("p");
    if (incentive.label) badge.textContent = incentive.label + " ";
    const code = document.createElement("code");
    code.textContent = incentive.couponCode;
    badge.append(code);
    status.after(badge);
  }
  if (!followUp) {
    button.remove();
    return;
  }

  const container = form.querySelector("[data-survey-followup]");
  const fields = document.createElement("fieldset");
  const legend = document.createElement("legend");
  legend.textContent = followUp.prompt;
  fields.append(legend);
  for (const option of followUp.options ?? []) {
    const label = document.createElement("label");
    label.textContent = " " + option.label;
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "option";
    radio.value = option.key;
    label.prepend(radio);
    fields.append(label);
  }
  if (followUp.allowFreeText) {
    const label = document.createElement("label");
    label.textContent = "Additional feedback";
    const text = document.createElement("textarea");
    text.name = "freeText";
    text.maxLength = 280;
    label.append(text);
    fields.append(label);
  }
  form.dataset.survey = followUp.proof;
  form.dataset.questionType = "clarify";
  button.textContent = "Submit";
  button.disabled = false;
  container.append(fields, button);
  container.hidden = false;
  fields.querySelector("input, textarea").focus();
}

for (const form of root.querySelectorAll?.("form[data-survey]") ?? []) {
  form.addEventListener("submit", event => {
    event.preventDefault();
    const button = form.querySelector("button");
    if (!button || button.disabled) return;
    const invalid = message => { form.querySelector('[role="status"]').textContent = message; };
    const data = new FormData(form);
    const options = data.getAll("option");
    const freeText = data.get("freeText")?.trim();
    const answer = { proof: form.dataset.survey };
    switch (form.dataset.questionType) {
      case "clarify":
        if (!options.length && !freeText) return invalid("Please provide an answer.");
        if (options.length) answer.selectedOptionKey = options[0];
        if (freeText) answer.freeText = freeText;
        return submitAction(button, answer);
      case "single_choice":
        answer.selectedOptionKey = options[0];
        break;
      case "multi_response": {
        const max = Number(form.dataset.maxSelections ?? 21);
        if (!options.length) return invalid("Choose at least one option.");
        if (options.length > max) return invalid(`Select up to ${max}.`);
        answer.selectedOptionKeys = options;
        break;
      }
      case "nps":
        answer.npsScore = Number(data.get("npsScore"));
        break;
      case "date":
        answer.dateAnswer = data.get("dateAnswer");
        break;
      case "open_ended":
        if (!freeText) return invalid("Please provide an answer.");
        answer.freeText = freeText;
        break;
      default: return;
    }
    const other = data.get("otherText")?.trim();
    if (options.includes("other") && other) answer.otherText = other;
    answer.submitDeltaMs = Math.min(Math.round(performance.now()), 86_400_000);
    submitAction(button, answer);
  });
}
