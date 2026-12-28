// Plain-language labels for the engine's codes. Merchants never see a code such as `movement_received` or `cm.inventory.adjust`.
import type { AdjustmentRow, TransferStatus, Unavailable } from "./types.ts";

const REASONS: Record<string, string> = {
  correction: "Correction",
  cycle_count_available: "Cycle count",
  damaged: "Damaged",
  movement_created: "Stock on the way",
  movement_updated: "Stock moved",
  movement_received: "Stock received",
  movement_canceled: "Shipment canceled",
  other: "Other",
  promotion: "Promotion",
  quality_control: "Quality control",
  received: "Received",
  reservation_created: "Order placed",
  reservation_deleted: "Reservation released",
  reservation_updated: "Reservation changed",
  restock: "Restock",
  safety_stock: "Safety stock",
  shrinkage: "Shrinkage",
};

export function reasonLabel(reason: string): string {
  return REASONS[reason] ?? reason.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
}

/** What happened in a ledger row, in a merchant's words: the reason, read together with the transfer or purchase order that caused it. */
export function activityLabel(row: Pick<AdjustmentRow, "reason" | "refType" | "note">): string {
  const transfer = row.refType?.startsWith("transfer");
  const order = row.refType?.startsWith("purchase_order");
  const rejected = /\(rejected\)/.test(row.note ?? "");
  if (transfer) {
    if (row.reason === "movement_created") return "Transfer shipped";
    if (row.reason === "movement_received") return rejected ? "Transfer rejected" : "Transfer received";
    if (row.reason === "movement_canceled") return "Transfer canceled";
  }
  if (order) {
    if (row.reason === "movement_created") return "Purchase order placed";
    if (row.reason === "movement_received") return rejected ? "Purchase order rejected" : "Purchase order received";
    if (row.reason === "movement_canceled") return "Purchase order closed";
    if (row.reason === "received") return "Purchase order received";
  }
  return reasonLabel(row.reason);
}

/** Reasons for manual inventory adjustments. */
export const ADJUST_REASON_OPTIONS = [
  { value: "correction", label: "Correction" },
  { value: "cycle_count_available", label: "Cycle count" },
  { value: "received", label: "Received" },
  { value: "restock", label: "Restock" },
  { value: "shrinkage", label: "Shrinkage" },
  { value: "damaged", label: "Damaged" },
  { value: "promotion", label: "Promotion" },
  { value: "other", label: "Other" },
] as const;

export const MOVE_REASON_OPTIONS = [
  { value: "correction", label: "Correction" },
  { value: "damaged", label: "Damaged" },
  { value: "quality_control", label: "Quality control" },
  { value: "safety_stock", label: "Safety stock" },
  { value: "other", label: "Other" },
] as const;

/** Quantity states a merchant can move between, with the engine's name for each. */
export const STATE_OPTIONS = [
  { value: "available", label: "Ready to sell" },
  { value: "damaged", label: "Damaged" },
  { value: "quality_control", label: "Quality control" },
  { value: "safety_stock", label: "Safety stock" },
  { value: "other_unavailable", label: "Other" },
] as const;

export type StateName = (typeof STATE_OPTIONS)[number]["value"];

export function stateLabel(name: string): string {
  return STATE_OPTIONS.find((s) => s.value === name)?.label ?? name.replace(/_/g, " ");
}

const UNAVAILABLE_KEY: Record<Exclude<StateName, "available">, keyof Unavailable> = {
  damaged: "damaged",
  quality_control: "qualityControl",
  safety_stock: "safetyStock",
  other_unavailable: "other",
};

/** How many units a level holds in a state. */
export function stateQuantity(level: { available: number; unavailable: Unavailable }, state: StateName): number {
  return state === "available" ? level.available : level.unavailable[UNAVAILABLE_KEY[state]];
}

export function unavailableParts(u: Unavailable): { label: string; quantity: number }[] {
  return [
    { label: "Damaged", quantity: u.damaged },
    { label: "Quality control", quantity: u.qualityControl },
    { label: "Safety stock", quantity: u.safetyStock },
    { label: "Other", quantity: u.other },
  ];
}

/** The ledger records the pool and units set aside separately. Moving between them leaves total stock unchanged. */
export function adjustmentChanges(row: Pick<AdjustmentRow, "onHandDelta" | "committedDelta" | "incomingDelta" | "unavailableName" | "unavailableDelta">): { label: string; delta: number }[] {
  const out: { label: string; delta: number }[] = [];
  const stockDelta = row.onHandDelta + (row.unavailableDelta ?? 0);
  if (stockDelta !== 0) out.push({ label: "In stock", delta: stockDelta });
  if (row.committedDelta !== 0) out.push({ label: "For orders", delta: row.committedDelta });
  if (row.unavailableName && row.unavailableDelta) out.push({ label: stateLabel(row.unavailableName), delta: row.unavailableDelta });
  if (row.incomingDelta !== 0) out.push({ label: "On the way", delta: row.incomingDelta });
  return out;
}

export const TRANSFER_STATUS: Record<TransferStatus, { label: string; tone: "neutral" | "info" | "warning" | "success" | "danger" }> = {
  DRAFT: { label: "Draft", tone: "info" },
  IN_TRANSIT: { label: "In transit", tone: "warning" },
  IN_PROGRESS: { label: "Partially received", tone: "warning" },
  TRANSFERRED: { label: "Received", tone: "neutral" },
  CANCELED: { label: "Canceled", tone: "danger" },
};
