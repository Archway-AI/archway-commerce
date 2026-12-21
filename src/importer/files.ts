// The file kind is named by the caller. File values are read locally by the CLI or supplied through the upload boundary.
import { readFileSync } from "node:fs";
import { readBulkJsonl } from "./bulk.ts";
import { readGiftCardsCsv, readInventoryCsv, readOrdersCsv, readOrderTransactionsCsv, readRedirectsCsv } from "./history-csv.ts";
import { emptyDrafts } from "./model.ts";
import { inventoryDraftMatches } from "./inventory-source.ts";
import type { Drafts } from "./model.ts";
import { readCustomersCsv, readDiscountsCsv, readProductsCsv } from "./shopify-csv.ts";

export const CSV_INPUT_KINDS = ["products", "customers", "discounts", "orders", "orderTransactions", "giftCards", "inventory", "redirects"] as const;
export type Inputs = Partial<Record<(typeof CSV_INPUT_KINDS)[number] | "bulk", string[]>>;

export function readInputs(inputs: Inputs, currency: string, read: (path: string) => string = (p) => readFileSync(p, "utf8")): { drafts: Drafts; format: "csv" | "bulk_jsonl" | "mixed" } {
  const drafts = emptyDrafts();
  const parsers: Record<(typeof CSV_INPUT_KINDS)[number], (text: string) => void> = {
    products: (text) => readProductsCsv(text, currency, drafts),
    customers: (text) => readCustomersCsv(text, drafts),
    discounts: (text) => readDiscountsCsv(text, currency, drafts),
    orders: (text) => readOrdersCsv(text, drafts),
    orderTransactions: (text) => readOrderTransactionsCsv(text, drafts),
    giftCards: (text) => readGiftCardsCsv(text, currency, drafts),
    inventory: (text) => readInventoryCsv(text, drafts),
    redirects: (text) => readRedirectsCsv(text, drafts),
  };
  for (const file of inputs.bulk ?? []) readBulkJsonl(read(file), currency, drafts);
  for (const kind of CSV_INPUT_KINDS) for (const file of inputs[kind] ?? []) parsers[kind](read(file));
  preferLocationInventory(drafts);
  const csv = CSV_INPUT_KINDS.some((kind) => inputs[kind]?.length), bulk = !!inputs.bulk?.length;
  return { drafts, format: csv && bulk ? "mixed" : bulk ? "bulk_jsonl" : "csv" };
}

/** A location-level snapshot supersedes the aggregate product export quantity for the same variant. */
export function preferLocationInventory(drafts: Drafts): void {
  for (const variant of inventoryDraftMatches(drafts).values()) variant.onHand = null;
}
