export function hostedCard(provider, install, { root, hooks = {}, loadError, request = fetch }) {
  const config = JSON.parse(root.dataset.providerConfig);
  const { grantPath, handle, live } = config;
  const { sessionId, revision } = root.dataset;
  const key = new URLSearchParams(location.search).get("key");
  const payment = root.querySelector("#payment-element");
  const pay = root.querySelector("#pay");
  const stale = "This checkout session is no longer active. Reload checkout.";
  let generation = 0, email = "", fields, confirming = false, loaded = false;
  function check(epoch) {
    if (epoch !== generation || revision !== root.dataset.revision || sessionId !== root.dataset.sessionId) throw new Error(stale);
  }
  async function post(path, data) {
    const result = await request(path, {
      method: "POST", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
      headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ key, sessionId, revision, ...data }),
    });
    if (!result.ok) {
      const body = typeof result.json === "function" ? await result.json().catch(() => null) : null;
      if (result.status === 402 || body?.code === "payment_declined") {
        const declined = new Error(typeof body?.error === "string" && body.error.trim()
          ? body.error
          : "Your payment was declined. Try another payment method.");
        declined.declined = true;
        throw declined;
      }
      throw new Error(stale);
    }
    return result.json();
  }
  function destroy() {
    generation++;
    pay.disabled = true;
    fields?.destroy();
    fields = undefined;
    payment.replaceChildren();
    email = "";
    confirming = loaded = false;
  }
  return {
    provider, handle, destroy,
    async ready() {
      pay.disabled = true;
      if (config.provider !== provider || typeof live !== "boolean" || !key || !sessionId || !revision ||
          !/^[0-9a-f]{64}$/.test(handle) || !/^\/checkouts\/cn\/[A-Za-z0-9_-]+\/grant$/.test(grantPath)) throw new Error(loadError);
    },
    loaded: () => loaded,
    async mount() {
      destroy();
      const epoch = generation;
      try {
        const grant = await post(grantPath);
        check(epoch);
        if (grant.revision !== revision || grant.provider !== provider || grant.live !== live) throw new Error(stale);
        const script = document.createElement("script");
        script.referrerPolicy = "no-referrer";
        fields = install({ payment, script, grant, hooks });
        await new Promise((resolve, reject) => {
          const timer = setTimeout(reject, 15_000);
          script.onload = () => { clearTimeout(timer); resolve(); };
          script.onerror = () => { clearTimeout(timer); reject(); };
          document.head.appendChild(script);
        });
        check(epoch);
        loaded = true;
        await fields.ready();
        check(epoch);
        hooks.paymentReady?.();
        return { onExpressConfirm() {} };
      } catch {
        if (generation === epoch) destroy();
        throw new Error(loadError);
      }
    },
    async update(version) {
      if (!fields || version !== revision) { destroy(); throw new Error(stale); }
      check(generation);
    },
    session: () => ({ email, canConfirm: !!fields }),
    hasActions: () => !!fields,
    async updateEmail(value) { email = value; },
    addressElementMounted: () => false,
    addressElementReady: () => false,
    releaseAddressElement() {},
    async confirm() {
      const epoch = generation;
      check(epoch);
      if (!fields || confirming) throw new Error(stale);
      confirming = true;
      try {
        const credential = await fields.take();
        check(epoch);
        const result = await post(grantPath.replace(/grant$/, "confirm"), { ...credential, email });
        check(epoch);
        if (result.state !== "pending") throw new Error(stale);
        return "pending";
      } catch (error) {
        if (generation === epoch) fields?.reset?.();
        if (error?.message === stale || error?.declined) throw error;
        throw new Error("Payment could not be confirmed. Check your order status before trying again.");
      } finally { if (generation === epoch) confirming = false; }
    },
  };
}
