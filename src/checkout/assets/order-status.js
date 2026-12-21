// Asks the server whether an order exists yet for a Checkout Session, and keeps asking, a little slower each time, until it does or time runs out.
// Shared by the checkout page (after a card payment that needed no bank redirect) and the "confirming your payment" page.
// The answer comes from GET /orders/status: { state: "ready" | "paid" | "processing" | "unknown" | "not_completed" | "not_found", orderNumber? }.

const STATUS_URL = "/orders/status";

/** Wait before try `attempt` (counting from 0): 0.5 s, 0.75 s, 1.1 s, 1.7 s, then 2 s. */
export const delayAfter = (attempt) => Math.min(2000, Math.round(500 * 1.5 ** attempt));

/** The states after which asking again changes nothing: the order is there, or there will never be one for this session. */
export const settled = (state) => state === "ready" || state === "not_completed" || state === "not_found";

/** One look. A failed request (offline, a slow server, an error page) is "unknown", never a guess that the order is there or not. */
export async function fetchStatus(sessionId) {
  try {
    const response = await fetch(`${STATUS_URL}?${/^[0-9a-f]{64}$/.test(sessionId) ? "checkout_handle" : "session_id"}=${encodeURIComponent(sessionId)}`, {
      cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", headers: { Accept: "application/json" }, signal: AbortSignal.timeout(8000),
    });
    if (response.status === 404) return { state: "not_found" };
    if (!response.ok) return { state: "unknown" };
    const body = await response.json();
    return typeof body?.state === "string" ? { state: body.state, orderNumber: body.orderNumber } : { state: "unknown" };
  } catch {
    return { state: "unknown" };
  }
}

/**
 * Asks until `stop(state)` is true (default: `settled`) or `deadlineMs` has passed, and returns the last answer with `timedOut`.
 * `onState` hears every answer, so the page can word what it is waiting for.
 */
export async function pollOrderStatus(sessionId, { onState = () => {}, stop = settled, deadlineMs = 60_000 } = {}) {
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    const answer = await fetchStatus(sessionId);
    onState(answer);
    if (stop(answer.state)) return { ...answer, timedOut: false };
    const wait = delayAfter(attempt);
    if (Date.now() - started + wait >= deadlineMs) return { ...answer, timedOut: true };
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}
