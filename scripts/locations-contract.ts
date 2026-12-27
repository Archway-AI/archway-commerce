export const locationFields: Record<string, readonly string[]> = {
  Location: [
    "id", "legacyResourceId", "name", "isActive", "isFulfillmentService", "fulfillsOnlineOrders",
    "address", "inventoryLevel", "inventoryLevels", "metafield", "metafields",
    "activatable", "deactivatable", "hasActiveInventory", "hasUnfulfilledOrders", "fulfillmentService",
  ],
};

const fields = ["name", "address", "fulfillsOnlineOrders", "metafields"];
export const locationInputs: Record<string, readonly string[]> = {
  LocationAddInput: fields,
  LocationEditInput: fields,
  LocationIdentifierInput: ["id", "customId"],
};
