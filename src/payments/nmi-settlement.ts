import type { Tx } from "../db/client.ts";
import { applyProviderDispute } from "../checkout/disputes.ts";
import type { Route } from "./port.ts";
import type { GatewayDelivery } from "./gateway-replay.ts";

export async function settleNmiDispute(tx: Tx, route: Route, event: Extract<GatewayDelivery, { kind: "dispute" }>, now: Date) {
  if (route.paymentProvider !== "nmi" || !event.amount) throw new Error("Invalid NMI dispute");
  const result = await applyProviderDispute(tx, {
    route, eventId: event.eventId, occurredAt: now.toISOString(), version: 1, kind: "dispute",
    id: event.providerDisputeId, paymentId: event.providerPaymentId, amount: event.amount, state: "open", dueAt: null,
  }, now);
  if (result === "unknown_order") throw new Error("unknown_order");
}
