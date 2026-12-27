import { deliveryStore } from "../governance/delivery-customizations.ts";
import { customizationResolvers } from "./customizations.ts";

const resolvers = customizationResolvers(deliveryStore);
export const deliveryMetafieldById = resolvers.metafieldById;
export const resolveDeliveryCustomizationNode = resolvers.resolveNode;
export const deliveryCustomizationQueryResolvers = {
  deliveryCustomization: resolvers.one,
  deliveryCustomizations: resolvers.many,
};
export const deliveryCustomizationMutationResolvers = {
  deliveryCustomizationCreate: resolvers.create,
  deliveryCustomizationUpdate: resolvers.update,
  deliveryCustomizationDelete: resolvers.remove,
  deliveryCustomizationActivation: resolvers.activate,
};
