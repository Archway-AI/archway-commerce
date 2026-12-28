// What the engine's fulfilment routes return (src/fulfillment/*.ts), as the admin pages read them.
export type FulfillmentOrderStatus = "open" | "in_progress" | "closed" | "cancelled" | "on_hold" | "scheduled" | "incomplete";
export type DeliveryMethod = "SHIPPING" | "LOCAL" | "PICK_UP" | "NONE";

export type FulfillmentOrderLine = {
  orderLineId: string;
  title: string;
  variantTitle: string | null;
  sku: string | null;
  requiresShipping: boolean;
  totalQuantity: number;
  fulfilledQuantity: number;
  remainingQuantity: number;
};

export type FulfillmentOrderHold = { id: string; handle: string; reason: string; reasonNotes: string | null; heldBy: string | null; created: string };

/** Where a fulfilment order stands with a third-party fulfilment service (a 3PL): the request handshake. */
export type FulfillmentRequestStatus = "unsubmitted" | "submitted" | "accepted" | "rejected" | "cancellation_requested" | "cancellation_accepted" | "cancellation_rejected" | "closed";

export type FulfillmentOrderView = {
  id: string | null;
  locationId: string;
  locationName: string | null;
  status: FulfillmentOrderStatus;
  /** Absent from an engine that predates fulfilment requests; read it as "unsubmitted". */
  requestStatus?: FulfillmentRequestStatus;
  requestMessage?: string | null;
  supportedActions: string[];
  deliveryMethod: DeliveryMethod;
  fulfillAt: string | null;
  holds: FulfillmentOrderHold[];
  lineItems: FulfillmentOrderLine[];
};

export type ShipmentEventView = { id: string; status: string; message: string | null; happenedAt: string; source: string };

export type FulfillmentView = {
  id: string;
  fulfillmentOrderId: string | null;
  locationId: string | null;
  status: string;
  shipmentStatus: string | null;
  tracking: { company: string | null; number: string | null; url: string | null };
  created: string;
  version: number;
  lines?: { orderLineId: string; quantity: number }[];
  events?: ShipmentEventView[];
};

export type LocationOption = { id: string; name: string; active: boolean; fulfillsOnlineOrders: boolean; address?: Record<string, string | null> };

export type LocalDeliveryZone = {
  id: string;
  name: string;
  kind: "postcodes" | "radius";
  country: string;
  postcodes: string[];
  radiusKm: number | null;
  priceMinor: string;
  minOrderMinor: string | null;
  active: boolean;
  version: number;
};

export type LocalDeliveryView = {
  locationId: string;
  locationName: string;
  settings: { enabled: boolean; instructions: string; latitude: number | null; longitude: number | null; version: number };
  zones: LocalDeliveryZone[];
};

export type PackingSlipTemplateView = { body: string; isDefault: boolean; version: number; defaultBody: string };

export const STATUS_LABEL: Record<FulfillmentOrderStatus, string> = {
  open: "Unfulfilled",
  in_progress: "Partially fulfilled",
  closed: "Fulfilled",
  cancelled: "Cancelled",
  on_hold: "On hold",
  scheduled: "Scheduled",
  incomplete: "Incomplete",
};

export const HOLD_REASON_LABEL: Record<string, string> = {
  awaiting_payment: "Awaiting payment",
  awaiting_return_items: "Awaiting return items",
  high_risk_of_fraud: "High risk of fraud",
  incorrect_address: "Incorrect address",
  inventory_out_of_stock: "Inventory out of stock",
  online_store_post_purchase_cross_sell: "Post-purchase offer",
  other: "Other",
  unknown_delivery_date: "Unknown delivery date",
};

export const SHIPMENT_LABEL: Record<string, string> = {
  label_printed: "Label printed",
  label_purchased: "Label purchased",
  attempted_delivery: "Delivery attempted",
  ready_for_pickup: "Ready for pickup",
  confirmed: "Confirmed",
  in_transit: "In transit",
  out_for_delivery: "Out for delivery",
  delivered: "Delivered",
  failure: "Delivery failed",
  carrier_picked_up: "Picked up by carrier",
  delayed: "Delayed",
};

export const DELIVERY_LABEL: Record<DeliveryMethod, string> = { SHIPPING: "Shipping", LOCAL: "Local delivery", PICK_UP: "Pickup", NONE: "No delivery" };

export const REQUEST_STATUS_LABEL: Record<FulfillmentRequestStatus, string> = {
  unsubmitted: "Not sent to the service",
  submitted: "Fulfillment requested",
  accepted: "Accepted by the service",
  rejected: "Rejected by the service",
  cancellation_requested: "Cancellation requested",
  cancellation_accepted: "Cancellation accepted",
  cancellation_rejected: "Cancellation rejected",
  closed: "Closed by the service",
};

export type RequestActionKey = "request" | "accept" | "reject" | "request_cancel" | "accept_cancel" | "reject_cancel" | "close";

export const REQUEST_ACTIONS: Record<RequestActionKey, { label: string; path: string; done: string; danger?: boolean }> = {
  request: { label: "Request fulfillment", path: "fulfillment-request", done: "Fulfillment requested from the service." },
  accept: { label: "Accept request", path: "fulfillment-request/accept", done: "Fulfillment request accepted." },
  reject: { label: "Reject request", path: "fulfillment-request/reject", done: "Fulfillment request rejected.", danger: true },
  request_cancel: { label: "Request cancellation", path: "cancellation-request", done: "Cancellation requested from the service.", danger: true },
  accept_cancel: { label: "Accept cancellation", path: "cancellation-request/accept", done: "Cancellation accepted." },
  reject_cancel: { label: "Reject cancellation", path: "cancellation-request/reject", done: "Cancellation rejected.", danger: true },
  close: { label: "Close as incomplete", path: "close", done: "Fulfillment order closed as incomplete.", danger: true },
};

/** A fulfilment order is 3PL-assigned once a request exists on it, or while it sits at a fulfilment-service location. */
export function isServiceAssigned(fo: Pick<FulfillmentOrderView, "requestStatus" | "locationId">, serviceLocationIds: readonly string[]): boolean {
  return (fo.requestStatus ?? "unsubmitted") !== "unsubmitted" || serviceLocationIds.includes(fo.locationId);
}

/** Which request buttons a fulfilment order offers, in display order. Nothing for an order that is not 3PL-assigned or has no id yet. */
export function requestActions(fo: Pick<FulfillmentOrderView, "id" | "requestStatus" | "status" | "locationId">, serviceLocationIds: readonly string[]): RequestActionKey[] {
  if (!fo.id || !isServiceAssigned(fo, serviceLocationIds)) return [];
  const rs = fo.requestStatus ?? "unsubmitted";
  const open = fo.status === "open";
  const working = open || fo.status === "in_progress";
  if (rs === "submitted") return open ? ["accept", "reject"] : [];
  if (rs === "cancellation_requested") return working ? ["accept_cancel", "reject_cancel"] : [];
  // The engine cancels or closes open and in-progress fulfilment orders (services.ts requireWorking / closeFulfillmentOrder).
  if (rs === "accepted") return working ? ["request_cancel", "close"] : [];
  if (rs === "cancellation_rejected") return working ? ["close"] : [];
  if (open && (rs === "unsubmitted" || rs === "rejected" || rs === "closed" || rs === "cancellation_accepted")) return ["request"];
  return [];
}
