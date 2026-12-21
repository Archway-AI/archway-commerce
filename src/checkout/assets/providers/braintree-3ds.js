(() => {
  const script = document.currentScript;
  const { originHash, channel } = script.dataset;
  const peer = window.parent === window ? window.opener : window.parent;
  if (!peer || !channel || !originHash) return;

  async function hash(value) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  }

  let checkoutOrigin;
  async function hello(event) {
    if (event.source !== peer || event.data?.type !== "archway:3ds:hello" || event.origin === location.origin ||
        await hash(event.origin) !== originHash || checkoutOrigin) return;
    checkoutOrigin = event.origin;
    window.removeEventListener("message", hello);
    window.addEventListener("message", start);
    peer.postMessage({ type: "archway:3ds:ready", channel }, checkoutOrigin);
  }

  function load(component) {
    return new Promise((resolve, reject) => {
      const tag = document.createElement("script");
      tag.src = "https://js.braintreegateway.com/web/3.147.0/js/" + component + ".min.js";
      tag.nonce = script.nonce;
      tag.setAttribute("data-csp-nonce", script.nonce);
      tag.onload = resolve;
      tag.onerror = () => reject();
      document.head.appendChild(tag);
    });
  }

  const present = value => typeof value === "string" && value.trim().length > 0;
  async function start(event) {
    if (event.source !== peer || event.origin !== checkoutOrigin || event.data?.type !== "archway:3ds:start") return;
    const { challengeToken, clientToken, amount, nonce, bin, email, billingAddress } = event.data;
    if (event.data.checkoutOrigin !== checkoutOrigin || ![challengeToken, clientToken, amount, nonce, bin].every(present)) return;
    if (await hash(challengeToken) !== channel || started) return;
    started = true;
    window.removeEventListener("message", start);
    try {
      await load("client");
      await load("three-d-secure");
      const client = await window.braintree.client.create({ authorization: clientToken });
      const secure = await window.braintree.threeDSecure.create({ version: 2, client });
      const payload = await secure.verifyCard({
        amount, nonce, bin, email, billingAddress, challengeRequested: true, onLookupComplete: (_data, next) => next(),
      });
      if (!present(payload?.nonce)) throw new Error();
      peer.postMessage({ type: "archway:3ds:result", challengeToken, verifiedNonce: payload.nonce }, checkoutOrigin);
    } catch {
      peer.postMessage({ type: "archway:3ds:error", challengeToken, reason: "Verification failed or cancelled" }, checkoutOrigin);
    }
  }
  let started = false;
  window.addEventListener("message", hello);
})();
