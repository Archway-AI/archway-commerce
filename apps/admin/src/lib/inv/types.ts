// The engine's inventory shapes as the admin reads them (see docs/inventory-states.md in the engine). Ids are used for links and requests only; screens never print them.

/** One variant on the back-in-stock waitlist (GET /inventory/waitlist): demand counts only, never a shopper's address. */
export type WaitlistRow = {
  variantId: string;
  productId: string;
  productTitle: string;
  variantTitle: string;
  sku: string | null;
  waitingCount: number;
  notifiedCount: number;
  available: number;
};

export type Unavailable = { damaged: number; qualityControl: number; safetyStock: number; other: number; total: number };

export type Counts = {
  available: number;
  committed: number;
  reserved: number;
  /** Shopify's on hand: available + committed + reserved + unavailable. */
  onHand: number;
  incoming: number;
  unavailable: Unavailable;
};

export type ItemLevel = Counts & {
  locationId: string;
  locationName: string;
  lowStockThreshold: number | null;
  version: number;
};

export type InventoryItem = {
  inventoryItemId: string;
  productId: string;
  productTitle: string;
  variantTitle: string;
  sku: string | null;
  imageUrl: string | null;
  tracked: boolean;
  levels: ItemLevel[];
  totals: Counts;
};

export type ItemsResponse = { items: InventoryItem[]; pageInfo: { nextCursor: string | null } };

export type Location = {
  id: string;
  name: string;
  address: Record<string, string | null>;
  fulfillsOnlineOrders: boolean;
  isDefault: boolean;
  active: boolean;
};

export type AdjustmentRow = {
  id: string;
  inventoryItemId: string;
  locationId: string;
  locationName: string;
  onHandDelta: number;
  committedDelta: number;
  incomingDelta: number;
  unavailableName: string | null;
  unavailableDelta: number | null;
  reason: string;
  refType: string | null;
  refId: string | null;
  note: string | null;
  actor: string | null;
  referenceDocumentUri: string | null;
  createdAt: string;
};

export type AdjustmentsResponse = { adjustments: AdjustmentRow[]; pageInfo: { nextCursor: string | null } };

export type TransferStatus = "DRAFT" | "IN_TRANSIT" | "IN_PROGRESS" | "TRANSFERRED" | "CANCELED";

export type TransferLine = {
  id: string;
  inventoryItemId: string;
  totalQuantity: number;
  shippedQuantity: number;
  receivedQuantity: number;
  rejectedQuantity: number;
};

export type Transfer = {
  id: string;
  name: string;
  number: number;
  status: TransferStatus;
  originLocationId: string;
  destinationLocationId: string;
  referenceName: string | null;
  note: string | null;
  tags: string[];
  dateCreated: string;
  shippedAt: string | null;
  completedAt: string | null;
  version: number;
  totalQuantity: number;
  receivedQuantity: number;
  lineItems: TransferLine[];
};

export type ShopDetails = { name: string; ianaTimezone: string | null; currencyCode: string };

/** One engine answer with the body passed through untouched, so userErrors survive. */
export type UserError = { field: string[] | null; message: string; code: string };
