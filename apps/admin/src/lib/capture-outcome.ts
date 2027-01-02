// What an answer of the capture route proves. A capture may have charged the customer on every answer that proves nothing, so those read as unknown.
import { sentence, type Answer, type Outcome } from "./action-outcome.ts";

// The 409 sentences src/orders/capture.ts uses only to refuse a capture it has not sent to the payment provider.
// A status alone proves nothing: the engine also answers 409 after it has sent one.
const refusedBeforeSending = new Set([
  "Authorization expired",
  "Order is on hold",
  "Fulfillment is on hold",
  "Invalid capture amount",
  "Stripe Tax requires full capture",
  "Cannot release the remainder with this route or tax allocation",
  "Partial capture requires a documented order reduction",
  "Capture and held gift tender must cover the payable balance",
  "DDP quote requires review",
]);
// Only a request still waiting for an approver can be rejected or expire, so it never ran.
const neverRan = new Set(["request_rejected", "request_expired"]);

export function judgeCapture(orderId: string) {
  /** `earlierTry`: a try of this capture from before is still open, or waits for approval. */
  return (answer: Answer, outcome: Outcome, earlierTry: boolean): Outcome => {
    if (outcome.kind === "pending" || outcome.kind === "unknown") return outcome;
    const data = answer.data as { order?: { id?: unknown; financialStatus?: unknown }; userErrors?: unknown } | null;
    if (outcome.kind === "done") {
      const paid = answer.status === 200 && data?.order?.id === orderId && data.order.financialStatus === "paid";
      return paid ? outcome : { kind: "unknown", why: "server" };
    }
    const error = answer.error ?? "";
    if (answer.status === 409 && Array.isArray(data?.userErrors)) {
      if (refusedBeforeSending.has(error) || neverRan.has(error)) return outcome;
      // Any other `request_<status>` (src/governance/http.ts) is a request that is over and does not say what the provider did.
      if (error.startsWith("request_")) return { kind: "unknown", why: "mismatch", ended: true };
    }
    const said = /\s/.test(error) ? { detail: sentence(error) } : {};
    // A 401, 403 or 429 is answered before the capture runs. With no earlier try, `classify` already reads it right.
    if ([401, 403, 429].includes(answer.status)) return earlierTry ? { kind: "unknown", why: "elsewhere", ...said } : outcome;
    // The engine's own sentence (it sends `userErrors`), such as a provider decline, stays readable beside the unconfirmed words.
    return { kind: "unknown", why: "server", ...(Array.isArray(data?.userErrors) ? said : {}) };
  };
}
