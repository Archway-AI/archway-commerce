// The "confirming your payment" page's script. The page is the thank-you address (/orders/thanks?session_id=...), shown while the order
// does not exist yet. This asks /orders/status until the order is there, then swaps the thank-you page into this one without a reload:
// the address stays, and so does the history entry. The page works without this script: it carries a link that reloads it.
import { pollOrderStatus } from "./order-status.js";

const root = document.getElementById("pending-root");
const { sessionId } = root.dataset;

// The wording per state of the payment. The server renders the first one; these are the changes this script makes. They repeat PENDING and
// GAVE_UP of src/checkout/thanks-page.ts word for word (a test compares them).
const copy = {
  waiting: {
    paid: { title: "Confirming your payment", text: "Your payment went through and we are creating your order." },
    processing: { title: "Your payment is processing", text: "Your bank has not confirmed the payment yet. We will create your order when it does." },
    unknown: { title: "Checking your payment", text: "We are waiting for confirmation of your payment. If you have just paid, this page will update in a moment." },
  },
  gaveUp: {
    paid: { title: "Your order is taking longer than usual", text: "Your payment went through, but we have not finished creating your order. You do not need to pay again. Reload this page in a minute." },
    processing: { title: "Your payment is processing", text: "Your bank has not confirmed the payment yet. We will create your order when it does. You can close this page and reload it later." },
    unknown: { title: "We could not check your payment", text: "We could not check your payment, so we cannot say that it went through. Reload this page to try again." },
  },
};
const title = document.getElementById("pending-title");
const text = document.getElementById("pending-text");
const auto = document.getElementById("pending-auto");
auto.hidden = false; // "This page updates by itself" is only true with this script

const say = ({ title: heading, text: body }, state) => {
  const icon = root.querySelector(".shop-alert svg");
  if (icon) icon.style.display = state === "processing" ? "none" : "";
  const status = document.getElementById("pending-status");
  const pageHeading = root.querySelector("h1");
  if (pageHeading && state === "paid") pageHeading.textContent = "Payment status";
  if (status) status.textContent = state === "paid" ? "Paid" : "Awaiting confirmation";
  if (title.textContent !== heading) { title.textContent = heading; document.title = heading; }
  if (text.textContent !== body) text.textContent = body; // the paragraph is a live region: a change is announced, a repeat is not
};
// The wording follows what Stripe last said about the payment. A state this page has no wording for (the order is there) changes nothing.
const cart = document.getElementById("pending-cart");
const sayWaiting = (state) => {
  if (!copy.waiting[state]) return;
  if (cart) cart.hidden = state !== "unknown";
  say(copy.waiting[state], state);
};

/** Fetches this same address, which now renders the thank-you page, and puts it in place of this page's body. Returns false when it could not. */
async function swapIn() {
  try {
    const response = await fetch(location.href, { cache: "no-store", credentials: "omit", headers: { Accept: "text/html" } });
    if (!response.ok) return false;
    const next = new DOMParser().parseFromString(await response.text(), "text/html");
    if (next.getElementById("pending-root")) return false; // still waiting: the page is not the thank-you page yet
    document.title = next.title;
    document.body.className = next.body.className;
    document.body.replaceChildren(...[...next.body.childNodes].map((node) => document.importNode(node, true)));
    window.scrollTo(0, 0);
    const heading = document.querySelector("h1");
    if (heading) { heading.tabIndex = -1; heading.focus(); } // the old focus is gone with the old page; a screen reader starts at the new heading
    // Scripts do not run when parsed into a page, so they are started the way the page would have started them: the custom pixel host first,
    // so it listens before the analytics hook sends checkout_completed.
    for (const name of ["pixels.js", "thanks.js"]) {
      const script = next.querySelector(`script[src$="/${name}"]`);
      if (script) await import(new URL(script.getAttribute("src"), location.href).href);
    }
    return true;
  } catch {
    return false;
  }
}

const result = await pollOrderStatus(sessionId, { onState: ({ state }) => sayWaiting(state) });
if (result.timedOut) {
  say(copy.gaveUp[result.state] ?? copy.gaveUp.unknown, result.state);
} else if (!(await swapIn())) {
  // Something is off (a failed fetch, a page that is not ready). A plain page load is the safe way to learn what it is, once: a second
  // failure in the same tab stops here with the honest "could not check" wording, so a broken page cannot reload itself forever.
  const key = `archway:reload:${sessionId}`;
  let reloaded = false;
  try { reloaded = sessionStorage.getItem(key) === "1"; sessionStorage.setItem(key, "1"); } catch { /* storage is off: reload once more is not safe, so stop */ reloaded = true; }
  if (reloaded) say(copy.gaveUp.unknown);
  else location.reload();
}
