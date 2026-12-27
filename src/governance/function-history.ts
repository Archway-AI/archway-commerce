import { and, eq, min } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { cartValidations, deliveryCustomizations, functionRuns, paymentCustomizations } from "../db/schema.ts";
import { iso } from "../format.ts";

const registrations = {
  PaymentCustomization: { table: paymentCustomizations, reference: functionRuns.paymentCustomizationId },
  DeliveryCustomization: { table: deliveryCustomizations, reference: functionRuns.deliveryCustomizationId },
  Validation: { table: cartValidations, reference: functionRuns.validationId },
};
export type RegistrationKind = keyof typeof registrations;
export type FunctionReceipt<Row> = Row & { firstFailureAt: string | null };
type Owner = { orgId: string; appId: string; installationId: string };

// A single module can be configured many times. Failures are scoped to the affected registration.
export async function functionFailures(db: Queryable, kind: RegistrationKind, owner: Owner, id?: string) {
  const r = functionRuns;
  const { table: c, reference: registration } = registrations[kind];
  const rows = await db.select({ id: c.id, first: min(r.createdAt) }).from(c)
    .innerJoin(r, and(eq(r.orgId, c.orgId), eq(registration, c.id), eq(r.functionId, c.functionId)))
    .where(and(eq(c.orgId, owner.orgId), eq(c.appId, owner.appId), eq(c.installationId, owner.installationId),
      eq(r.status, "failure"), id == null ? undefined : eq(c.id, id)))
    .groupBy(c.id);
  return new Map(rows.map(row => [row.id, row.first ? iso(row.first) : null]));
}

// Capture history with the update so a later failure or retention sweep cannot change its receipt.
export async function functionReceipt<Row extends Owner & { id: string }>(db: Queryable, kind: RegistrationKind, row: Row): Promise<FunctionReceipt<Row>> {
  return { ...row, firstFailureAt: (await functionFailures(db, kind, row, row.id)).get(row.id) ?? null };
}
