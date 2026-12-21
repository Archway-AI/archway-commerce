import type { Payment, Refund } from "./port.ts";
import type { GatewayDelivery } from "./gateway-replay.ts";

// A review decision identifies a transaction, but approval may only authorize it.
// Require the authenticated transaction read to have caught up with the decision.
export function checkAuthorizeNetDecision(event: GatewayDelivery, result: Payment | Refund) {
  if (event.kind !== "payment" || !event.review) return;
  if (!("state" in result) || result.paymentId !== event.providerPaymentId ||
      (event.review === "approved" && result.state !== "paid" && result.state !== "authorized") ||
      (event.review === "declined" && result.state !== "declined" && result.state !== "voided"))
    throw new Error("Review resolution pending");
}
