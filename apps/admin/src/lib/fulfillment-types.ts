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

export type FulfillmentOrderView = {
  id: string | null;
  locationId: string;
  locationName: string | null;
  status: FulfillmentOrderStatus;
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
