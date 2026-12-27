import type { Write } from "../content/executors.ts";
import { deliveryCustomizationStore } from "../functions/delivery-customizations.ts";
import { customizationExecutors } from "./customizations.ts";

export const deliveryStore = {
  kind: "DeliveryCustomization",
  field: "deliveryCustomization",
  label: "Delivery",
  action: "cm.delivery_customization",
  ownerType: "DELIVERY_CUSTOMIZATION",
  scope: "read_delivery_customizations",
  ...deliveryCustomizationStore,
} as const;

export function deliveryCustomizationExecutors(write: Write) {
  return customizationExecutors(write, deliveryStore);
}
