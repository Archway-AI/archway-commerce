import type { Write } from "../content/executors.ts";
import { paymentCustomizationStore } from "../functions/payment-customizations.ts";
import { customizationExecutors } from "./customizations.ts";

export const paymentStore = {
  kind: "PaymentCustomization",
  field: "paymentCustomization",
  label: "Payment",
  action: "cm.payment_customization",
  ownerType: "PAYMENT_CUSTOMIZATION",
  scope: "read_payment_customizations",
  ...paymentCustomizationStore,
} as const;

export function paymentCustomizationExecutors(write: Write) {
  return customizationExecutors(write, paymentStore);
}
