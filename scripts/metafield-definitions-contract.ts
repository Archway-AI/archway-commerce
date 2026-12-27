export const metafieldDefinitionFields: Record<string, readonly string[]> = {
  MetafieldDefinition: [
    "id", "name", "description", "namespace", "key", "ownerType", "pinnedPosition", "access",
    "type", "validations", "capabilities", "metafieldsCount", "metafields",
  ],
  MetafieldAccess: ["admin", "customerAccount", "storefront"],
  MetafieldCapabilities: ["uniqueValues", "cartToOrderCopyable"],
  MetafieldDefinitionUpdatePayload: ["updatedDefinition", "userErrors"],
};

export const metafieldDefinitionInputs: Record<string, readonly string[]> = {
  MetafieldDefinitionInput: ["namespace", "key", "name", "description", "ownerType", "type", "validations", "pin", "access", "capabilities"],
  MetafieldDefinitionUpdateInput: ["namespace", "key", "name", "description", "ownerType", "validations", "pin", "access", "capabilities"],
  MetafieldAccessInput: ["customerAccount", "storefront"],
  MetafieldAccessUpdateInput: ["customerAccount", "storefront"],
  MetafieldCapabilityCreateInput: ["uniqueValues", "cartToOrderCopyable"],
  MetafieldCapabilityUpdateInput: ["uniqueValues", "cartToOrderCopyable"],
};
