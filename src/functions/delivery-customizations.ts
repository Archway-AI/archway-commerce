import type { deliveryCustomizations } from "../db/schema.ts";
import { customizationStore, type CustomizationOwner, type CustomizationWrite } from "./customization-store.ts";

export type DeliveryOwner = CustomizationOwner;
export type DeliveryCustomizationRow = typeof deliveryCustomizations.$inferSelect;
export type DeliveryCustomizationWrite = CustomizationWrite;

export const deliveryCustomizationStore = customizationStore("delivery");

export const {
  findFunction: findDeliveryFunction,
  list: listDeliveryCustomizations,
  get: getDeliveryCustomization,
  create: createDeliveryCustomization,
  update: updateDeliveryCustomization,
  remove: deleteDeliveryCustomization,
  activate: activateDeliveryCustomizations,
  retire: retireDeliveryCustomizations,
} = deliveryCustomizationStore;
