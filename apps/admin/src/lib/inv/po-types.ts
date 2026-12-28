// Purchase orders as the admin reads them (engine route /purchase-orders). Client-safe: types and pure helpers only, no server imports.
// Ids are used for links and requests; screens never print them.
import type { StatusTone } from "../../components/inv-ui/status-badge.tsx";
import { minorUnits, moneyProblem, minorToInput } from "../format.ts";

export type PurchaseOrderStatus = "DRAFT" | "ORDERED" | "PARTIALLY_RECEIVED" | "RECEIVED" | "CLOSED";

export type PurchaseOrderLine = {
  id: string;
  inventoryItemId: string;
  productTitle: string;
  variantTitle: string;
  sku: string | null;
  quantity: number;
  receivedQuantity: number;
  rejectedQuantity: number;
  unitCost: { amount: string; currencyCode: string };
};

export type PurchaseOrder = {
  id: string;
  name: string;
  number: number;
  status: PurchaseOrderStatus;
  supplier: { name: string; email?: string | null; phone?: string | null };
  destinationLocationId: string;
  currencyCode: string;
  referenceNumber: string | null;
  paymentTerms: string | null;
  expectedDate: string | null;
  note: string | null;
  tags: string[];
  lineItems: PurchaseOrderLine[];
  totals: { quantity: number; received: number; cost: { amount: string; currencyCode: string } };
  orderedAt: string | null;
  closedAt: string | null;
  createdAt: string;
  version: number;
};

export const PO_STATUS: Record<PurchaseOrderStatus, { label: string; tone: StatusTone }> = {
  DRAFT: { label: "Draft", tone: "info" },
  ORDERED: { label: "Ordered", tone: "warning" },
  PARTIALLY_RECEIVED: { label: "Partially received", tone: "warning" },
  RECEIVED: { label: "Received", tone: "neutral" },
  CLOSED: { label: "Closed", tone: "neutral" },
};

/** Purchase order tabs in display order. `status` holds the engine's filter value. */
export const PO_TABS: { label: string; status: PurchaseOrderStatus | null }[] = [
  { label: "All", status: null },
  { label: "Draft", status: "DRAFT" },
  { label: "Ordered", status: "ORDERED" },
  { label: "Partially received", status: "PARTIALLY_RECEIVED" },
  { label: "Received", status: "RECEIVED" },
  { label: "Closed", status: "CLOSED" },
];

export function isPurchaseOrderStatus(value: string | undefined): value is PurchaseOrderStatus {
  return value !== undefined && value in PO_STATUS;
}

/** Purchase order payment terms start with "none". */
export const PAYMENT_TERMS = [
  { value: "", label: "None" },
  { value: "Cash on delivery", label: "Cash on delivery" },
  { value: "Cash in advance", label: "Cash in advance" },
  { value: "Net 7", label: "Net 7" },
  { value: "Net 15", label: "Net 15" },
  { value: "Net 30", label: "Net 30" },
  { value: "Net 45", label: "Net 45" },
  { value: "Net 60", label: "Net 60" },
  { value: "Net 90", label: "Net 90" },
] as const;

export const PO_CURRENCIES = ["USD", "CAD", "EUR", "GBP", "AUD", "NZD", "JPY", "MXN"] as const;

/** Units still to arrive on a line: ordered minus accepted minus rejected, never below zero. */
export function remainingOnLine(line: Pick<PurchaseOrderLine, "quantity" | "receivedQuantity" | "rejectedQuantity">): number {
  return Math.max(0, line.quantity - line.receivedQuantity - line.rejectedQuantity);
}

/** Available actions by purchase order status. */
export function actionsFor(status: PurchaseOrderStatus): { edit: boolean; order: boolean; receive: boolean; close: boolean; remove: boolean } {
  return {
    edit: status === "DRAFT",
    order: status === "DRAFT",
    receive: status === "ORDERED" || status === "PARTIALLY_RECEIVED",
    close: status === "ORDERED" || status === "PARTIALLY_RECEIVED",
    remove: status === "DRAFT",
  };
}

/** Money in minor units, so sums are exact. "12.50" in USD is 1250. Zero-decimal currencies (JPY) use their own scale. */
export function toMinor(amount: string, currency: string): number | null {
  return minorUnits(amount.trim(), currency);
}

export type DraftLine = { inventoryItemId: string; productTitle: string; variantTitle: string; sku: string | null; imageUrl: string | null; quantity: string; unitCost: string };

/** The totals shown under the form's product table: units, and the cost in the PO currency. Unfilled lines count as zero. */
export function draftTotals(lines: readonly DraftLine[], currency: string): { quantity: number; costMinor: number } {
  let quantity = 0;
  let costMinor = 0;
  for (const line of lines) {
    const q = Number.parseInt(line.quantity, 10);
    const qty = Number.isFinite(q) && q > 0 ? q : 0;
    quantity += qty;
    costMinor += qty * (toMinor(line.unitCost, currency) ?? 0);
  }
  return { quantity, costMinor };
}

/** What the engine needs to create or edit a draft; null with a plain message when a line is not ready. */
export function buildPurchaseOrderBody(input: {
  supplierName: string;
  supplierEmail: string;
  supplierPhone: string;
  destinationLocationId: string;
  currencyCode: string;
  referenceNumber: string;
  paymentTerms: string;
  expectedDate: string;
  note: string;
  tags: readonly string[];
  lines: readonly DraftLine[];
}): { body: Record<string, unknown> } | { error: string } {
  if (input.expectedDate) {
    const date = new Date(input.expectedDate + "T00:00:00Z");
    if (!/^\d{4}-\d\d-\d\d$/.test(input.expectedDate) || Number.isNaN(date.getTime()) || !date.toISOString().startsWith(input.expectedDate)) {
      return { error: "Enter a valid estimated arrival date as YYYY-MM-DD." };
    }
  }
  if (!input.supplierName.trim()) return { error: "Enter the supplier's name." };
  if (!input.destinationLocationId) return { error: "Choose where the stock will be delivered." };
  if (input.lines.length === 0) return { error: "Add at least one product." };
  const lineItems: { inventoryItemId: string; quantity: number; unitCost: { amount: string } }[] = [];
  for (const line of input.lines) {
    const quantity = Number(line.quantity);
    if (!Number.isInteger(quantity) || quantity < 1) return { error: `Enter a whole quantity of 1 or more for ${line.productTitle}.` };
    const minor = toMinor(line.unitCost, input.currencyCode);
    if (minor === null) {
      const detail = line.unitCost.trim() ? " " + moneyProblem(line.unitCost, input.currencyCode) : "";
      return { error: `Enter a cost per unit for ${line.productTitle}.${detail}` };
    }
    lineItems.push({ inventoryItemId: line.inventoryItemId, quantity, unitCost: { amount: minorToInput(minor, input.currencyCode) } });
  }
  const supplier: Record<string, string> = { name: input.supplierName.trim() };
  if (input.supplierEmail.trim()) supplier.email = input.supplierEmail.trim();
  if (input.supplierPhone.trim()) supplier.phone = input.supplierPhone.trim();
  const body: Record<string, unknown> = {
    supplier,
    destinationLocationId: input.destinationLocationId,
    currencyCode: input.currencyCode,
    lineItems,
    tags: [...input.tags],
  };
  if (input.referenceNumber.trim()) body.referenceNumber = input.referenceNumber.trim();
  if (input.paymentTerms) body.paymentTerms = input.paymentTerms;
  if (input.expectedDate) body.expectedDate = input.expectedDate;
  if (input.note.trim()) body.note = input.note.trim();
  return { body };
}

/** "YYYY-MM-DD" as "Dec 3" (no time zone shift: it is a calendar date, not a moment). Adds the year when it is not this year. */
export function calendarDate(value: string | null | undefined, thisYear: number): string {
  if (!value) return "—";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!m) return "—";
  const date = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", ...(Number(m[1]) === thisYear ? {} : { year: "numeric" }) }).format(date);
}

export function receiptProblem(accepted: number, rejected: number, remaining: number, title: string): string | null {
  if (![accepted, rejected].every(n => Number.isInteger(n) && n >= 0)) return "Quantities must be whole numbers, zero or more.";
  if (accepted + rejected > remaining) return `Only ${remaining} of ${title} ${remaining === 1 ? "unit is" : "units are"} still on order.`;
  return null;
}
