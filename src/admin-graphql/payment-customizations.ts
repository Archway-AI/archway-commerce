import { paymentStore } from "../governance/payment-customizations.ts";
import { customizationResolvers } from "./customizations.ts";

const resolvers = customizationResolvers(paymentStore);
export const paymentMetafieldById = resolvers.metafieldById;
export const resolvePaymentCustomizationNode = resolvers.resolveNode;
export const paymentCustomizationQueryResolvers = {
  paymentCustomization: resolvers.one,
  paymentCustomizations: resolvers.many,
};
export const paymentCustomizationMutationResolvers = {
  paymentCustomizationCreate: resolvers.create,
  paymentCustomizationUpdate: resolvers.update,
  paymentCustomizationDelete: resolvers.remove,
  paymentCustomizationActivation: resolvers.activate,
};
