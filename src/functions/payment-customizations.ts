import type { paymentCustomizations } from "../db/schema.ts";
import { customizationStore, type CustomizationOwner, type CustomizationWrite } from "./customization-store.ts";

export type PaymentOwner = CustomizationOwner;
export type PaymentCustomizationRow = typeof paymentCustomizations.$inferSelect;
export type PaymentCustomizationWrite = CustomizationWrite;

export const paymentCustomizationStore = customizationStore("payment");

export const {
  findFunction: findPaymentFunction,
  list: listPaymentCustomizations,
  get: getPaymentCustomization,
  create: createPaymentCustomization,
  update: updatePaymentCustomization,
  remove: deletePaymentCustomization,
  activate: activatePaymentCustomizations,
  retire: retirePaymentCustomizations,
} = paymentCustomizationStore;
