// Per-region tax exemptions (Shopify's TaxExemption enum; customerAddTaxExemptions, customerRemoveTaxExemptions, and `taxExemptions` in
// CustomerInput). The list is stored on the customer in the order it was added and shown in the admin.
//
// What checkout honours: only the boolean `taxExempt`, and only for a signed-in (verified) customer when the shop's tax mode is Stripe Tax
// (src/pricing/load.ts). A region exemption is a record of the certificate the customer holds; it changes no price by itself. docs/customers-admin.md.
import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { customers } from "../db/schema.ts";
import { UserError } from "../admin/input.ts";
import { customerPayload, queueCustomerEvent } from "./events.ts";

const US_STATES = ["AK", "AL", "AR", "AZ", "CA", "CO", "CT", "DC", "DE", "FL", "GA", "HI", "IA", "ID", "IL", "IN", "KS", "KY", "LA", "MA", "MD", "ME", "MI", "MN", "MO", "MS", "MT", "NC", "ND", "NE", "NH", "NJ", "NM", "NV", "NY", "OH", "OK", "OR", "PA", "RI", "SC", "SD", "TN", "TX", "UT", "VA", "VT", "WA", "WI", "WV", "WY"];

/** Every value of Shopify's TaxExemption enum (74). */
export const TAX_EXEMPTIONS: readonly string[] = [
  "CA_BC_COMMERCIAL_FISHERY_EXEMPTION", "CA_BC_CONTRACTOR_EXEMPTION", "CA_BC_PRODUCTION_AND_MACHINERY_EXEMPTION", "CA_BC_RESELLER_EXEMPTION", "CA_BC_SUB_CONTRACTOR_EXEMPTION",
  "CA_DIPLOMAT_EXEMPTION",
  "CA_MB_COMMERCIAL_FISHERY_EXEMPTION", "CA_MB_FARMER_EXEMPTION", "CA_MB_RESELLER_EXEMPTION",
  "CA_NL_VPT_RESELLER_EXEMPTION",
  "CA_NS_COMMERCIAL_FISHERY_EXEMPTION", "CA_NS_FARMER_EXEMPTION",
  "CA_ON_PURCHASE_EXEMPTION",
  "CA_PE_COMMERCIAL_FISHERY_EXEMPTION",
  "CA_SK_COMMERCIAL_FISHERY_EXEMPTION", "CA_SK_CONTRACTOR_EXEMPTION", "CA_SK_FARMER_EXEMPTION", "CA_SK_PRODUCTION_AND_MACHINERY_EXEMPTION", "CA_SK_RESELLER_EXEMPTION", "CA_SK_SUB_CONTRACTOR_EXEMPTION", "CA_SK_VPT_RESELLER_EXEMPTION",
  "CA_STATUS_CARD_EXEMPTION",
  "EU_REVERSE_CHARGE_EXEMPTION_RULE",
  ...US_STATES.map((s) => `US_${s}_RESELLER_EXEMPTION`),
];
const KNOWN = new Set(TAX_EXEMPTIONS);

/** "US_TX_RESELLER_EXEMPTION" as words for the admin: "US, TX: reseller exemption". */
export function exemptionLabel(value: string): string {
  const [region, ...rest] = value.split("_");
  const sub = /^(CA|US)$/.test(region) && rest[0].length <= 3 && rest[0] !== "STATUS" ? rest.shift() : undefined;
  const what = rest.join(" ").toLowerCase().replace(/\bvpt\b/, "VPT");
  return `${[region, sub].filter(Boolean).join(", ")}: ${what}`;
}

/** Shopify takes a list or a comma-separated string. Every unknown value is reported. */
export function parseExemptions(value: unknown, field = "taxExemptions"): string[] {
  const items = Array.isArray(value) ? value : typeof value === "string" ? value.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
  if (!items) throw new UserError(400, `${field} must be a list of tax exemptions`, { field: [field], code: "INVALID" });
  const bad = items.filter((v) => typeof v !== "string" || !KNOWN.has(v));
  if (bad.length) throw new UserError(400, `${field} has values that are not tax exemptions: ${bad.map(String).join(", ")}`, { field: [field], code: "INVALID" });
  return [...new Set(items as string[])];
}

async function change(tx: Tx, orgId: string, customerId: string, next: (current: string[]) => string[], now: Date) {
  const [c] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId))).for("update");
  if (!c || c.redactedAt) throw new UserError(404, "Customer not found", { field: ["customerId"], code: "NOT_FOUND" });
  const after = next(c.taxExemptions);
  if (after.length === c.taxExemptions.length && after.every((v, i) => v === c.taxExemptions[i])) return { id: c.id, version: c.version, taxExemptions: c.taxExemptions };
  const [row] = await tx.update(customers).set({ taxExemptions: after, updatedAt: now, version: sql`${customers.version} + 1` }).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId))).returning();
  await queueCustomerEvent(tx, orgId, "customers/update", customerPayload(row));
  return { id: row.id, version: row.version, taxExemptions: row.taxExemptions };
}

export const addExemptions = (tx: Tx, orgId: string, customerId: string, add: string[], now: Date) =>
  change(tx, orgId, customerId, (cur) => [...cur, ...add.filter((v) => !cur.includes(v))], now);
export const removeExemptions = (tx: Tx, orgId: string, customerId: string, remove: string[], now: Date) =>
  change(tx, orgId, customerId, (cur) => cur.filter((v) => !remove.includes(v)), now);
export const replaceExemptions = (tx: Tx, orgId: string, customerId: string, all: string[], now: Date) => change(tx, orgId, customerId, () => all, now);
