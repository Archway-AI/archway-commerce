export function createExpressClient({ origin, cartToken, key, item, discountCode, tip, marketHandle, onQuote, onError }) {
  const url = new URL(origin);
  const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((!local && url.protocol !== "https:") || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new TypeError("Expected a checkout origin");
  }
  if (cartToken && item) throw new TypeError("Choose a cart or an item");
  const source = item ? { variantId: item.variantId, quantity: item.quantity ?? 1 } : { cartToken, key };
  const config = marketHandle ? "config?marketHandle=" + encodeURIComponent(marketHandle) : "config";
  let latestQuote = 0;

  async function request(path, params, quoteNumber) {
    try {
      const response = await fetch(`${url.origin}/checkout/express/${path}`, {
        method: params ? "POST" : "GET",
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        headers: params ? { Accept: "application/json", "Content-Type": "application/json" } : { Accept: "application/json" },
        body: params ? JSON.stringify({ discountCode, tip, marketHandle, ...params, ...source }) : undefined,
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data || typeof data !== "object" || data.error) {
        throw Object.assign(new Error(data?.error?.message ?? "Express checkout request failed"), {
          code: data?.error?.code ?? "REQUEST_FAILED", status: response.status,
        });
      }
      return data;
    } catch (error) {
      if (quoteNumber === undefined || quoteNumber === latestQuote) onError?.(error);
      throw error;
    }
  }

  return {
    loadConfig: () => request(config),
    async quote(shippingAddress, shippingRateId) {
      const quoteNumber = ++latestQuote;
      const totals = await request("quote", { shippingAddress, shippingRateId }, quoteNumber);
      if (quoteNumber === latestQuote) onQuote?.(totals);
      return totals;
    },
    startSession: (params = {}) => request("session", params),
  };
}
