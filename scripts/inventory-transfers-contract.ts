export const transferFields = {
  QueryRoot: ["inventoryTransfer", "inventoryTransfers", "inventoryShipment", "inventoryShipments"],
  Mutation: [
    "inventoryTransferCreateAsReadyToShip", "inventoryTransferMarkAsReadyToShip",
    "inventoryTransferCreate", "inventoryTransferDuplicate", "inventoryTransferEdit", "inventoryTransferSetItems",
    "inventoryTransferRemoveItems", "inventoryTransferCancel", "inventoryTransferDelete",
    "inventoryShipmentAddItems", "inventoryShipmentRemoveItems", "inventoryShipmentUpdateItemQuantities",
    "inventoryShipmentDelete", "inventoryShipmentSetTracking", "inventoryShipmentSetBarcode", "inventoryShipmentCreateInTransit",
    "inventoryShipmentCreate", "inventoryShipmentMarkInTransit", "inventoryShipmentReceive",
  ],
  InventoryTransfer: [
    "id", "name", "status", "dateCreated", "createdAt", "note", "referenceName", "tags", "origin", "destination",
    "totalQuantity", "receivedQuantity", "lineItems", "lineItemsCount", "shipments",
  ],
  // The transfer keeps a foreign key to the current location. Historical address and name snapshots are unavailable.
  LocationSnapshot: ["location"],
  InventoryTransferLineItem: [
    "id", "createdAt", "inventoryItem", "totalQuantity", "shippedQuantity", "pickedForShipmentQuantity",
    "shippableQuantity", "processableQuantity",
  ],
  InventoryShipment: [
    "id", "name", "status", "createdAt", "dateCreated", "dateShipped", "dateReceived", "barcode", "tracking", "lineItems",
    "lineItemsCount", "lineItemTotalQuantity", "totalAcceptedQuantity", "totalRejectedQuantity", "totalCanceledQuantity",
    "totalReceivedQuantity",
  ],
  InventoryShipmentLineItem: [
    "id", "createdAt", "inventoryItem", "quantity", "acceptedQuantity", "rejectedQuantity", "canceledQuantity", "unreceivedQuantity",
  ],
} as const;

export const transferInputs: Record<string, readonly string[]> = {
  InventoryTransferCreateAsReadyToShipInput: ["originLocationId", "destinationLocationId", "lineItems", "dateCreated", "note", "tags", "referenceName"],
  InventoryTransferCreateInput: ["originLocationId", "destinationLocationId", "lineItems", "dateCreated", "note", "tags", "referenceName"],
  InventoryTransferEditInput: ["originId", "destinationId", "note", "tags", "referenceName"],
  InventoryShipmentCreateInput: ["movementId", "lineItems", "barcode", "trackingInput"],
};
