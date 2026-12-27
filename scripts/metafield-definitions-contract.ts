export const metafieldDefinitionFields: Record<string, readonly string[]> = {
  MetafieldDefinition: [
    "id", "name", "description", "namespace", "key", "ownerType", "pinnedPosition", "access",
    "type", "validations", "capabilities", "constraints", "standardTemplate", "metafieldsCount", "metafields",
  ],
  MetafieldAccess: ["admin", "customerAccount", "storefront"],
  MetafieldCapabilities: ["uniqueValues", "cartToOrderCopyable"],
  MetafieldDefinitionUpdatePayload: ["updatedDefinition", "userErrors"],
};

export const metafieldDefinitionInputs: Record<string, readonly string[]> = {
  MetafieldDefinitionInput: ["namespace", "key", "name", "description", "ownerType", "type", "validations", "pin", "access", "constraints", "capabilities"],
  MetafieldDefinitionUpdateInput: ["namespace", "key", "name", "description", "ownerType", "validations", "pin", "access", "constraintsUpdates", "capabilities"],
  MetafieldAccessInput: ["admin", "customerAccount", "storefront"],
  MetafieldAccessUpdateInput: ["admin", "customerAccount", "storefront"],
  MetafieldCapabilityCreateInput: ["uniqueValues", "cartToOrderCopyable"],
  MetafieldCapabilityUpdateInput: ["uniqueValues", "cartToOrderCopyable"],
};
