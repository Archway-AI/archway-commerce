export const purchaseFields = {
  QueryRoot: ["inventoryPurchaseOrder", "inventoryPurchaseOrders"],
  InventoryPurchaseOrder: [
    "id", "name", "status", "createdAt", "orderedAt", "currency", "origin", "destination", "lineItems",
  ],
  InventorySupplierSnapshot: ["supplierName"],
  // The native order records a supplier unit price, without a supplier SKU or a tax-inclusive total.
  InventoryPurchaseOrderLineItem: [
    "id", "createdAt", "purchaseOrder", "inventoryItem", "title", "variantTitle", "totalQuantity", "unitCost", "subtotal",
  ],
} as const;
