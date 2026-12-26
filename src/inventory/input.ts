// What the inventory operations accept, shaped on Shopify's Admin GraphQL input types:
//   InventoryAdjustQuantitiesInput {reason, name, referenceDocumentUri, changes: [InventoryChangeInput {delta, inventoryItemId, locationId, ledgerDocumentUri}]}
//   InventoryMoveQuantitiesInput   {reason, referenceDocumentUri, changes: [InventoryMoveQuantityChange {quantity, from, to: InventoryMoveQuantityTerminalInput {locationId, inventoryItemId, name, ledgerDocumentUri}}]}
//   InventoryTransferCreateInput   {originLocationId, destinationLocationId, lineItems: [InventoryTransferLineItemInput {inventoryItemId, quantity}], referenceName, note, tags, dateCreated}
//   InventoryShipmentReceiveInput  {lineItems: [{shipmentLineItemId -> transferLineItemId, quantity, reason: ACCEPTED | REJECTED}]}
// `inventoryItemId` is the variant's id (one inventory item per variant). Differences from Shopify are listed in REPORT.md.
import { assertKnownKeys, object, readers, userError, uuid, variantInput, WriteError } from "../admin/input.ts";

const { fields, optional, nullable, list, oneOf, text, int32 } = readers;
type Input = Record<string, unknown>;

/** Shopify's inventoryAdjustQuantities reasons. */
export const ADJUST_REASONS = [
  "correction", "cycle_count_available", "damaged", "movement_created", "movement_updated", "movement_received", "movement_canceled", "other",
  "promotion", "quality_control", "received", "reservation_created", "reservation_deleted", "reservation_updated", "restock", "safety_stock", "shrinkage",
] as const;
/** What an adjustment can name: the sellable pool (`available`, `on_hand`), stock on its way, or one of the four unavailable states (docs/inventory-states.md). */
export const QUANTITY_NAMES = ["available", "on_hand", "incoming", "damaged", "quality_control", "safety_stock", "other_unavailable"] as const;

export function activationInput(input: Input) {
  return fields(input, { inventoryItemId: uuid, locationId: uuid, quantity: int32 });
}

export function inventoryItemInput(input: Input) {
  assertKnownKeys(input, ["sku", "inventoryTracked", "requiresShipping", "weightGrams", "costMinor", "countryOfOrigin", "hsCode", "provinceOfOrigin", "countryHsCodes"]);
  if (Object.values(input).every(value => value === undefined)) throw new WriteError(400, "Specify an inventory item property");
  return variantInput(input);
}

const MAX_CHANGES = 250;
const adjustment = { reason: oneOf(...ADJUST_REASONS), name: oneOf(...QUANTITY_NAMES), referenceDocumentUri: optional(text) };
const inventoryAt = { inventoryItemId: uuid, locationId: uuid };

const expected = (value: unknown, field: string) => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < -2_147_483_648 || value > 2_147_483_647) {
    throw new WriteError(400, `${field} must be a signed 32-bit integer`);
  }
  return value;
};

const signed = (value: unknown, field: string): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value === 0 || Math.abs(value) > 2_147_483_647) {
    throw new WriteError(400, `${field} must be a whole number other than 0`);
  }
  return value;
};

const positive = (value: unknown, field: string): number => {
  const n = int32(value, field);
  if (n < 1) throw new WriteError(400, `${field} must be at least 1`);
  return n;
};

function validateChanges(changes: { inventoryItemId: string; locationId: string }[], field: string) {
  if (!changes.length) throw new WriteError(400, `${field} must not be empty`);
  if (changes.length > MAX_CHANGES) throw new WriteError(400, `${field} may have at most ${MAX_CHANGES} entries`);
  const seen = new Set<string>();
  for (const c of changes) {
    const key = `${c.inventoryItemId}|${c.locationId}`;
    if (seen.has(key)) throw new WriteError(400, `${field} may name each inventory item and location once`);
    seen.add(key);
  }
}

export function adjustInput(input: Input) {
  const parsed = fields(input, {
    ...adjustment,
    changes: list((value, field) => fields(object(value, field), { ...inventoryAt, delta: signed, changeFromQuantity: optional(nullable(expected)), ledgerDocumentUri: optional(text) }, { prefix: field })),
  });
  validateChanges(parsed.changes, "changes");
  return parsed;
}

/** InventorySetQuantitiesInput as stored by governance, with local UUIDs in place of gids. */
export function setQuantitiesInput(input: Input) {
  const parsed = fields(input, {
    ...adjustment,
    quantities: list((value, field) => fields(object(value, field), { ...inventoryAt, quantity: int32, changeFromQuantity: optional(nullable(expected)) }, { prefix: field })),
  });
  validateChanges(parsed.quantities, "quantities");
  return parsed;
}

/**
 * InventoryMoveQuantitiesInput. `name` is read as text here: a name that cannot be moved (committed, reserved, incoming, on_hand) is a userError
 * with Shopify's INVALID_NAME code from the operation (src/inventory/unavailable.ts), not a bare 400.
 */
export function moveInput(input: Input) {
  const terminal = (value: unknown, field: string) =>
    fields(object(value, field), { locationId: uuid, inventoryItemId: uuid, name: text, changeFromQuantity: optional(nullable(expected)), ledgerDocumentUri: optional(text) });
  const parsed = fields(input, {
    reason: oneOf(...ADJUST_REASONS), referenceDocumentUri: optional(text),
    changes: list((value, field) => fields(object(value, field), { quantity: positive, from: terminal, to: terminal })),
  });
  if (!parsed.changes.length) throw new WriteError(400, "changes must not be empty");
  if (parsed.changes.length > MAX_CHANGES) throw new WriteError(400, `changes may have at most ${MAX_CHANGES} entries`);
  return parsed;
}

export const receiveIncomingInput = (input: Input) => fields(input, { inventoryItemId: uuid, locationId: uuid, quantity: positive, note: optional(text) });

export const thresholdInput = (input: Input) => fields(input, { locationId: optional(uuid), lowStockThreshold: nullable(int32) });

const transferLines = list((value, field) => fields(object(value, field), { inventoryItemId: uuid, quantity: positive }, { prefix: field }));

function distinctLines(lines: { inventoryItemId: string }[]) {
  if (new Set(lines.map((l) => l.inventoryItemId)).size !== lines.length) throw new WriteError(400, "lineItems may name each inventory item once");
  if (lines.length > MAX_CHANGES) throw new WriteError(400, `lineItems may have at most ${MAX_CHANGES} entries`);
}

export function transferCreateInput(input: Input) {
  const parsed = fields(input, {
    originLocationId: uuid, destinationLocationId: uuid, lineItems: transferLines,
    referenceName: optional(nullable(text)), note: optional(nullable(text)), tags: optional(list(text)), dateCreated: optional(text),
  });
  if (parsed.originLocationId === parsed.destinationLocationId) throw new WriteError(400, "The origin and destination must be different locations");
  if (!parsed.lineItems.length) throw new WriteError(400, "lineItems must not be empty");
  distinctLines(parsed.lineItems);
  if (parsed.dateCreated !== undefined && Number.isNaN(Date.parse(parsed.dateCreated))) throw new WriteError(400, "dateCreated must be a date and time");
  return parsed;
}

/** InventoryTransferEditInput: every field is optional; `lineItems`, when given, replaces the transfer's lines. */
export function transferUpdateInput(input: Input) {
  const parsed = fields(input, {
    originLocationId: optional(uuid), destinationLocationId: optional(uuid), lineItems: optional(transferLines),
    referenceName: optional(nullable(text)), note: optional(nullable(text)), tags: optional(list(text)),
  }, { allow: ["expectedVersion"] });
  if (parsed.lineItems) {
    if (!parsed.lineItems.length) throw new WriteError(400, "lineItems must not be empty");
    distinctLines(parsed.lineItems);
  }
  return parsed;
}

const whole = (value: unknown, field: string): number => {
  const n = int32(value, field);
  if (n < 0) throw new WriteError(400, `${field} must be 0 or more`);
  return n;
};
/**
 * What one received line carries: `quantity` (accepted, or rejected under reason REJECTED) and, beside it, `damaged` and `qualityControl` units, which land
 * in the level's unavailable buckets. All three default to 0 and together they must be at least 1.
 */
export const receiptCounts = { quantity: optional(whole), damaged: optional(whole), qualityControl: optional(whole) };
export function receiptLine<T extends { quantity?: number; damaged?: number; qualityControl?: number }>(line: T, field = "lineItems") {
  const out = { ...line, quantity: line.quantity ?? 0, damaged: line.damaged ?? 0, qualityControl: line.qualityControl ?? 0 };
  if (out.quantity + out.damaged + out.qualityControl < 1) throw new WriteError(400, `${field} must receive at least 1 unit: quantity, damaged or qualityControl`);
  return out;
}

export const transferReceiveInput = (input: Input) => {
  const parsed = fields(input, {
    lineItems: optional(list((value, field) => receiptLine(fields(object(value, field), { transferLineItemId: uuid, ...receiptCounts, reason: optional(oneOf("ACCEPTED", "REJECTED")) }, { prefix: field }), field))),
  }, { allow: ["expectedVersion"] });
  if (parsed.lineItems && new Set(parsed.lineItems.map((l) => l.transferLineItemId)).size !== parsed.lineItems.length) {
    throw new WriteError(400, "lineItems may name each transfer line once");
  }
  return parsed;
};

// InventoryShipmentCreateInput: {movementId -> the transfer in the path, lineItems [{inventoryItemId, quantity}], trackingInput {trackingNumber, company, trackingUrl, arrivesAt}}.
// Here the tracking fields are flat and the lines are `lines`, shaped on the transfer routes of this API.
const trackingText = (max: number) => (value: unknown, field: string): string => {
  const v = readers.nonempty(value, field);
  if (v.length > max) throw new WriteError(400, `${field} must be at most ${max} characters`);
  return v;
};
const shipmentLines = list((value, field) => fields(object(value, field), { inventoryItemId: uuid, quantity: positive }, { prefix: field }));
const barcode = (value: unknown, field: string) => {
  const code = readers.nonempty(value, field);
  if (code.length > 255) throw userError(400, [field], "A shipment barcode may have at most 255 characters", "BARCODE_TOO_LONG");
  return code;
};

export function shipmentUpdateInput(input: Input) {
  if ("lines" in input) {
    const { lines } = fields(input, { lines: shipmentLines });
    checkShipmentLines(lines);
    return { kind: "items" as const, lines };
  }
  if ("barcode" in input) {
    return { kind: "barcode" as const, ...fields(input, { barcode: nullable(barcode) }) };
  }
  const tracking = fields(input, {
    trackingNumber: optional(nullable(trackingText(200))), trackingCompany: optional(nullable(trackingText(200))),
    trackingUrl: optional(nullable(trackingText(2000))), estimatedArrivalAt: optional(nullable(text)),
  });
  if (Object.values(tracking).every(value => value === undefined)) throw new WriteError(400, "Specify tracking information");
  if (tracking.estimatedArrivalAt != null && Number.isNaN(Date.parse(tracking.estimatedArrivalAt))) {
    throw new WriteError(400, "estimatedArrivalAt must be a date and time");
  }
  const url = tracking.trackingUrl;
  if (url != null && (!URL.canParse(url) || !["http:", "https:"].includes(new URL(url).protocol))) {
    throw userError(400, ["tracking", "trackingUrl"], "Use an HTTP or HTTPS tracking URL", "INVALID_URL");
  }
  return { kind: "tracking" as const, tracking };
}

function checkShipmentLines(lines: ReturnType<typeof shipmentLines>) {
  if (!lines.length) throw new WriteError(400, "lines must not be empty");
  if (lines.length > MAX_CHANGES) throw new WriteError(400, `lines may have at most ${MAX_CHANGES} entries`);
  if (new Set(lines.map(l => l.inventoryItemId)).size !== lines.length) throw new WriteError(400, "lines may name each inventory item once");
}

export function shipmentCreateInput(input: Input) {
  const parsed = fields(input, {
    lines: shipmentLines, barcode: optional(barcode),
    trackingNumber: optional(trackingText(200)), trackingCompany: optional(trackingText(200)), trackingUrl: optional(trackingText(2000)), estimatedArrivalAt: optional(text),
  });
  checkShipmentLines(parsed.lines);
  if (parsed.estimatedArrivalAt !== undefined && Number.isNaN(Date.parse(parsed.estimatedArrivalAt))) throw new WriteError(400, "estimatedArrivalAt must be a date and time");
  return parsed;
}

/** Receiving a shipment: per shipment line, how many units arrived `accepted`, `rejected`, `damaged` or held for `qualityControl`. With no lines, everything outstanding is accepted. */
export function shipmentReceiveInput(input: Input) {
  const parsed = fields(input, {
    lines: optional(list((value, field) => {
      const l = fields(object(value, field), { shipmentLineId: uuid, accepted: optional(whole), rejected: optional(whole), damaged: optional(whole), qualityControl: optional(whole) }, { prefix: field });
      const out = { shipmentLineId: l.shipmentLineId, accepted: l.accepted ?? 0, rejected: l.rejected ?? 0, damaged: l.damaged ?? 0, qualityControl: l.qualityControl ?? 0 };
      if (out.accepted + out.rejected + out.damaged + out.qualityControl < 1) throw new WriteError(400, `${field} must receive at least 1 unit`);
      return out;
    })),
  });
  if (parsed.lines && new Set(parsed.lines.map((l) => l.shipmentLineId)).size !== parsed.lines.length) throw new WriteError(400, "lines may name each shipment line once");
  return parsed;
}
